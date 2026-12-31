import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { KruschStateManager } from '../../src/brain/state-manager.js';
import { KruschContextClient } from '../../src/brain/context-client.js';
import { KruschStateMachine } from '../../src/workflow/state-machine.js';
import { KruschFSM, HARNESS_PHASES } from '../../src/workflow/fsm.js';
import {
  ModelDrivenContextManager,
  estimateMessagesTokens,
  buildTurnBlocks
} from '../../src/workflow/context-manager.js';
import { KruschTools } from '../../src/tools/index.js';
import { KruschApprovalPolicy } from '../../src/approvals/policy.js';
import { ApiToBrowserFallbackAgent } from '../../src/tools/api-browser-fallback.js';
import { KruschSandbox } from '../../src/verify/sandbox.js';
import { KruschVerificationContract } from '../../src/verify/contract.js';
import { KruschToolNormalizer } from '../../src/models/tool-normalizer.js';
import { MockModelAdapter } from '../../src/models/providers/mock.js';
import { OpenRouterAdapter } from '../../src/models/providers/openrouter.js';
import { OllamaAdapter } from '../../src/models/providers/ollama.js';
import { GeminiAdapter } from '../../src/models/providers/gemini.js';
import { ModelRegistry } from '../../src/models/registry.js';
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

function createTempDir(prefix = 'krusch-r02-l2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function stubBaseStateMachine(dir, getTaskImpl, overrides = {}) {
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

// ─── #1 [P0] contract.js lexical check, node_modules block, symlink realpath check ───
test('R02-L2 #1: runInStagedTree allows ..notes.txt, rejects node_modules & escaping symlinks, and links node_modules after overlay', async () => {
  const dir = createTempDir('krusch-contract-r02-');
  const outsideDir = createTempDir('krusch-outside-r02-');
  const outsideFile = path.join(outsideDir, 'target.js');
  fs.writeFileSync(outsideFile, 'ORIGINAL_OUTSIDE', 'utf-8');
  fs.mkdirSync(path.join(dir, 'node_modules', 'demo-pkg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'demo-pkg', 'index.js'), 'module.exports = "orig";', 'utf-8');

  try {
    // 1a. ..notes.txt must be ALLOWED (not treated as parent escape)
    const dotDotAllowed = await KruschVerificationContract.runInStagedTree(
      dir,
      [{ filePath: '..notes.txt', stagedContent: 'hello-dotdot' }],
      {
        command: `node -e "const fs=require('fs'); if(fs.readFileSync('..notes.txt','utf8')!=='hello-dotdot') process.exit(1);"`,
        sandbox: false
      }
    );
    assert.equal(dotDotAllowed.passed, true);
    assert.equal(dotDotAllowed.exitCode, 0);

    // 1b. .. and ../escape.js must be REJECTED with status BLOCKED
    for (const badPath of ['..', '../escape.js', '../../outside.js']) {
      const esc = await KruschVerificationContract.runInStagedTree(
        dir,
        [{ filePath: badPath, stagedContent: 'evil' }],
        { command: 'npm test', sandbox: false }
      );
      assert.equal(esc.passed, false);
      assert.equal(esc.exitCode, 126);
      assert.equal(esc.status, 'BLOCKED');
      assert.equal(esc.sandboxType, 'rejected');
    }

    // 1c. node_modules overlays must be REJECTED without mutating real node_modules
    for (const nmPath of ['node_modules', 'node_modules/demo-pkg/index.js']) {
      const nmRes = await KruschVerificationContract.runInStagedTree(
        dir,
        [{ filePath: nmPath, stagedContent: 'hacked' }],
        { command: 'npm test', sandbox: false }
      );
      assert.equal(nmRes.passed, false);
      assert.equal(nmRes.exitCode, 126);
      assert.equal(nmRes.status, 'BLOCKED');
      assert.equal(nmRes.sandboxType, 'rejected');
    }
    assert.equal(
      fs.readFileSync(path.join(dir, 'node_modules', 'demo-pkg', 'index.js'), 'utf-8'),
      'module.exports = "orig";'
    );

    // 1d. Symlink inside sandbox pointing outside must be rejected via ancestor realpath check
    const origCopyTree = KruschVerificationContract.copyTree;
    const restoreCopy = patchObject(KruschVerificationContract, {
      copyTree: (src, dest, opts) => {
        origCopyTree(src, dest, opts);
        fs.symlinkSync(outsideDir, path.join(dest, 'linked_out'), 'dir');
      }
    });
    try {
      const symRes = await KruschVerificationContract.runInStagedTree(
        dir,
        [{ filePath: 'linked_out/nested/target.js', stagedContent: 'PWNED' }],
        { command: 'npm test', sandbox: false }
      );
      assert.equal(symRes.passed, false);
      assert.equal(symRes.exitCode, 126);
      assert.equal(symRes.status, 'BLOCKED');
      assert.equal(symRes.sandboxType, 'rejected');
      assert.equal(fs.existsSync(path.join(outsideDir, 'nested', 'target.js')), false);
      assert.equal(fs.readFileSync(outsideFile, 'utf-8'), 'ORIGINAL_OUTSIDE');
    } finally {
      restoreCopy();
    }

    // 1e. node_modules symlink creation is placed after stagedDiffs overlay loop
    const src = fs.readFileSync(path.resolve(process.cwd(), 'src/verify/contract.js'), 'utf-8');
    const overlayLoopIdx = src.indexOf('for (const diff of stagedDiffs)');
    const symlinkIdx = src.indexOf('fs.symlinkSync(srcNodeModules, dstNodeModules');
    assert.ok(overlayLoopIdx !== -1 && symlinkIdx !== -1 && symlinkIdx > overlayLoopIdx);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

// ─── #2 [P1] Persist/restore lastCompletedMessages (tool-only turn) and hasReadInPlan ───
test('R02-L2 #2: resumed task restores tool-only turn exchange and hasReadInPlan transitions PLAN -> IMPLEMENT', async () => {
  const dir = createTempDir('krusch-resume-tool-');
  fs.writeFileSync(path.join(dir, 'readme.txt'), 'hello world\n', 'utf-8');

  let taskPhase = HARNESS_PHASES.PLAN;
  let taskMeta = {};
  const transitions = [];
  let capturedTurn2Messages = null;

  const mock1 = new MockModelAdapter();
  // Tool-only turn (empty text!)
  mock1.setNextResponse({
    text: '',
    toolCalls: [{ id: 'tc_read_1', name: 'read_file', args: { path: 'readme.txt' } }],
    usage: { total_tokens: 10 },
    latencyMs: 1
  });

  const restoreSM = stubBaseStateMachine(
    dir,
    async (id) => ({
      id,
      goal: 'Update readme',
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
    formatContextPrompt: () => ''
  });
  const restoreFsm = patchObject(KruschFSM, {
    loadAllowedTransitions: async () => ({})
  });

  try {
    const sm1 = new KruschStateMachine({ useMock: true, mockAdapter: mock1 });
    const res1 = await sm1.runTask({
      taskId: 'task-r02-resume',
      goal: 'Update readme',
      projectPath: dir,
      maxTurns: 1
    });
    assert.equal(res1.status, HARNESS_PHASES.PLAN);
    assert.equal(taskMeta.hasReadInPlan, true);
    assert.ok(Array.isArray(taskMeta.lastCompletedMessages));
    assert.ok(
      taskMeta.lastCompletedMessages.some(
        (m) => m.role === 'tool' && m.tool_call_id === 'tc_read_1' && String(m.content).includes('hello world')
      )
    );

    // Resume on second machine instance with a prose-only response:
    // must restore the tool-only exchange AND transition PLAN -> IMPLEMENT (NOT COMMITTED)
    const mock2 = new MockModelAdapter();
    mock2.setNextResponse({
      text: 'I inspected readme.txt and am ready to implement.',
      toolCalls: [],
      usage: { total_tokens: 10 },
      latencyMs: 1
    });
    const origExec = mock2.execute.bind(mock2);
    mock2.execute = async (args) => {
      capturedTurn2Messages = args.messages;
      return origExec(args);
    };

    const sm2 = new KruschStateMachine({ useMock: true, mockAdapter: mock2 });
    const res2 = await sm2.runTask({
      taskId: 'task-r02-resume',
      goal: 'Update readme',
      projectPath: dir,
      maxTurns: 1
    });
    assert.equal(res2.status, HARNESS_PHASES.IMPLEMENT);
    assert.deepEqual(transitions, [{ from: HARNESS_PHASES.PLAN, to: HARNESS_PHASES.IMPLEMENT }]);
    assert.ok(
      capturedTurn2Messages.some(
        (m) => m.role === 'tool' && m.tool_call_id === 'tc_read_1' && String(m.content).includes('hello world')
      )
    );

    // Also verify fallback reconstruction from task.events when metadata.lastCompletedMessages/hasReadInPlan absent
    taskPhase = HARNESS_PHASES.PLAN;
    taskMeta = {};
    transitions.length = 0;
    const mock3 = new MockModelAdapter();
    mock3.setNextResponse({
      text: 'Ready to implement from event history.',
      toolCalls: [],
      usage: { total_tokens: 5 },
      latencyMs: 1
    });
    const restoreGetTask = patchObject(KruschStateManager, {
      getTask: async (id) => ({
        id,
        goal: 'Update readme',
        project_path: dir,
        phase: taskPhase,
        metadata: {},
        turns: [],
        events: [{ event_type: 'tool_read_file', payload: { result: { path: 'readme.txt', content: '1 | hello' } } }]
      })
    });
    try {
      const sm3 = new KruschStateMachine({ useMock: true, mockAdapter: mock3 });
      const res3 = await sm3.runTask({
        taskId: 'task-r02-resume-events',
        goal: 'Update readme',
        projectPath: dir,
        maxTurns: 1
      });
      assert.equal(res3.status, HARNESS_PHASES.IMPLEMENT);
      assert.deepEqual(transitions, [{ from: HARNESS_PHASES.PLAN, to: HARNESS_PHASES.IMPLEMENT }]);
    } finally {
      restoreGetTask();
    }
  } finally {
    restoreSM();
    restoreCtx();
    restoreFsm();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #3 [P1] stagingAttemptFailedInThisTurn blocks explicit request_verification too ───
test('R02-L2 #3: failed edit_file in same turn as request_verification keeps task in IMPLEMENT', async () => {
  const dir = createTempDir('krusch-req-verify-block-');
  let taskPhase = HARNESS_PHASES.IMPLEMENT;
  const transitions = [];

  const mock = new MockModelAdapter();
  mock.setNextResponse({
    text: 'Attempt edit and immediately request verification',
    toolCalls: [
      { id: 'ef1', name: 'edit_file', args: { path: 'missing.js', oldString: 'a', newString: 'b' } },
      { id: 'rv1', name: 'request_verification', args: { reason: 'done' } }
    ],
    usage: { total_tokens: 10 },
    latencyMs: 1
  });

  const restoreSM = stubBaseStateMachine(
    dir,
    async (id) => ({ id, goal: 'g', project_path: dir, phase: taskPhase, metadata: {}, turns: [] }),
    {
      getPendingDiffs: async () => [{ id: 1, file_path: 'existing.js', staged_content: 'x' }],
      getStagedDiffs: async () => [{ id: 1, file_path: 'existing.js' }],
      atomicTransitionPhase: async (_id, to) => {
        transitions.push({ from: taskPhase, to });
        taskPhase = to;
        return { from: transitions[transitions.length - 1].from, to };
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
    const sm = new KruschStateMachine({ useMock: true, mockAdapter: mock });
    const res = await sm.runTask({
      taskId: 'task-r02-3',
      goal: 'g',
      projectPath: dir,
      maxTurns: 1
    });
    assert.equal(res.status, HARNESS_PHASES.IMPLEMENT);
    assert.equal(transitions.length, 0);
  } finally {
    restoreSM();
    restoreCtx();
    restoreFsm();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #4 [P1] Capability-rejected verification returns BLOCKED, skips recordVerificationRun & retry burn ───
test('R02-L2 #4: capability-rejected run_command returns status BLOCKED, does not record run, and stays in VERIFY', async () => {
  const dir = createTempDir('krusch-cap-blocked-');
  let recordedRuns = 0;
  let taskPhase = HARNESS_PHASES.VERIFY;
  let updatedMeta = {};

  const restoreSM = stubBaseStateMachine(
    dir,
    async (id) => ({ id, goal: 'g', project_path: dir, phase: taskPhase, metadata: updatedMeta, turns: [] }),
    {
      updateTask: async (_id, patch) => {
        if (patch.metadata) updatedMeta = { ...updatedMeta, ...patch.metadata };
      },
      getPendingDiffs: async () => [{ id: 1, file_path: 'a.js', staged_content: 'x' }],
      getStagedDiffs: async () => [{ id: 1, file_path: 'a.js' }],
      recordVerificationRun: async () => {
        recordedRuns++;
        return { id: recordedRuns };
      },
      atomicTransitionPhase: async (_id, to) => {
        throw new Error(`Unexpected transition ${taskPhase} -> ${to}`);
      }
    }
  );
  const restoreContract = patchObject(KruschVerificationContract, {
    runInStagedTree: async () => ({
      command: 'cat /etc/passwd',
      exitCode: 126,
      stdout: '',
      stderr: 'Capability Violation: rejected',
      passed: false,
      sandboxType: 'rejected',
      stagedTreeExecuted: true
    })
  });
  const restoreCtx = patchObject(KruschContextClient, {
    assembleContext: async () => ({}),
    formatContextPrompt: () => ''
  });
  const restoreFsm = patchObject(KruschFSM, {
    loadAllowedTransitions: async () => ({})
  });

  try {
    // Tool-level check (with autoApprove policy so command reaches runInStagedTree capability validator)
    const tools = new KruschTools('t-r02-4', dir, {
      policy: new KruschApprovalPolicy({ autoApprove: true })
    });
    const toolRes = await tools.executeTool(
      'run_command',
      { command: 'cat /etc/passwd' },
      { phase: HARNESS_PHASES.VERIFY }
    );
    assert.equal(toolRes.status, 'BLOCKED');
    assert.equal(toolRes.passed, false);
    assert.equal(recordedRuns, 0);

    // State-machine check (even with mock contract omitting status)
    const mock = new MockModelAdapter();
    mock.setNextResponse({
      text: 'Trying disallowed command',
      toolCalls: [{ id: 'rc1', name: 'run_command', args: { command: 'cat /etc/passwd' } }],
      usage: { total_tokens: 10 },
      latencyMs: 1
    });
    const sm = new KruschStateMachine({ useMock: true, mockAdapter: mock, maxPhaseRevisits: 0, autoApprove: true });
    const res = await sm.runTask({
      taskId: 't-r02-4',
      goal: 'g',
      projectPath: dir,
      maxTurns: 1
    });
    assert.equal(res.status, HARNESS_PHASES.VERIFY);
    assert.equal(res.verificationFeedbackMetrics.verifyRuns, 0);
    assert.equal(res.verificationFeedbackMetrics.verifyFailures, 0);
    assert.equal(recordedRuns, 0);
    assert.equal(updatedMeta.verifyFailureRevisits, undefined);
  } finally {
    restoreSM();
    restoreContract();
    restoreCtx();
    restoreFsm();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #5 [P1] APPROVAL_GATE entry/resume commits when all diffs are already APPLIED ───
test('R02-L2 #5: APPROVAL_GATE entry/resume commits iff all diffs are APPLIED and none are PENDING/APPLYING/REJECTED', async () => {
  const dir = createTempDir('krusch-appgate-r02-');
  let taskPhase = HARNESS_PHASES.APPROVAL_GATE;
  let allDiffs = [{ id: 1, file_path: 'a.js', status: 'APPLIED' }];
  let transitions = [];

  const restoreSM = stubBaseStateMachine(
    dir,
    async (id) => ({ id, goal: 'g', project_path: dir, phase: taskPhase, metadata: {}, turns: [] }),
    {
      getPendingDiffs: async () => [],
      getStagedDiffs: async () => allDiffs,
      getLatestVerificationRun: async () => ({ passed: true, exit_code: 0 }),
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
    formatContextPrompt: () => ''
  });
  const restoreFsm = patchObject(KruschFSM, {
    loadAllowedTransitions: async () => ({})
  });

  try {
    // Case A: All APPLIED -> transitions APPROVAL_GATE -> COMMITTED immediately on entry (0 turns needed)
    const sm1 = new KruschStateMachine({ useMock: true, mockAdapter: new MockModelAdapter() });
    const res1 = await sm1.runTask({
      taskId: 't-ag-applied',
      goal: 'g',
      projectPath: dir,
      maxTurns: 2
    });
    assert.equal(res1.status, HARNESS_PHASES.COMMITTED);
    assert.equal(res1.turnsExecuted, 0);
    assert.deepEqual(transitions, [{ from: HARNESS_PHASES.APPROVAL_GATE, to: HARNESS_PHASES.COMMITTED }]);

    // Case B: Contains REJECTED diff -> MUST stay in APPROVAL_GATE
    taskPhase = HARNESS_PHASES.APPROVAL_GATE;
    transitions = [];
    allDiffs = [
      { id: 1, file_path: 'a.js', status: 'APPLIED' },
      { id: 2, file_path: 'b.js', status: 'REJECTED' }
    ];
    const mock2 = new MockModelAdapter();
    mock2.setNextResponse({ text: 'Waiting', toolCalls: [], usage: { total_tokens: 5 }, latencyMs: 1 });
    const sm2 = new KruschStateMachine({ useMock: true, mockAdapter: mock2 });
    const res2 = await sm2.runTask({
      taskId: 't-ag-rejected',
      goal: 'g',
      projectPath: dir,
      maxTurns: 1
    });
    assert.equal(res2.status, HARNESS_PHASES.APPROVAL_GATE);
    assert.equal(transitions.length, 0);

    // Case C: Contains APPLYING diff -> MUST stay in APPROVAL_GATE
    taskPhase = HARNESS_PHASES.APPROVAL_GATE;
    allDiffs = [
      { id: 1, file_path: 'a.js', status: 'APPLIED' },
      { id: 2, file_path: 'b.js', status: 'APPLYING' }
    ];
    const mock3 = new MockModelAdapter();
    mock3.setNextResponse({ text: 'Waiting', toolCalls: [], usage: { total_tokens: 5 }, latencyMs: 1 });
    const sm3 = new KruschStateMachine({ useMock: true, mockAdapter: mock3 });
    const res3 = await sm3.runTask({
      taskId: 't-ag-applying',
      goal: 'g',
      projectPath: dir,
      maxTurns: 1
    });
    assert.equal(res3.status, HARNESS_PHASES.APPROVAL_GATE);
    assert.equal(transitions.length, 0);
  } finally {
    restoreSM();
    restoreCtx();
    restoreFsm();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #6 [P1] Deferred compact_context error updates turnHistory[last].toolError ───
test('R02-L2 #6: deferred compact_context errors feed into turnHistory.toolError and trajectory guard', async () => {
  const dir = createTempDir('krusch-compact-err-');
  let taskPhase = HARNESS_PHASES.PLAN;
  const mock = new MockModelAdapter();
  for (let i = 0; i < 3; i++) {
    mock.setNextResponse({
      text: `Compact attempt ${i}`,
      toolCalls: [{ id: `cc${i}`, name: 'compact_context', args: { mode: 'invalid_mode' } }],
      usage: { total_tokens: 10 },
      latencyMs: 1
    });
  }

  const restoreSM = stubBaseStateMachine(
    dir,
    async (id) => ({ id, goal: 'g', project_path: dir, phase: taskPhase, metadata: {}, turns: [] }),
    {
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
    const sm = new KruschStateMachine({
      useMock: true,
      mockAdapter: mock,
      pinnedModel: 'mock/test',
      contextMode: 'model_driven',
      maxConsecutiveToolErrors: 2
    });
    const res = await sm.runTask({
      taskId: 't-compact-err',
      goal: 'g',
      projectPath: dir,
      maxTurns: 4
    });
    assert.equal(res.status, HARNESS_PHASES.ABORTED);
    assert.equal(res.turnsExecuted, 2);
    assert.match(res.reason, /consecutive tool failures/i);
  } finally {
    restoreSM();
    restoreCtx();
    restoreFsm();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #7 [P1] KruschFSM.transitionTo(ABORTED) idempotent across concurrent abort race ───
test('R02-L2 #7: KruschFSM.transitionTo(ABORTED) is idempotent when concurrent abort races between pre-check and DB lock', async () => {
  let dbPhase = HARNESS_PHASES.PLAN;
  const restore = patchObject(KruschStateManager, {
    getTask: async (id) => ({ id, phase: dbPhase }),
    atomicTransitionPhase: async () => {
      // Simulate concurrent abort committing ABORTED before lock acquisition
      dbPhase = HARNESS_PHASES.ABORTED;
      throw new Error('INVALID_TASK_STATE: cannot transition from ABORTED to ABORTED');
    }
  });
  const restoreLoad = patchObject(KruschFSM, {
    loadAllowedTransitions: async () => ({})
  });
  try {
    const fsm = new KruschFSM('task-race', HARNESS_PHASES.PLAN);
    const res = await fsm.transitionTo(HARNESS_PHASES.ABORTED, { reason: 'timeout' });
    assert.equal(res.from, HARNESS_PHASES.ABORTED);
    assert.equal(res.to, HARNESS_PHASES.ABORTED);
    assert.equal(res.idempotent, true);
    assert.equal(fsm.currentPhase, HARNESS_PHASES.ABORTED);

    // Also preserve idempotent: true when atomicTransitionPhase itself returns it
    dbPhase = HARNESS_PHASES.PLAN;
    const restoreIdemp = patchObject(KruschStateManager, {
      atomicTransitionPhase: async () => {
        dbPhase = HARNESS_PHASES.ABORTED;
        return { from: HARNESS_PHASES.ABORTED, to: HARNESS_PHASES.ABORTED, idempotent: true };
      }
    });
    try {
      const fsm2 = new KruschFSM('task-race-2', HARNESS_PHASES.PLAN);
      const res2 = await fsm2.transitionTo(HARNESS_PHASES.ABORTED, { reason: 'timeout' });
      assert.equal(res2.idempotent, true);
    } finally {
      restoreIdemp();
    }
  } finally {
    restore();
    restoreLoad();
  }
});

// ─── #8 [P1] sandbox: false disables nodePermission so node --test can spawn child processes ───
test('R02-L2 #8: sandbox: false runs node --test via process_jail without ERR_ACCESS_DENIED', async () => {
  const dir = createTempDir('krusch-sandbox-false-');
  const testFile = path.join(dir, 'sample.test.js');
  fs.writeFileSync(
    testFile,
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1 + 1, 2));\n",
    'utf-8'
  );
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf-8');
  try {
    const res = await KruschVerificationContract.runInStagedTree(
      dir,
      [{ filePath: 'note.txt', stagedContent: 'ok' }],
      { command: 'node --test sample.test.js', sandbox: false }
    );
    assert.equal(res.passed, true, `Expected pass, got stderr: ${res.stderr}`);
    assert.equal(res.sandboxType, 'process_jail');
    assert.doesNotMatch(res.stderr, /ERR_ACCESS_DENIED/);

    // Direct KruschSandbox.run({ sandbox: false }) also avoids node_permission
    const direct = await KruschSandbox.run({
      command: 'node --test sample.test.js',
      cwd: dir,
      options: { sandbox: false }
    });
    assert.equal(direct.passed, true, `Expected direct pass, got stderr: ${direct.stderr}`);
    assert.equal(direct.sandboxType, 'process_jail');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #9 [P1] Emergency compaction trims edit_file args and has atomic block-level fallback ───
test('R02-L2 #9: emergency compaction trims edit_file arguments and falls back to atomic block-level dropping', () => {
  const mgr = new ModelDrivenContextManager({ tokenBudget: 500, hardFallbackRatio: 0.9 });
  const bigEmoji = '🚀'.repeat(1200);
  const messages = [
    { role: 'user', content: 'Refactor codebase' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'e1',
          type: 'function',
          function: {
            name: 'edit_file',
            arguments: JSON.stringify({
              path: 'src/a.js',
              oldString: bigEmoji,
              newString: `UPDATED_${bigEmoji}`
            })
          }
        }
      ]
    },
    { role: 'tool', tool_call_id: 'e1', content: 'STAGED' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'r2',
          type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/b.js' }) }
        }
      ]
    },
    { role: 'tool', tool_call_id: 'r2', content: 'OK' }
  ];

  const res = mgr.prepareTurnMessages(messages, (m) => m, 100);
  assert.equal(res.emergencyFallbackTriggered, true);
  assert.ok(res.estimatedTokensAfter < res.estimatedTokensBefore);

  // Verify any surviving edit_file call has valid JSON and well-formed UTF-16
  for (const msg of res.messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc.function?.name === 'edit_file') {
          const parsed = JSON.parse(tc.function.arguments);
          assert.equal(parsed.oldString, parsed.oldString.toWellFormed());
          assert.equal(parsed.newString, parsed.newString.toWellFormed());
          assert.ok(parsed.oldString.length < bigEmoji.length);
        }
      }
    }
  }

  // Now force block-level fallback with many small blocks exceeding hardLimit
  const tinyMgr = new ModelDrivenContextManager({ tokenBudget: 160, hardFallbackRatio: 0.9 });
  const manyBlocks = [{ role: 'user', content: 'Goal' }];
  for (let i = 1; i <= 12; i++) {
    manyBlocks.push({
      role: 'assistant',
      content: '',
      tool_calls: [{ id: `c_${i}`, type: 'function', function: { name: 'read_file', arguments: `{"path":"f${i}.js"}` } }]
    });
    manyBlocks.push({ role: 'tool', tool_call_id: `c_${i}`, content: `line-${i}-content-ok` });
  }
  const blockRes = tinyMgr.prepareTurnMessages(manyBlocks, (m) => m, 40);
  assert.equal(blockRes.emergencyFallbackTriggered, true);
  assert.ok(blockRes.messages.length < manyBlocks.length);
  assert.ok(estimateMessagesTokens(blockRes.messages) + Math.ceil(40 / 4) <= Math.floor(160 * 0.9));
  // Every assistant.tool_calls stays paired with its tool response (no orphaned tools)
  const rebuiltBlocks = buildTurnBlocks(blockRes.messages);
  for (const b of rebuiltBlocks) {
    if (b.messages[0]?.role === 'tool') {
      assert.fail('Orphaned tool message found after block-level emergency compaction');
    }
  }
  assert.equal(blockRes.messages[blockRes.messages.length - 1].tool_call_id, 'c_12');
});

// ─── #10 [P1] ApiToBrowserFallbackAgent cancels body & aborts controller on 503 fallback ───
test('R02-L2 #10: ApiToBrowserFallbackAgent cancels response body and aborts controller on HTTP 503 before fallback', async () => {
  let cancelCalled = false;
  let capturedSignal = null;
  let signalAbortedAtBrowser = false;

  const agent = new ApiToBrowserFallbackAgent({
    apiTimeoutMs: 500,
    browserDriver: async () => {
      signalAbortedAtBrowser = Boolean(capturedSignal?.aborted);
      return { html: '<div id="v">fallback-ok</div>' };
    },
    fetchImpl: async (_url, init) => {
      capturedSignal = init.signal;
      return {
        ok: false,
        status: 503,
        headers: { get: () => 'text/plain' },
        body: {
          cancel: async () => {
            cancelCalled = true;
          }
        }
      };
    }
  });

  const res = await agent.execute({
    actionName: 'cancel-503',
    apiRequest: { url: 'https://example.com/api' },
    guiWorkflow: { url: 'https://example.com/ui', extractSelector: '#v' }
  });

  assert.equal(res.ok, true);
  assert.equal(res.data.fallbackTriggered, true);
  assert.equal(res.data.fallbackReason, 'HTTP_503');
  assert.equal(cancelCalled, true);
  assert.equal(signalAbortedAtBrowser, true);
});

// ─── #11 [P1] KruschToolNormalizer rejects filtered/empty responses & preserves CONTINUATION ───
test('R02-L2 #11: KruschToolNormalizer rejects filtered/empty turns while preserving CONTINUATION', () => {
  for (const reason of ['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT']) {
    assert.throws(
      () => KruschToolNormalizer.parseGeminiResponse({
        candidates: [{ finishReason: reason, content: { parts: [] } }]
      }),
      new RegExp(reason)
    );
  }

  // Legitimate CONTINUATION signal must be preserved
  const cont = KruschToolNormalizer.parseGeminiResponse({
    candidates: [{ finishReason: 'CONTINUATION', content: { parts: [{ text: 'partial' }] } }]
  });
  assert.equal(cont.finishReason, 'CONTINUATION');
  assert.equal(cont.text, 'partial');

  // OpenAI content_filter with empty message rejected
  assert.throws(
    () => KruschToolNormalizer.parseOpenAIResponse({
      choices: [{ finish_reason: 'content_filter', message: { content: '' } }]
    }),
    /content_filter/
  );

  // Ollama { done: true } with no message/content/tool_calls rejected
  assert.throws(
    () => KruschToolNormalizer.parseOllamaResponse({ done: true }),
    /empty message/i
  );
  assert.throws(
    () => KruschToolNormalizer.parseOllamaResponse({ done: true, message: { role: 'assistant', content: '   ' } }),
    /empty message/i
  );
});

// ─── #12 [P1] MockModelAdapter receives verificationCommand and completes under autoApprove false/true ───
test('R02-L2 #12: MockModelAdapter simulateTrajectory receives verificationCommand and passes with autoApprove false/true', async () => {
  const dir = createTempDir('krusch-mock-cmd-');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf-8');
  fs.writeFileSync(
    path.join(dir, 'verify.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('auth', () => assert.equal(1, 1));\n",
    'utf-8'
  );
  const authCmd = 'node --test verify.test.js';

  for (const autoApprove of [false, true]) {
    let taskPhase = HARNESS_PHASES.INIT;
    let pending = [];
    let latestRun = null;

    const mock = new MockModelAdapter({ simulateTrajectory: true });
    const restoreSM = stubBaseStateMachine(
      dir,
      async (id) => ({ id, goal: 'g', project_path: dir, phase: taskPhase, metadata: {}, turns: [] }),
      {
        createTask: async ({ id, goal, projectPath, phase, verificationCommand }) => {
          taskPhase = phase;
          return { id: id || `t-${autoApprove}`, goal, project_path: projectPath, phase, verification_command: verificationCommand, metadata: {} };
        },
        stageDiff: async (_id, payload) => {
          const row = { id: 1, file_path: payload.filePath, staged_content: payload.stagedContent, sha256_hash: sha256(payload.stagedContent), status: 'PENDING' };
          pending = [row];
          return row;
        },
        getPendingDiffs: async () => pending,
        getStagedDiffs: async () => pending,
        recordVerificationRun: async (_id, run) => {
          latestRun = { ...run, exit_code: run.exitCode };
          return { id: 1 };
        },
        getLatestVerificationRun: async () => latestRun,
        applyDiffBatch: async () => {
          pending = [];
          return { status: 'APPLIED', appliedCount: 1, diffs: [] };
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
      const sm = new KruschStateMachine({ useMock: true, mockAdapter: mock });
      const res = await sm.runTask({
        goal: 'Mock verify command test',
        projectPath: dir,
        verificationCommand: authCmd,
        autoApprove,
        maxTurns: 6
      });
      assert.equal(res.status, autoApprove ? HARNESS_PHASES.COMMITTED : HARNESS_PHASES.APPROVAL_GATE);
      assert.equal(latestRun.command, authCmd);
    } finally {
      restoreSM();
      restoreCtx();
      restoreFsm();
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

// ─── #13 Cross-lens L1 #4: searchCodeSymbols receives projectPath scope ───
test('R02-L2 #13: KruschTools and KruschStateMachine pass projectPath to KruschContextClient.searchCodeSymbols', async () => {
  const dir = createTempDir('krusch-scope-l1-');
  const realDir = fs.realpathSync(dir);
  const calls = [];

  const restoreCtx = patchObject(KruschContextClient, {
    assembleContext: async () => ({}),
    formatContextPrompt: () => '',
    searchCodeSymbols: async (q, limit, opts) => {
      calls.push({ q, limit, opts });
      return [];
    }
  });
  const restoreSM = stubBaseStateMachine(
    dir,
    async (id) => ({ id, goal: 'g', project_path: realDir, phase: HARNESS_PHASES.VERIFY, metadata: {}, turns: [] }),
    {
      getPendingDiffs: async () => [{ id: 1, file_path: 'a.js', staged_content: 'x' }],
      getStagedDiffs: async () => [{ id: 1, file_path: 'a.js' }],
      recordVerificationRun: async () => ({ id: 1 }),
      atomicTransitionPhase: async (_id, to) => ({ from: HARNESS_PHASES.VERIFY, to })
    }
  );
  const restoreContract = patchObject(KruschVerificationContract, {
    runInStagedTree: async () => ({
      command: 'npm test',
      exitCode: 1,
      stdout: '',
      stderr: 'ReferenceError: missingHelper is not defined',
      passed: false,
      sandboxType: 'process_jail',
      stagedTreeExecuted: true
    })
  });
  const restoreFsm = patchObject(KruschFSM, {
    loadAllowedTransitions: async () => ({})
  });

  try {
    // 13a. KruschTools.executeTool('search_symbols')
    const tools = new KruschTools('t-scope', realDir);
    await tools.executeTool('search_symbols', { query: 'myFn' });
    assert.deepEqual(calls[0].opts, { projectPath: realDir });

    // 13b. KruschStateMachine VERIFY failure remediation REFETCH_SYMBOLS
    const mock = new MockModelAdapter();
    mock.setNextResponse({
      text: 'Running tests',
      toolCalls: [{ id: 'rc1', name: 'run_command', args: { command: 'npm test' } }],
      usage: { total_tokens: 10 },
      latencyMs: 1
    });
    const sm = new KruschStateMachine({ useMock: true, mockAdapter: mock, autoApprove: true });
    await sm.runTask({ taskId: 't-scope-sm', goal: 'g', projectPath: dir, maxTurns: 1 });
    const remediationCall = calls.find((c) => c.q === 'missinghelper');
    assert.ok(remediationCall, 'Expected REFETCH_SYMBOLS call for missinghelper');
    assert.deepEqual(remediationCall.opts, { projectPath: realDir });
  } finally {
    restoreCtx();
    restoreSM();
    restoreContract();
    restoreFsm();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #14 Cross-lens L3 #7, #8, #10: resolveProviderForModel, buildPayload, costGuard ───
test('R02-L2 #14: ModelRegistry.resolveProviderForModel, OpenRouter/Ollama buildPayload, and costGuard integration', async () => {
  // 14a. ModelRegistry.resolveProviderForModel matches getAdapter()
  const origGemKey = process.env.GEMINI_API_KEY;
  try {
    delete process.env.GEMINI_API_KEY;
    assert.equal(ModelRegistry.resolveProviderForModel('mock/test'), 'mock');
    assert.equal(ModelRegistry.resolveProviderForModel('ollama/qwen4:latest'), 'ollama');
    assert.equal(ModelRegistry.resolveProviderForModel('qwen4-35b-a3b:arete-wave82'), 'ollama');
    assert.equal(ModelRegistry.resolveProviderForModel('gemini-4-argon'), 'gemini');
    assert.equal(ModelRegistry.resolveProviderForModel('google/gemini-4-argon'), 'openrouter');
    assert.equal(ModelRegistry.resolveProviderForModel('google/gemini-4-argon', { gemini: {} }), 'gemini');
    process.env.GEMINI_API_KEY = 'test-key';
    assert.equal(ModelRegistry.resolveProviderForModel('google/gemini-4-argon'), 'gemini');
    assert.equal(ModelRegistry.resolveProviderForModel('anthropic/claude-3-7-sonnet'), 'openrouter');
  } finally {
    if (origGemKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origGemKey;
  }

  // 14b. OpenRouterAdapter.buildPayload & OllamaAdapter.buildPayload parity with GeminiAdapter.buildPayload
  const msgs = [
    { role: 'system', content: 'INVARIANT PREFIX BLOCK' },
    { role: 'user', content: 'Hello' }
  ];
  const gemPayload = GeminiAdapter.buildPayload({ modelId: 'gemini-4-argon', messages: msgs });
  const orPayload = OpenRouterAdapter.buildPayload(msgs, [], { modelId: 'anthropic/claude-3-7-sonnet' });
  const olPayload = OllamaAdapter.buildPayload(msgs, [], { modelId: 'ollama/qwen4-35b-a3b:arete-wave82' });

  const gemSys = gemPayload.systemInstruction.parts.map((p) => p.text).join('');
  const orSys = orPayload.messages.find((m) => m.role === 'system').content;
  const olSys = olPayload.messages.find((m) => m.role === 'system').content;
  assert.equal(sha256(gemSys), sha256(orSys));
  assert.equal(sha256(gemSys), sha256(olSys));
  assert.equal(olPayload.model, 'qwen4-35b-a3b:arete-wave82');

  // Verify execute() uses buildPayload
  const origOrBuild = OpenRouterAdapter.buildPayload;
  const origOlBuild = OllamaAdapter.buildPayload;
  const origFetch = globalThis.fetch;
  let orBuildCalled = false;
  let olBuildCalled = false;
  OpenRouterAdapter.buildPayload = (...args) => { orBuildCalled = true; return origOrBuild(...args); };
  OllamaAdapter.buildPayload = (...args) => { olBuildCalled = true; return origOlBuild(...args); };
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      done: true,
      done_reason: 'stop',
      message: { content: 'ok' }
    })
  });
  try {
    await new OpenRouterAdapter({ apiKey: 'test' }).execute({ modelId: 'openai/gpt-4o', messages: msgs });
    await new OllamaAdapter({ host: 'http://127.0.0.1:11434' }).execute({ modelId: 'ollama/gemma4:e2b', messages: msgs });
    assert.equal(orBuildCalled, true);
    assert.equal(olBuildCalled, true);
  } finally {
    OpenRouterAdapter.buildPayload = origOrBuild;
    OllamaAdapter.buildPayload = origOlBuild;
    globalThis.fetch = origFetch;
  }

  // 14c. costGuard integration in KruschStateMachine
  const dir = createTempDir('krusch-costguard-');
  let taskPhase = HARNESS_PHASES.IMPLEMENT;
  const costGuard = new CostKillSwitchMiddleware({
    hardLimitUsd: 0.001,
    softFallbackRatio: 0.8,
    maxLoopDepth: 5
  });
  const guardEvents = [];
  const restoreSM = stubBaseStateMachine(
    dir,
    async (id) => ({ id, goal: 'g', project_path: dir, phase: taskPhase, metadata: {}, turns: [] }),
    {
      recordEvent: async (_id, _t, type, payload) => {
        guardEvents.push({ type, payload });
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
    let adapterCalled = false;
    const mock = new MockModelAdapter();
    mock.execute = async () => {
      adapterCalled = true;
      return { text: 'ok', toolCalls: [], usage: { prompt_tokens: 100, completion_tokens: 50 }, latencyMs: 1 };
    };
    const sm = new KruschStateMachine({
      pinnedModel: 'openai/gpt-5',
      costGuard
    });
    sm.registry.getAdapter = () => mock;
    const res = await sm.runTask({
      taskId: 't-cost-halt',
      goal: 'expensive task',
      projectPath: dir,
      maxTurns: 2
    });
    assert.equal(res.status, HARNESS_PHASES.ABORTED);
    assert.equal(adapterCalled, false);
    assert.ok(guardEvents.some((e) => e.type === 'cost_guard_halt'));

    // Also test reservation reconciliation & release on error using a spy costGuard
    taskPhase = HARNESS_PHASES.PLAN;
    const calls = [];
    const spyGuard = {
      evaluatePreTurn: (params) => {
        calls.push(['pre', params.modelId]);
        return { ok: true, data: { allowed: true, reservationId: 'res_42', effectiveModel: params.modelId } };
      },
      recordTurnSpend: (params) => {
        calls.push(['record', params.reservationId, params.promptTokens, params.completionTokens]);
      },
      releaseReservation: (taskId, resId) => {
        calls.push(['release', taskId, resId]);
      }
    };
    const okMock = new MockModelAdapter();
    okMock.setNextResponse({
      text: 'done',
      toolCalls: [],
      usage: { prompt_tokens: 120, completion_tokens: 30 },
      latencyMs: 1
    });
    const smOk = new KruschStateMachine({ useMock: true, mockAdapter: okMock, costGuard: spyGuard });
    await smOk.runTask({ taskId: 't-cost-ok', goal: 'cheap task', projectPath: dir, maxTurns: 1 });
    assert.equal(calls[0][0], 'pre');
    assert.deepEqual(calls[1], ['record', 'res_42', 120, 30]);

    // Release reservation on adapter throw
    taskPhase = HARNESS_PHASES.PLAN;
    calls.length = 0;
    const errMock = new MockModelAdapter();
    errMock.execute = async () => { throw new Error('BOOM'); };
    const smErr = new KruschStateMachine({ useMock: true, mockAdapter: errMock, costGuard: spyGuard });
    await assert.rejects(
      () => smErr.runTask({ taskId: 't-cost-err', goal: 'fail task', projectPath: dir, maxTurns: 1 }),
      /BOOM/
    );
    assert.deepEqual(calls[1], ['release', 't-cost-err', 'res_42']);
  } finally {
    restoreSM();
    restoreCtx();
    restoreFsm();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
