import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { KruschStateManager } from '../../src/brain/state-manager.js';
import { enableEphemeralMode, disableEphemeralMode, isEphemeralMode } from '../../src/brain/pool.js';
import { KruschContextClient } from '../../src/brain/context-client.js';
import { KruschStateMachine } from '../../src/workflow/state-machine.js';
import { KruschFSM, HARNESS_PHASES } from '../../src/workflow/fsm.js';
import { KruschTools } from '../../src/tools/index.js';
import { KruschVerificationContract } from '../../src/verify/contract.js';
import { MockModelAdapter } from '../../src/models/providers/mock.js';
import { OpenRouterAdapter } from '../../src/models/providers/openrouter.js';
import { OllamaAdapter } from '../../src/models/providers/ollama.js';
import { CostKillSwitchMiddleware } from '../../src/router/cost-killswitch.js';

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function patchObject(target, patches) {
  const originals = {};
  for (const [key, fn] of Object.entries(patches)) {
    originals[key] = target[key];
    target[key] = fn;
  }
  return () => {
    for (const [key, fn] of Object.entries(originals)) {
      target[key] = fn;
    }
  };
}

function createTempDir(prefix = 'krusch-r03-l2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function stubBaseStateMachine(getTaskImpl, overrides = {}) {
  return patchObject(KruschStateManager, {
    recoverInFlightApplies: async () => [],
    pruneExpiredLeases: async () => [],
    getTask: getTaskImpl,
    updateTask: async () => ({}),
    recordEvent: async () => ({}),
    recordTurn: async () => ({ id: 1 }),
    getPendingDiffs: async () => [],
    getStagedDiffs: async () => [],
    getLatestVerificationRun: async () => null,
    rejectStagedDiff: async () => ({}),
    atomicTransitionPhase: async (_id, to) => ({ from: 'PLAN', to }),
    ...overrides
  });
}

// ─── #1 [P1] Astra #2: truncation-guard retry persists lastCompletedMessages before continue ───
test('R03-L2 #1: truncation-guard retry persists corrective prompt in lastCompletedMessages for resume', async () => {
  const dir = createTempDir('krusch-r03-trunc-');
  let taskPhase = HARNESS_PHASES.PLAN;
  let taskMeta = {};
  const recordedEvents = [];
  let resumedMessages = null;

  const restoreSM = stubBaseStateMachine(
    async (id) => ({
      id,
      goal: 'Inspect repo',
      project_path: dir,
      phase: taskPhase,
      metadata: structuredClone(taskMeta),
      turns: []
    }),
    {
      updateTask: async (_id, patch) => {
        if (patch.metadata) taskMeta = { ...taskMeta, ...patch.metadata };
        if (patch.phase) taskPhase = patch.phase;
      },
      recordEvent: async (_id, _t, type, payload) => {
        recordedEvents.push({ type, payload });
        return {};
      },
      atomicTransitionPhase: async (_id, to) => {
        const from = taskPhase;
        taskPhase = to;
        return { from, to };
      }
    }
  );
  const restoreCtx = patchObject(KruschContextClient, {
    assembleContext: async () => ({}),
    formatContextPrompt: () => ''
  });
  const restoreFsm = patchObject(KruschFSM, {
    loadAllowedTransitions: async () => ({})
  });

  try {
    // Turn 1 hits finishReason: 'length' with a truncated tool call on the final turn (maxTurns: 1)
    const mock1 = new MockModelAdapter();
    mock1.execute = async () => ({
      text: 'partial output before cutoff',
      toolCalls: [{ id: 'tc_trunc', name: 'read_file', args: { path: 'a.js' } }],
      finishReason: 'length',
      usage: { prompt_tokens: 20, completion_tokens: 100 },
      latencyMs: 1
    });

    const sm1 = new KruschStateMachine({ useMock: true, mockAdapter: mock1 });
    await sm1.runTask({
      taskId: 'task-r03-trunc',
      goal: 'Inspect repo',
      projectPath: dir,
      maxTurns: 1
    });

    const truncEvent = recordedEvents.find((e) => e.type === 'truncation_poisoning_blocked');
    assert.ok(truncEvent, 'Expected truncation_poisoning_blocked event');
    assert.ok(Array.isArray(taskMeta.lastCompletedMessages), 'lastCompletedMessages must be persisted');
    assert.ok(
      taskMeta.lastCompletedMessages.some(
        (m) => m.role === 'assistant' && m.content === 'partial output before cutoff'
      ),
      'Persisted history must include truncated assistant message'
    );
    assert.ok(
      taskMeta.lastCompletedMessages.some(
        (m) => m.role === 'user' && m.content === truncEvent.payload.recoveryPrompt
      ),
      'Persisted history must include truncation recovery prompt'
    );

    // Resuming on a new state machine must send the persisted recovery prompt
    const mock2 = new MockModelAdapter();
    mock2.execute = async (args) => {
      resumedMessages = args.messages;
      return {
        text: 'Recovered cleanly.',
        toolCalls: [],
        usage: { prompt_tokens: 30, completion_tokens: 10 },
        latencyMs: 1
      };
    };
    const sm2 = new KruschStateMachine({ useMock: true, mockAdapter: mock2 });
    await sm2.runTask({
      taskId: 'task-r03-trunc',
      goal: 'Inspect repo',
      projectPath: dir,
      maxTurns: 1
    });

    assert.ok(
      resumedMessages.some(
        (m) => m.role === 'user' && m.content === truncEvent.payload.recoveryPrompt
      ),
      'Resumed turn must receive persisted truncation recovery prompt'
    );
  } finally {
    restoreSM();
    restoreCtx();
    restoreFsm();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #2 [P1] Astra #3: executed sandbox exitCode 126 is a real test failure, not BLOCKED ───
test('R03-L2 #2: exitCode 126 with executed sandboxType records real failure; rejected/untyped 126 stays BLOCKED', async () => {
  const dir = createTempDir('krusch-r03-126-');
  const recordedRuns = [];
  let taskPhase = HARNESS_PHASES.VERIFY;
  const transitions = [];

  const restoreSM = stubBaseStateMachine(
    async (id) => ({
      id,
      goal: 'Run tests',
      project_path: dir,
      phase: taskPhase,
      metadata: {},
      turns: []
    }),
    {
      getPendingDiffs: async () => [{ id: 1, file_path: 'a.js', staged_content: 'export const a = 1;\n' }],
      getStagedDiffs: async () => [{ id: 1, file_path: 'a.js', staged_content: 'export const a = 1;\n', status: 'PENDING' }],
      recordVerificationRun: async (_id, run) => {
        recordedRuns.push(run);
        return { id: recordedRuns.length };
      },
      atomicTransitionPhase: async (_id, to) => {
        const from = taskPhase;
        transitions.push({ from, to });
        taskPhase = to;
        return { from, to };
      }
    }
  );
  const restoreCtx = patchObject(KruschContextClient, {
    assembleContext: async () => ({}),
    formatContextPrompt: () => '',
    searchCodeSymbols: async () => []
  });
  const restoreFsm = patchObject(KruschFSM, {
    loadAllowedTransitions: async () => ({})
  });

  try {
    // 2a. Executed sandboxTypes ('bwrap', 'process_jail', 'node_permission') exiting 126 must record real failure
    for (const sandboxType of ['bwrap', 'process_jail', 'node_permission']) {
      recordedRuns.length = 0;
      transitions.length = 0;
      taskPhase = HARNESS_PHASES.VERIFY;

      const restoreContract = patchObject(KruschVerificationContract, {
        runInStagedTree: async () => ({
          command: 'npm test',
          exitCode: 126,
          stdout: '',
          stderr: 'Permission denied executing test binary',
          passed: false,
          sandboxType,
          stagedTreeExecuted: true
        })
      });

      try {
        const tools = new KruschTools(`t-exec-126-${sandboxType}`, dir);
        const toolRes = await tools.executeTool('run_command', { command: 'npm test' }, { phase: HARNESS_PHASES.VERIFY });
        assert.notEqual(toolRes.status, 'BLOCKED', `${sandboxType} exitCode 126 must not be marked BLOCKED`);
        assert.equal(recordedRuns.length, 1, `${sandboxType} exitCode 126 must record verification run`);
        assert.equal(recordedRuns[0].exitCode, 126);
        assert.equal(recordedRuns[0].passed, false);

        recordedRuns.length = 0;
        const mock = new MockModelAdapter();
        mock.setNextResponse({
          text: 'Running npm test',
          toolCalls: [{ id: `rc_${sandboxType}`, name: 'run_command', args: { command: 'npm test' } }],
          usage: { total_tokens: 10 },
          latencyMs: 1
        });
        const sm = new KruschStateMachine({ useMock: true, mockAdapter: mock, maxPhaseRevisits: 3 });
        const runRes = await sm.runTask({
          taskId: `t-sm-126-${sandboxType}`,
          goal: 'Run tests',
          projectPath: dir,
          maxTurns: 1
        });
        assert.equal(recordedRuns.length, 1);
        assert.equal(runRes.verificationFeedbackMetrics.verifyFailures, 1);
        assert.deepEqual(transitions, [{ from: HARNESS_PHASES.VERIFY, to: HARNESS_PHASES.IMPLEMENT }]);
      } finally {
        restoreContract();
      }
    }

    // 2b. Explicit BLOCKED, sandboxType: 'rejected', and untyped exitCode 126 remain BLOCKED
    const blockedCases = [
      { status: 'BLOCKED', exitCode: 126, sandboxType: 'bwrap', stderr: 'explicitly blocked' },
      { exitCode: 126, sandboxType: 'rejected', stderr: 'capability rejected' },
      { exitCode: 126, stderr: 'untyped capability reject' }
    ];
    for (let i = 0; i < blockedCases.length; i++) {
      recordedRuns.length = 0;
      transitions.length = 0;
      taskPhase = HARNESS_PHASES.VERIFY;
      const stubResult = {
        command: 'npm test',
        stdout: '',
        passed: false,
        ...blockedCases[i]
      };
      const restoreContract = patchObject(KruschVerificationContract, {
        runInStagedTree: async () => stubResult
      });
      try {
        const tools = new KruschTools(`t-blk-${i}`, dir);
        const toolRes = await tools.executeTool('run_command', { command: 'npm test' }, { phase: HARNESS_PHASES.VERIFY });
        assert.equal(toolRes.status, 'BLOCKED');
        assert.equal(toolRes.passed, false);
        assert.equal(recordedRuns.length, 0);

        const mock = new MockModelAdapter();
        mock.setNextResponse({
          text: 'Running npm test',
          toolCalls: [{ id: `rc_blk_${i}`, name: 'run_command', args: { command: 'npm test' } }],
          usage: { total_tokens: 10 },
          latencyMs: 1
        });
        const sm = new KruschStateMachine({ useMock: true, mockAdapter: mock, maxPhaseRevisits: 3 });
        const runRes = await sm.runTask({
          taskId: `t-sm-blk-${i}`,
          goal: 'Run tests',
          projectPath: dir,
          maxTurns: 1
        });
        assert.equal(runRes.verificationFeedbackMetrics.verifyRuns, 0);
        assert.equal(runRes.verificationFeedbackMetrics.verifyFailures, 0);
        assert.deepEqual(transitions, []);
      } finally {
        restoreContract();
      }
    }
  } finally {
    restoreSM();
    restoreCtx();
    restoreFsm();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #3 [P1] Astra #5: reject exact node_modules segment anywhere in relative path ───
test('R03-L2 #3: runInStagedTree rejects nested node_modules segments while allowing substring names', async () => {
  const dir = createTempDir('krusch-r03-nm-');
  try {
    for (const nmPath of [
      'node_modules',
      'node_modules/pkg/index.js',
      'packages/app/node_modules',
      'packages/app/node_modules/pkg/index.js',
      'a/b/node_modules/c.js'
    ]) {
      const res = await KruschVerificationContract.runInStagedTree(
        dir,
        [{ filePath: nmPath, stagedContent: 'hacked' }],
        { command: 'npm test', sandbox: false }
      );
      assert.equal(res.passed, false, `Expected reject for ${nmPath}`);
      assert.equal(res.exitCode, 126, `Expected exitCode 126 for ${nmPath}`);
      assert.equal(res.status, 'BLOCKED', `Expected BLOCKED for ${nmPath}`);
      assert.equal(res.sandboxType, 'rejected', `Expected rejected sandboxType for ${nmPath}`);
    }

    // Substring match (not exact segment) must still be allowed
    const allowed = await KruschVerificationContract.runInStagedTree(
      dir,
      [{ filePath: 'src/node_modules_helper.js', stagedContent: 'export const ok = true;\n' }],
      {
        command: `node -e "const fs=require('fs'); if(!fs.readFileSync('src/node_modules_helper.js','utf8').includes('ok')) process.exit(1);"`,
        sandbox: false
      }
    );
    assert.equal(allowed.passed, true);
    assert.equal(allowed.exitCode, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #4 [P1] Astra #6: ..notes.txt works through stage_diff and checkpoint restore ───
test('R03-L2 #4: ..notes.txt succeeds through stage_diff and checkpoint restore while .. escapes remain blocked', async () => {
  const dir = createTempDir('krusch-r03-dotdot-');
  const wasEphemeral = isEphemeralMode();
  if (!wasEphemeral) enableEphemeralMode();
  let stagedRow = null;
  let taskPhase = HARNESS_PHASES.INIT;
  const restoreSM = stubBaseStateMachine(
    async (id) => ({
      id,
      goal: 'Stage ..notes.txt',
      project_path: dir,
      phase: taskPhase,
      metadata: {},
      turns: []
    }),
    {
      createTask: async ({ id, goal, projectPath, phase }) => {
        taskPhase = phase;
        return {
          id: id || 't-r03-dotdot',
          goal,
          project_path: projectPath,
          phase,
          metadata: {}
        };
      },
      stageDiff: async (_id, payload) => {
        stagedRow = {
          id: 7,
          file_path: payload.filePath,
          staged_content: payload.stagedContent,
          sha256_hash: sha256(payload.stagedContent),
          lease_expires_at: new Date(Date.now() + 60000).toISOString()
        };
        return stagedRow;
      },
      atomicTransitionPhase: async (_id, to) => {
        const from = taskPhase;
        taskPhase = to;
        return { from, to };
      }
    }
  );
  const restoreCtx = patchObject(KruschContextClient, {
    assembleContext: async () => ({}),
    formatContextPrompt: () => ''
  });
  const restoreFsm = patchObject(KruschFSM, {
    loadAllowedTransitions: async () => ({})
  });

  try {
    const tools = new KruschTools('t-r03-dotdot', dir);
    const okStage = await tools.executeTool('stage_diff', {
      path: '..notes.txt',
      content: 'dotdot notes\n'
    }, { phase: HARNESS_PHASES.IMPLEMENT });
    assert.equal(okStage.status, 'STAGED');
    assert.equal(stagedRow.file_path, '..notes.txt');

    const badStage = await tools.executeTool('stage_diff', {
      path: '../escape.txt',
      content: 'nope'
    }, { phase: HARNESS_PHASES.IMPLEMENT });
    assert.ok(badStage.error, 'Parent escape ../escape.txt must still be rejected');

    // Checkpoint restore must validate and accept ..notes.txt
    const mock = new MockModelAdapter();
    mock.setNextResponse({
      text: 'ready',
      toolCalls: [],
      usage: { total_tokens: 10 },
      latencyMs: 1
    });
    const sm = new KruschStateMachine({ useMock: true, mockAdapter: mock });
    const cpRes = await sm.runTask({
      taskId: 't-r03-cp-dotdot',
      goal: 'Resume with ..notes.txt',
      projectPath: dir,
      maxTurns: 1,
      checkpointResume: {
        checkpoint: {
          toPhase: HARNESS_PHASES.IMPLEMENT,
          messagesSnapshot: [],
          stagedDiffsSnapshot: [
            {
              filePath: '..notes.txt',
              originalContent: null,
              stagedContent: 'dotdot notes\n',
              sha256Hash: sha256('dotdot notes\n')
            }
          ]
        },
        verifyWorkspaceMatchesOriginals: false
      }
    });
    assert.equal(cpRes.taskId, 't-r03-cp-dotdot');

    // Checkpoint restore must still reject '../escape.txt'
    await assert.rejects(
      () =>
        sm.runTask({
          taskId: 't-r03-cp-esc',
          goal: 'Reject escape',
          projectPath: dir,
          maxTurns: 1,
          checkpointResume: {
            checkpoint: {
              toPhase: HARNESS_PHASES.IMPLEMENT,
              messagesSnapshot: [],
              stagedDiffsSnapshot: [
                {
                  filePath: '../escape.txt',
                  originalContent: null,
                  stagedContent: 'evil\n'
                }
              ]
            },
            verifyWorkspaceMatchesOriginals: false
          }
        }),
      /INVALID_CHECKPOINT_SNAPSHOT/
    );
  } finally {
    restoreSM();
    restoreCtx();
    restoreFsm();
    if (!wasEphemeral) disableEphemeralMode();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #5 [P1] Astra #7: OpenRouterAdapter.buildPayload preserves array & null assistant content ───
test('R03-L2 #5: OpenRouterAdapter.buildPayload preserves structured array content and null assistant content', () => {
  const parts = [
    { type: 'text', text: 'abc' },
    { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }
  ];
  const toolCalls = [
    { id: 'tc_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }
  ];

  const payload = OpenRouterAdapter.buildPayload(
    [
      { role: 'system', content: 'sys' },
      { role: 'user', content: parts },
      { role: 'assistant', content: null, tool_calls: toolCalls },
      { role: 'user', content: null },
      { role: 'user', content: undefined },
      { role: 'tool', tool_call_id: 'tc_1', content: { ok: true } }
    ],
    [],
    { modelId: 'openai/gpt-4o' }
  );

  assert.equal(payload.messages[0].content, 'sys');
  assert.deepEqual(payload.messages[1].content, parts);
  assert.equal(payload.messages[2].content, null);
  assert.deepEqual(payload.messages[2].tool_calls, toolCalls);
  assert.equal(payload.messages[3].content, '');
  assert.equal(payload.messages[4].content, '');
  assert.equal(payload.messages[5].content, '{"ok":true}');
});

// ─── #6 [P1] Astra #9 + Cross-lens L3 #2: cost reservation matches maxTokens & useMock bills mock/deterministic ───
test('R03-L2 #6: costGuard aligns projectedCompletionTokens with adapter maxTokens and uses mock/deterministic under useMock', async () => {
  const dir = createTempDir('krusch-r03-cost-');
  const restoreSM = stubBaseStateMachine(
    async (id) => ({
      id,
      goal: 'Cost test',
      project_path: dir,
      phase: HARNESS_PHASES.PLAN,
      metadata: {},
      turns: []
    })
  );
  const restoreCtx = patchObject(KruschContextClient, {
    assembleContext: async () => ({}),
    formatContextPrompt: () => ''
  });
  const restoreFsm = patchObject(KruschFSM, {
    loadAllowedTransitions: async () => ({})
  });

  try {
    // 6a. Default maxTokens aligns with projectedCompletionTokens (2048)
    const preCalls = [];
    const recCalls = [];
    let execMaxTokens = null;
    const spyGuard = {
      evaluatePreTurn: (params) => {
        preCalls.push(params);
        return { ok: true, data: { allowed: true, reservationId: 'res_1', effectiveModel: params.modelId } };
      },
      recordTurnSpend: (params) => {
        recCalls.push(params);
      },
      releaseReservation: () => {}
    };
    const mock = new MockModelAdapter();
    mock.execute = async (args) => {
      execMaxTokens = args.maxTokens;
      return { text: 'ok', toolCalls: [], usage: { prompt_tokens: 50, completion_tokens: 20 }, latencyMs: 1 };
    };

    const smDefault = new KruschStateMachine({
      pinnedModel: 'openai/gpt-5',
      costGuard: spyGuard
    });
    smDefault.registry.getAdapter = () => mock;
    await smDefault.runTask({ taskId: 't-r03-cost-def', goal: 'g', projectPath: dir, maxTurns: 1 });
    assert.equal(preCalls[0].modelId, 'openai/gpt-5');
    assert.equal(preCalls[0].projectedCompletionTokens, 2048);
    assert.equal(execMaxTokens, 2048);
    assert.equal(recCalls[0].modelId, 'openai/gpt-5');

    // 6b. Custom maxTokens (4096) propagates to both reservation and adapter.execute
    preCalls.length = 0;
    recCalls.length = 0;
    execMaxTokens = null;
    const smCustom = new KruschStateMachine({
      pinnedModel: 'openai/gpt-5',
      maxTokens: 4096,
      costGuard: spyGuard
    });
    smCustom.registry.getAdapter = () => mock;
    await smCustom.runTask({ taskId: 't-r03-cost-4096', goal: 'g', projectPath: dir, maxTurns: 1 });
    assert.equal(preCalls[0].projectedCompletionTokens, 4096);
    assert.equal(execMaxTokens, 4096);

    // 6c. useMock: true MUST evaluate and record using 'mock/deterministic' even if pinnedModel is paid
    preCalls.length = 0;
    recCalls.length = 0;
    const realGuard = new CostKillSwitchMiddleware({ hardLimitUsd: 0.001, maxLoopDepth: 5 });
    const wrappedGuard = {
      evaluatePreTurn: (params) => {
        preCalls.push(params);
        return realGuard.evaluatePreTurn(params);
      },
      recordTurnSpend: (params) => {
        recCalls.push(params);
        return realGuard.recordTurnSpend(params);
      },
      releaseReservation: (taskId, resId) => realGuard.releaseReservation(taskId, resId)
    };
    const smMock = new KruschStateMachine({
      useMock: true,
      mockAdapter: mock,
      pinnedModel: 'openai/gpt-5',
      costGuard: wrappedGuard
    });
    const mockRes = await smMock.runTask({
      taskId: 't-r03-cost-mock',
      goal: 'expensive sounding prompt',
      projectPath: dir,
      maxTurns: 1
    });
    assert.notEqual(mockRes.status, HARNESS_PHASES.ABORTED);
    assert.equal(preCalls[0].modelId, 'mock/deterministic');
    assert.equal(recCalls[0].modelId, 'mock/deterministic');
    assert.equal(realGuard.getLedger('t-r03-cost-mock').data.spentUsd, 0);
  } finally {
    restoreSM();
    restoreCtx();
    restoreFsm();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R04-L2 #1 & #2: empty-stagedDiffs direct execution tags sandboxType:process (exit 126 recorded, not BLOCKED) and Ollama propagates maxTokens as num_predict', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r04-l2-'));
  let recordedRuns = 0;
  const restoreSM = patchObject(KruschStateManager, {
    getPendingDiffs: async () => [],
    recordVerificationRun: async () => {
      recordedRuns++;
      return { id: recordedRuns };
    }
  });
  const origFetch = globalThis.fetch;
  try {
    // 1. Empty stagedDiffs direct execution returns sandboxType:'process' so exit 126 is recorded as test failure
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'r04-empty-126', scripts: { test: 'node -e "process.exit(126)"' } }),
      'utf8'
    );
    const directRes = await KruschVerificationContract.runInStagedTree(dir, [], { command: 'npm test' });
    assert.equal(directRes.exitCode, 126);
    assert.equal(directRes.passed, false);
    assert.equal(directRes.sandboxType, 'process');

    const tools = new KruschTools('t-r04-direct-126', dir, { autoApprove: true });
    const toolRes = await tools.executeTool('run_command', { command: 'npm test' }, { phase: 'VERIFY' });
    assert.notEqual(toolRes.status, 'BLOCKED', 'Executed empty-diff npm test exiting 126 must not be BLOCKED');
    assert.equal(toolRes.exitCode, 126);
    assert.equal(recordedRuns, 1, 'Executed direct exit 126 must record a verification run');

    // 2. OllamaAdapter.buildPayload & execute propagate maxTokens -> options.num_predict
    const builtWithLimit = OllamaAdapter.buildPayload([{ role: 'user', content: 'hi' }], [], {
      modelId: 'ollama/qwen2.5-coder:7b',
      temperature: 0.2,
      maxTokens: 256
    });
    assert.equal(builtWithLimit.options.num_predict, 256);

    const builtWithoutLimit = OllamaAdapter.buildPayload([{ role: 'user', content: 'hi' }], [], {
      modelId: 'ollama/qwen2.5-coder:7b',
      temperature: 0.2
    });
    assert.equal('num_predict' in builtWithoutLimit.options, false);

    let capturedBody = null;
    globalThis.fetch = async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        json: async () => ({
          message: { role: 'assistant', content: 'ok' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 10,
          eval_count: 5
        })
      };
    };
    const adapter = new OllamaAdapter({ host: 'http://127.0.0.1:11434' });
    await adapter.execute({
      modelId: 'ollama/qwen2.5-coder:7b',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 256
    });
    assert.equal(capturedBody.options.num_predict, 256);
  } finally {
    globalThis.fetch = origFetch;
    restoreSM();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
