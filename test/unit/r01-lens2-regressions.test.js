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
import { ModelDrivenContextManager, estimateMessagesTokens } from '../../src/workflow/context-manager.js';
import { KruschTools } from '../../src/tools/index.js';
import { ApiToBrowserFallbackAgent } from '../../src/tools/api-browser-fallback.js';
import { KruschSandbox } from '../../src/verify/sandbox.js';
import { KruschVerificationContract } from '../../src/verify/contract.js';
import { KruschTestRunner } from '../../src/verify/test-runner.js';
import { extractBoundedLineWindow } from '../../src/verify/assertion-feedback.js';
import { KruschToolNormalizer } from '../../src/models/tool-normalizer.js';
import { OllamaAdapter } from '../../src/models/providers/ollama.js';
import { GeminiAdapter } from '../../src/models/providers/gemini.js';
import { MockModelAdapter } from '../../src/models/providers/mock.js';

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

function createTempDir(prefix = 'krusch-r01-l2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ─── #1 [P0] Resume rejects workspace root mismatch (canonical path comparison) ───
test('R01-L2 #1: resuming existing task with mismatched projectPath throws TASK_PROJECT_MISMATCH', async () => {
  const dirA = createTempDir('krusch-ws-a-');
  const dirB = createTempDir('krusch-ws-b-');
  const restore = patchObject(KruschStateManager, {
    recoverInFlightApplies: async () => [],
    pruneExpiredLeases: async () => [],
    getTask: async (id) => ({
      id,
      goal: 'test',
      project_path: dirA,
      phase: HARNESS_PHASES.IMPLEMENT,
      metadata: {},
      turns: []
    })
  });
  try {
    const sm = new KruschStateMachine({ useMock: true, mockAdapter: new MockModelAdapter() });
    await assert.rejects(
      () => sm.runTask({ taskId: 'task-mismatch-1', goal: 'test', projectPath: dirB, maxTurns: 1 }),
      /TASK_PROJECT_MISMATCH/
    );
  } finally {
    restore();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

// ─── #2 [P0] edit_file preserves original_content and rejects concurrent disk drift ───
test('R01-L2 #2: edit_file preserves first staged diff originalContent and rejects disk drift', async () => {
  const dir = createTempDir('krusch-edit-drift-');
  const filePath = path.join(dir, 'app.js');
  const origContent = 'export const x = 1;\n';
  const origSha = sha256(origContent);
  fs.writeFileSync(filePath, origContent, 'utf-8');

  let capturedStageCall = null;
  let pendingRows = [
    {
      id: 10,
      file_path: 'app.js',
      original_content: origContent,
      original_sha256: origSha,
      staged_content: 'export const x = 2;\n'
    }
  ];

  const restore = patchObject(KruschStateManager, {
    getPendingDiffs: async () => pendingRows,
    stageDiff: async (_taskId, payload) => {
      capturedStageCall = payload;
      return { id: 10, file_path: 'app.js', sha256_hash: sha256(payload.stagedContent), lease_expires_at: null };
    }
  });

  try {
    const tools = new KruschTools('t-edit', dir);

    // Restaging against matching disk preserves originalContent
    const okRes = await tools.executeTool(
      'edit_file',
      { path: 'app.js', oldString: 'x = 2', newString: 'x = 3' },
      { phase: HARNESS_PHASES.IMPLEMENT }
    );
    assert.equal(okRes.status, 'STAGED');
    assert.equal(capturedStageCall.originalContent, origContent);
    assert.equal(capturedStageCall.stagedContent, 'export const x = 3;\n');

    // Now simulate concurrent disk drift
    fs.writeFileSync(filePath, 'export const x = 999;\n', 'utf-8');
    capturedStageCall = null;
    const driftRes = await tools.executeTool(
      'edit_file',
      { path: 'app.js', oldString: 'x = 2', newString: 'x = 4' },
      { phase: HARNESS_PHASES.IMPLEMENT }
    );
    assert.equal(driftRes.error, 'DISK_DRIFT_CONFLICT');
    assert.equal(capturedStageCall, null);

    // New-file pending diff where file concurrently appeared on disk
    pendingRows = [
      {
        id: 11,
        file_path: 'app.js',
        original_content: null,
        original_sha256: null,
        staged_content: 'export const x = 2;\n'
      }
    ];
    const newDriftRes = await tools.executeTool(
      'edit_file',
      { path: 'app.js', oldString: 'x = 2', newString: 'x = 5' },
      { phase: HARNESS_PHASES.IMPLEMENT }
    );
    assert.equal(newDriftRes.error, 'DISK_DRIFT_CONFLICT');
    assert.equal(capturedStageCall, null);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #3 [P1] edit_file propagates getPendingDiffs() DB errors ───
test('R01-L2 #3: edit_file propagates getPendingDiffs DB errors instead of falling back to disk', async () => {
  const dir = createTempDir('krusch-edit-dberr-');
  fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n', 'utf-8');
  const restore = patchObject(KruschStateManager, {
    getPendingDiffs: async () => {
      throw new Error('PG_CONNECTION_LOST');
    }
  });
  try {
    const tools = new KruschTools('t-dberr', dir);
    await assert.rejects(
      () => tools.executeTool('edit_file', { path: 'a.js', oldString: 'a = 1', newString: 'a = 2' }, { phase: HARNESS_PHASES.IMPLEMENT }),
      /PG_CONNECTION_LOST/
    );
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #4 [P1] Task resume persists/restores verifyFailureRevisits, prior turns & turnNumber ───
test('R01-L2 #4: resumed task restores prior messages, increments turnNumber, and enforces persisted verifyFailureRevisits', async () => {
  const dir = createTempDir('krusch-resume-');
  let taskPhase = HARNESS_PHASES.VERIFY;
  let taskMeta = { verifyFailureRevisits: 3 };
  const recordedTurns = [];
  const updatedMetas = [];
  let capturedInputMessages = null;

  const mock = new MockModelAdapter();
  mock.setNextResponse({
    text: 'Re-running verification command.',
    toolCalls: [{ id: 'rc1', name: 'run_command', args: { command: 'node -e "process.exit(1)"' } }],
    usage: { total_tokens: 10 },
    latencyMs: 1
  });
  const origExec = mock.execute.bind(mock);
  mock.execute = async (args) => {
    capturedInputMessages = args.messages;
    return origExec(args);
  };

  const restoreSM = patchObject(KruschStateManager, {
    recoverInFlightApplies: async () => [],
    pruneExpiredLeases: async () => [],
    getTask: async (id) => ({
      id,
      goal: 'Fix bug',
      project_path: dir,
      phase: taskPhase,
      metadata: taskMeta,
      turns: [
        {
          turn_number: 4,
          input_messages: [
            { role: 'system', content: 'old sys' },
            { role: 'user', content: 'Original goal message' },
            { role: 'assistant', content: 'Prior assistant analysis from turn 4' }
          ],
          output_text: 'Prior assistant analysis from turn 4'
        }
      ]
    }),
    updateTask: async (_id, patch) => {
      if (patch.metadata) {
        taskMeta = { ...taskMeta, ...patch.metadata };
        updatedMetas.push(patch.metadata);
      }
      if (patch.phase) taskPhase = patch.phase;
    },
    recordEvent: async () => ({}),
    recordTurn: async (_id, turn) => {
      recordedTurns.push(turn);
      return { id: 100 + recordedTurns.length };
    },
    getPendingDiffs: async () => [{ id: 1, file_path: 'a.js', staged_content: 'x' }],
    getStagedDiffs: async () => [{ id: 1, file_path: 'a.js', staged_content: 'x' }],
    getLatestVerificationRun: async () => ({ passed: false, exit_code: 1 }),
    recordVerificationRun: async () => ({ id: 1 }),
    rejectStagedDiff: async () => ({}),
    atomicTransitionPhase: async (_id, to) => {
      const from = taskPhase;
      taskPhase = to;
      return { from, to };
    }
  });
  const restoreCtx = patchObject(KruschContextClient, {
    assembleContext: async () => ({}),
    formatContextPrompt: () => ''
  });
  const restoreFsm = patchObject(KruschFSM, {
    loadAllowedTransitions: async () => ({})
  });

  try {
    const sm = new KruschStateMachine({ useMock: true, mockAdapter: mock, maxPhaseRevisits: 3, autoApprove: true });
    const res = await sm.runTask({
      taskId: 'task-resume-4',
      goal: 'Fix bug',
      projectPath: dir,
      maxTurns: 2
    });
    // Turn number must continue from 4 -> 5, NOT reset to 1
    assert.equal(recordedTurns[0].turnNumber, 5);
    // Prior turn content must be restored into messages
    assert.ok(capturedInputMessages.some((m) => String(m.content).includes('Prior assistant analysis from turn 4')));
    // verifyFailureRevisits was 3, failing again reaches 4 > 3 -> ABORTED and persisted
    assert.equal(res.status, HARNESS_PHASES.ABORTED);
    assert.ok(updatedMetas.some((m) => m.verifyFailureRevisits === 4));
  } finally {
    restoreSM();
    restoreCtx();
    restoreFsm();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #5 [P1] Failed restaging does NOT implicitly advance IMPLEMENT -> VERIFY ───
test('R01-L2 #5: failed edit_file/stage_diff in IMPLEMENT does not advance to VERIFY on unchanged prior diff', async () => {
  const dir = createTempDir('krusch-fail-restage-');
  let taskPhase = HARNESS_PHASES.IMPLEMENT;
  const transitions = [];

  const mock = new MockModelAdapter();
  mock.setNextResponse({
    text: 'Trying edit_file with missing file',
    toolCalls: [{ id: 'ef1', name: 'edit_file', args: { path: 'missing.js', oldString: 'a', newString: 'b' } }],
    usage: { total_tokens: 10 },
    latencyMs: 1
  });

  const restoreSM = patchObject(KruschStateManager, {
    recoverInFlightApplies: async () => [],
    pruneExpiredLeases: async () => [],
    getTask: async (id) => ({ id, goal: 'g', project_path: dir, phase: taskPhase, metadata: {}, turns: [] }),
    updateTask: async () => ({}),
    recordEvent: async () => ({}),
    recordTurn: async () => ({ id: 1 }),
    getPendingDiffs: async () => [{ id: 1, file_path: 'other.js', staged_content: 'const a = 1;', original_content: 'const a = 0;', original_sha256: sha256('const a = 0;') }],
    getStagedDiffs: async () => [{ id: 1, file_path: 'other.js' }],
    getLatestVerificationRun: async () => null,
    atomicTransitionPhase: async (_id, to) => {
      transitions.push({ from: taskPhase, to });
      taskPhase = to;
      return { from: transitions[transitions.length - 1].from, to };
    }
  });
  const restoreCtx = patchObject(KruschContextClient, {
    assembleContext: async () => ({}),
    formatContextPrompt: () => ''
  });
  const restoreFsm = patchObject(KruschFSM, {
    loadAllowedTransitions: async () => ({})
  });

  try {
    const sm = new KruschStateMachine({ useMock: true, mockAdapter: mock });
    const res = await sm.runTask({ taskId: 'task-restage-fail', goal: 'g', projectPath: dir, maxTurns: 1 });
    assert.equal(res.status, HARNESS_PHASES.IMPLEMENT);
    assert.equal(transitions.length, 0);
  } finally {
    restoreSM();
    restoreCtx();
    restoreFsm();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #6 [P1] run_command APPROVAL_REQUIRED / BLOCKED / error-without-exitCode ≠ test failure ───
test('R01-L2 #6: run_command APPROVAL_REQUIRED/BLOCKED preserves payload and does not bounce VERIFY -> IMPLEMENT', async () => {
  const dir = createTempDir('krusch-verify-approval-');
  let taskPhase = HARNESS_PHASES.VERIFY;
  let capturedTurn2Messages = null;

  const mock = new MockModelAdapter();
  mock.setNextResponse({
    text: 'Trying command requiring approval',
    toolCalls: [{ id: 'rc_app', name: 'run_command', args: { command: 'rm -rf /tmp/foo' } }],
    usage: { total_tokens: 10 },
    latencyMs: 1
  });
  mock.setNextResponse({
    text: 'Second turn',
    toolCalls: [{ id: 'rc_inv', name: 'run_command', args: { command: '' } }],
    usage: { total_tokens: 10 },
    latencyMs: 1
  });
  const origExec = mock.execute.bind(mock);
  let execCalls = 0;
  mock.execute = async (args) => {
    execCalls++;
    if (execCalls === 2) capturedTurn2Messages = args.messages;
    return origExec(args);
  };

  const restoreSM = patchObject(KruschStateManager, {
    recoverInFlightApplies: async () => [],
    pruneExpiredLeases: async () => [],
    getTask: async (id) => ({ id, goal: 'g', project_path: dir, phase: taskPhase, metadata: {}, turns: [] }),
    updateTask: async () => ({}),
    recordEvent: async () => ({}),
    recordTurn: async () => ({ id: 1 }),
    requestApproval: async () => ({ id: 777 }),
    getPendingDiffs: async () => [{ id: 1, file_path: 'a.js', staged_content: 'x' }],
    getStagedDiffs: async () => [{ id: 1, file_path: 'a.js' }],
    getLatestVerificationRun: async () => null,
    atomicTransitionPhase: async (_id, to) => {
      throw new Error(`Unexpected transition ${taskPhase} -> ${to}`);
    }
  });
  const restoreCtx = patchObject(KruschContextClient, {
    assembleContext: async () => ({}),
    formatContextPrompt: () => ''
  });
  const restoreFsm = patchObject(KruschFSM, {
    loadAllowedTransitions: async () => ({})
  });

  try {
    const sm = new KruschStateMachine({ useMock: true, mockAdapter: mock, autoApprove: false });
    const res = await sm.runTask({ taskId: 'task-app-req', goal: 'g', projectPath: dir, maxTurns: 2 });
    assert.equal(res.status, HARNESS_PHASES.VERIFY);
    assert.equal(res.verificationFeedbackMetrics.verifyRuns, 0);
    assert.equal(res.verificationFeedbackMetrics.verifyFailures, 0);
    const toolMsg = capturedTurn2Messages.find((m) => m.role === 'tool' && m.tool_call_id === 'rc_app');
    assert.ok(toolMsg);
    const parsedTool = JSON.parse(toolMsg.content);
    assert.equal(parsedTool.status, 'APPROVAL_REQUIRED');
    assert.equal(parsedTool.approvalId, 777);
  } finally {
    restoreSM();
    restoreCtx();
    restoreFsm();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #7 [P1] Resumed APPROVAL_GATE task transitions to COMMITTED after applying last pending diff ───
test('R01-L2 #7: resumed APPROVAL_GATE task transitions to COMMITTED once apply_staged_diff leaves 0 pending diffs', async () => {
  const dir = createTempDir('krusch-appgate-');
  let taskPhase = HARNESS_PHASES.APPROVAL_GATE;
  let pending = [{ id: 42, file_path: 'x.js', staged_content: 'ok' }];

  const mock = new MockModelAdapter();
  mock.setNextResponse({
    text: 'Applying staged diff',
    toolCalls: [{ id: 'ap1', name: 'apply_staged_diff', args: { diffId: 42 } }],
    usage: { total_tokens: 10 },
    latencyMs: 1
  });

  const restoreSM = patchObject(KruschStateManager, {
    recoverInFlightApplies: async () => [],
    pruneExpiredLeases: async () => [],
    getTask: async (id) => ({ id, goal: 'g', project_path: dir, phase: taskPhase, metadata: {}, turns: [] }),
    updateTask: async () => ({}),
    recordEvent: async () => ({}),
    recordTurn: async () => ({ id: 1 }),
    applyDiffBatch: async () => {
      pending = [];
      return { status: 'APPLIED', appliedCount: 1, diffs: [{ filePath: 'x.js' }] };
    },
    getPendingDiffs: async () => pending,
    getStagedDiffs: async () => [{ id: 42, file_path: 'x.js', status: 'APPLIED' }],
    getLatestVerificationRun: async () => ({ passed: true, exit_code: 0 }),
    atomicTransitionPhase: async (_id, to) => {
      const from = taskPhase;
      taskPhase = to;
      return { from, to };
    }
  });
  const restoreCtx = patchObject(KruschContextClient, {
    assembleContext: async () => ({}),
    formatContextPrompt: () => ''
  });
  const restoreFsm = patchObject(KruschFSM, {
    loadAllowedTransitions: async () => ({})
  });

  try {
    const sm = new KruschStateMachine({ useMock: true, mockAdapter: mock, autoApprove: true });
    const res = await sm.runTask({ taskId: 'task-appgate-7', goal: 'g', projectPath: dir, maxTurns: 3 });
    assert.equal(res.status, HARNESS_PHASES.COMMITTED);
    assert.equal(res.turnsExecuted, 1);
  } finally {
    restoreSM();
    restoreCtx();
    restoreFsm();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #8 [P1] turnHadToolError drives KruschTrajectoryGuard consecutive tool-error escalation ───
test('R01-L2 #8: consecutive tool errors trigger trajectory guard abort on pinned model', async () => {
  const dir = createTempDir('krusch-traj-err-');
  let taskPhase = HARNESS_PHASES.PLAN;
  const mock = new MockModelAdapter();
  for (let i = 0; i < 4; i++) {
    mock.setNextResponse({
      text: `Read attempt ${i}`,
      toolCalls: [{ id: `r${i}`, name: 'read_file', args: { path: 'does-not-exist.js' } }],
      usage: { total_tokens: 10 },
      latencyMs: 1
    });
  }

  const restoreSM = patchObject(KruschStateManager, {
    recoverInFlightApplies: async () => [],
    pruneExpiredLeases: async () => [],
    getTask: async (id) => ({ id, goal: 'g', project_path: dir, phase: taskPhase, metadata: {}, turns: [] }),
    updateTask: async () => ({}),
    recordEvent: async () => ({}),
    recordTurn: async () => ({ id: 1 }),
    getPendingDiffs: async () => [],
    getStagedDiffs: async () => [],
    getLatestVerificationRun: async () => null,
    rejectStagedDiff: async () => ({}),
    atomicTransitionPhase: async (_id, to) => {
      const from = taskPhase;
      taskPhase = to;
      return { from, to };
    }
  });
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
      maxConsecutiveToolErrors: 3
    });
    const res = await sm.runTask({ taskId: 'task-traj-8', goal: 'g', projectPath: dir, maxTurns: 6 });
    assert.equal(res.status, HARNESS_PHASES.ABORTED);
    assert.match(res.reason, /consecutive tool failures/i);
    assert.equal(res.turnsExecuted, 3);
  } finally {
    restoreSM();
    restoreCtx();
    restoreFsm();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #9 [P1] Checkpoint restore validates stagedContent SHA-256 matches sha256Hash ───
test('R01-L2 #9: checkpointResume rejects tampered stagedContent whose SHA-256 mismatches sha256Hash', async () => {
  const dir = createTempDir('krusch-cp-sha-');
  const restore = patchObject(KruschStateManager, {
    recoverInFlightApplies: async () => [],
    pruneExpiredLeases: async () => []
  });
  try {
    const sm = new KruschStateMachine({ useMock: true, mockAdapter: new MockModelAdapter() });
    await assert.rejects(
      () => sm.runTask({
        goal: 'restore tampered',
        projectPath: dir,
        checkpointResume: {
          checkpoint: {
            toPhase: HARNESS_PHASES.IMPLEMENT,
            stagedDiffsSnapshot: [
              {
                filePath: 'new.js',
                stagedContent: 'export const tampered = true;\n',
                sha256Hash: sha256('export const original = true;\n')
              }
            ]
          }
        }
      }),
      /stagedContent SHA-256 mismatch/
    );
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #10 [P1] Concurrent ABORTED -> ABORTED transition is idempotent ───
test('R01-L2 #10: KruschFSM transitionTo(ABORTED) is idempotent when already ABORTED', async () => {
  const restore = patchObject(KruschStateManager, {
    getTask: async (id) => ({ id, phase: HARNESS_PHASES.ABORTED })
  });
  const restoreLoad = patchObject(KruschFSM, {
    loadAllowedTransitions: async () => ({})
  });
  try {
    const fsm = new KruschFSM('task-aborted', HARNESS_PHASES.PLAN);
    const res = await fsm.transitionTo(HARNESS_PHASES.ABORTED, { reason: 'concurrent abort' });
    assert.equal(res.from, HARNESS_PHASES.ABORTED);
    assert.equal(res.to, HARNESS_PHASES.ABORTED);
    assert.equal(res.idempotent, true);
  } finally {
    restore();
    restoreLoad();
  }
});

// ─── #11 [P1] validateCapability rejects unquoted shell operators & double-quoted substitutions ───
test('R01-L2 #11: KruschSandbox.validateCapability rejects shell control/redirect/substitution operators', () => {
  const bad = [
    'npm test | cat',
    'npm test || true',
    'npm test && id',
    'npm test; id',
    'npm test &',
    'pytest > /tmp/out',
    'cargo test < /dev/null',
    'node -e "$(id)"',
    'node -e "`id`"',
    'node -e "ok"\nid'
  ];
  for (const cmd of bad) {
    const res = KruschSandbox.validateCapability(cmd);
    assert.equal(res.allowed, false, `Expected rejected: ${cmd}`);
  }
  assert.equal(KruschSandbox.validateCapability('node -e "const a = 1; console.log(a);"').allowed, true);
});

// ─── #12 [P1] _runBubblewrap mounts --tmpfs /tmp before --bind targetDir and sets TMPDIR=/tmp ───
test('R01-L2 #12: sandbox.js mounts --tmpfs /tmp before --bind targetDir and includes TMPDIR=/tmp', () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'src/verify/sandbox.js'), 'utf-8');
  const tmpfsIdx = src.indexOf("'--tmpfs', '/tmp'");
  const bindIdx = src.indexOf("'--bind', targetDir, targetDir");
  assert.ok(tmpfsIdx !== -1 && bindIdx !== -1 && tmpfsIdx < bindIdx, 'Expected --tmpfs /tmp before --bind targetDir');
  assert.match(src, /TMPDIR:\s*'\/tmp'/);
});

// ─── #13 [P1] node_permission replayToken matches returned minimalEnv ───
test('R01-L2 #13: node_permission replayToken is reproducible from returned envSnapshot', async () => {
  const dir = createTempDir('krusch-replay-');
  const script = path.join(dir, 'ok.js');
  fs.writeFileSync(script, 'console.log("ok");', 'utf-8');
  try {
    const res = await KruschSandbox.run({
      command: `node ${script}`,
      cwd: dir,
      options: { allowedCommand: `node ${script}`, nodePermission: true }
    });
    assert.equal(res.passed, true);
    const recomputed = KruschSandbox.computeReplayToken(`node ${script}`, res.fileManifest, res.envSnapshot);
    assert.equal(res.replayToken, recomputed);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #14 [P1] runInStagedTree enforces capability, materializes staged tree when sandbox:false, normalizes stagedContent ───
test('R01-L2 #14: runInStagedTree validates capability when empty/sandbox:false, materializes tree, and normalizes stagedContent', async () => {
  const dir = createTempDir('krusch-contract-14-');
  fs.writeFileSync(path.join(dir, 'val.js'), 'module.exports = 1;\n', 'utf-8');
  try {
    // Unauthorized command rejected even with empty stagedDiffs
    const rej = await KruschVerificationContract.runInStagedTree(dir, [], {
      command: 'cat /etc/passwd',
      sandbox: false
    });
    assert.equal(rej.passed, false);
    assert.equal(rej.exitCode, 126);

    // sandbox:false with stagedDiffs still materializes staged tree and accepts stagedContent
    const cmd = `node -e "const v = require('./val.js'); if (v !== 9) process.exit(1);"`;
    const ok = await KruschVerificationContract.runInStagedTree(
      dir,
      [{ filePath: 'val.js', stagedContent: 'module.exports = 9;\n' }],
      { command: cmd, sandbox: false }
    );
    assert.equal(ok.passed, true);
    assert.equal(fs.readFileSync(path.join(dir, 'val.js'), 'utf-8'), 'module.exports = 1;\n');

    // Escaping path rejected
    const esc = await KruschVerificationContract.runInStagedTree(
      dir,
      [{ filePath: '../escape.js', stagedContent: 'x' }],
      { command: 'npm test', sandbox: true }
    );
    assert.equal(esc.passed, false);
    assert.equal(esc.exitCode, 126);

    // assertion-feedback normalizes stagedContent
    const win = extractBoundedLineWindow('val.js', 1, {
      projectPath: dir,
      stagedDiffs: [{ filePath: 'val.js', stagedContent: 'module.exports = 9;\n' }]
    });
    assert.ok(win && win.excerpt.includes('module.exports = 9;'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #15 [P1] detectTestCommand checks Cargo.toml / go.mod before tests/ directory ───
test('R01-L2 #15: detectTestCommand prioritizes Cargo.toml and go.mod over generic tests/ directory', () => {
  const rustDir = createTempDir('krusch-rust-');
  const goDir = createTempDir('krusch-go-');
  try {
    fs.writeFileSync(path.join(rustDir, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf-8');
    fs.mkdirSync(path.join(rustDir, 'tests'));
    assert.equal(KruschTestRunner.detectTestCommand(rustDir), 'cargo test');

    fs.writeFileSync(path.join(goDir, 'go.mod'), 'module example.com/demo\n', 'utf-8');
    fs.mkdirSync(path.join(goDir, 'tests'));
    assert.equal(KruschTestRunner.detectTestCommand(goDir), 'go test ./...');
  } finally {
    fs.rmSync(rustDir, { recursive: true, force: true });
    fs.rmSync(goDir, { recursive: true, force: true });
  }
});

// ─── #16 [P1] read_file clamps endLine to startLine + maxLines - 1 (cap 500) and guards NaN ───
test('R01-L2 #16: read_file clamps endLine to effective maxLines and guards NaN parseInt values', async () => {
  const dir = createTempDir('krusch-read-clamp-');
  const lines = Array.from({ length: 650 }, (_, i) => `line-${i + 1}`).join('\n');
  fs.writeFileSync(path.join(dir, 'big.txt'), lines, 'utf-8');
  const restore = patchObject(KruschStateManager, {
    getPendingDiffs: async () => []
  });
  try {
    const tools = new KruschTools('t-read', dir);
    const r1 = await tools.executeTool('read_file', { path: 'big.txt', startLine: 10, endLine: 600 });
    assert.equal(r1.startLine, 10);
    assert.equal(r1.endLine, 209); // default maxLines 200

    const r2 = await tools.executeTool('read_file', { path: 'big.txt', startLine: 10, endLine: 650, maxLines: 900 });
    assert.equal(r2.startLine, 10);
    assert.equal(r2.endLine, 509); // capped at 500 lines

    const r3 = await tools.executeTool('read_file', { path: 'big.txt', startLine: 'bad', maxLines: 'bad', endLine: 'bad' });
    assert.equal(r3.startLine, 1);
    assert.equal(r3.endLine, 200);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #17 [P1] edit_file and stage_diff catch canonicalizePaths traversal errors ───
test('R01-L2 #17: edit_file and stage_diff return { error } instead of throwing on path traversal', async () => {
  const dir = createTempDir('krusch-trav-');
  try {
    const tools = new KruschTools('t-trav', dir);
    const eRes = await tools.executeTool(
      'edit_file',
      { path: '../../etc/passwd', oldString: 'a', newString: 'b' },
      { phase: HARNESS_PHASES.IMPLEMENT }
    );
    assert.ok(typeof eRes.error === 'string' && eRes.error.length > 0);

    const sRes = await tools.executeTool(
      'stage_diff',
      { path: '../../etc/passwd', content: 'nope' },
      { phase: HARNESS_PHASES.IMPLEMENT }
    );
    assert.ok(typeof sRes.error === 'string' && sRes.error.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── #18 [P1] Emergency compaction rechecks budget & progressively trims tool results safely ───
test('R01-L2 #18: prepareTurnMessages trims oversized recent tool outputs while preserving pairing and UTF-16 surrogates', () => {
  const mgr = new ModelDrivenContextManager({ tokenBudget: 800, hardFallbackRatio: 0.9 });
  const emojiPayload = '😀'.repeat(2500);
  const messages = [
    { role: 'user', content: 'Goal' },
    {
      role: 'assistant',
      content: 'Reading',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }]
    },
    { role: 'tool', tool_call_id: 'c1', content: emojiPayload }
  ];
  const res = mgr.prepareTurnMessages(messages, (m) => m, 200);
  assert.equal(res.emergencyFallbackTriggered, true);
  assert.ok(res.estimatedTokensAfter < res.estimatedTokensBefore);
  assert.ok(estimateMessagesTokens(res.messages) + Math.ceil(200 / 4) <= Math.floor(800 * 0.9));
  assert.equal(res.messages[1].role, 'assistant');
  assert.equal(res.messages[2].role, 'tool');
  assert.equal(res.messages[2].tool_call_id, 'c1');
  assert.equal(res.messages[2].content, res.messages[2].content.toWellFormed());
});

// ─── #19 [P1] ApiToBrowserFallbackAgent races body read with timeout and fails closed on 4xx body errors ───
test('R01-L2 #19: ApiToBrowserFallbackAgent times out hanging body reads and does not fallback on 400 body error', async () => {
  let browserCalls = 0;
  const driver = async () => {
    browserCalls++;
    return { html: '<div id="out">browser-ok</div>' };
  };

  // Case A: 200 OK whose body read hangs past timeout -> triggers fallback
  const timeoutAgent = new ApiToBrowserFallbackAgent({
    apiTimeoutMs: 40,
    browserDriver: driver,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: () => new Promise(() => {}) // never resolves
    })
  });
  const timeoutRes = await timeoutAgent.execute({
    actionName: 'hanging-body',
    apiRequest: { url: 'https://example.com/api' },
    guiWorkflow: { url: 'https://example.com/ui', extractSelector: '#out' }
  });
  assert.equal(timeoutRes.ok, true);
  assert.equal(timeoutRes.data.fallbackTriggered, true);
  assert.equal(timeoutRes.data.fallbackReason, 'API_TIMEOUT');
  assert.equal(browserCalls, 1);

  // Case B: 400 Bad Request whose body read throws -> fails closed WITHOUT browser fallback
  const badReqAgent = new ApiToBrowserFallbackAgent({
    apiTimeoutMs: 200,
    browserDriver: driver,
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      headers: { get: () => 'text/plain' },
      text: async () => {
        throw new Error('corrupted body stream');
      }
    })
  });
  const badRes = await badReqAgent.execute({
    actionName: 'bad-req-body-err',
    apiRequest: { url: 'https://example.com/api' },
    guiWorkflow: { url: 'https://example.com/ui' }
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.data.fallbackTriggered, false);
  assert.equal(badRes.data.apiStatus, 400);
  assert.equal(browserCalls, 1);
});

// ─── #20 [P1] OllamaAdapter strips ollama/ prefix, forwards tool_calls/tool_call_id, returns finishReason ───
test('R01-L2 #20: OllamaAdapter strips ollama/ prefix, forwards tool metadata, and maps done_reason', async () => {
  let capturedBody = null;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      json: async () => ({
        done: true,
        done_reason: 'tool_calls',
        prompt_eval_count: 10,
        eval_count: 5,
        message: {
          content: '',
          tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.js' } } }]
        }
      })
    };
  };
  try {
    const adapter = new OllamaAdapter({ host: 'http://127.0.0.1:11434' });
    const res = await adapter.execute({
      modelId: 'ollama/qwen4-35b-a3b:arete-wave82',
      messages: [
        { role: 'user', content: 'read a.js' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }]
        },
        { role: 'tool', tool_call_id: 'c1', tool_name: 'read_file', content: '{"ok":true}' }
      ]
    });
    assert.equal(capturedBody.model, 'qwen4-35b-a3b:arete-wave82');
    assert.deepEqual(capturedBody.messages[1].tool_calls[0].function.arguments, { path: 'a.js' });
    assert.equal(capturedBody.messages[2].tool_call_id, 'c1');
    assert.equal(capturedBody.messages[2].tool_name, 'read_file');
    assert.equal(res.finishReason, 'tool_calls');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ─── #21 [P1] GeminiAdapter converts assistant.tool_calls and groups consecutive tool messages ───
test('R01-L2 #21: GeminiAdapter.buildPayload emits functionCall and grouped functionResponse parts', () => {
  const payload = GeminiAdapter.buildPayload({
    modelId: 'gemini-4-argon',
    messages: [
      { role: 'user', content: 'Inspect files' },
      {
        role: 'assistant',
        content: 'Calling two tools',
        tool_calls: [
          { id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } },
          { id: 't2', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }
        ]
      },
      { role: 'tool', tool_call_id: 't1', content: '{"content":"const a=1;"}' },
      { role: 'tool', tool_call_id: 't2', content: '{"entries":["a.js"]}' }
    ]
  });
  assert.equal(payload.contents.length, 3);
  assert.equal(payload.contents[1].role, 'model');
  assert.deepEqual(payload.contents[1].parts[1].functionCall, { name: 'read_file', args: { path: 'a.js' } });
  assert.deepEqual(payload.contents[1].parts[2].functionCall, { name: 'list_dir', args: { path: '.' } });
  assert.equal(payload.contents[2].role, 'user');
  assert.equal(payload.contents[2].parts.length, 2);
  assert.deepEqual(payload.contents[2].parts[0].functionResponse, {
    name: 'read_file',
    response: { content: 'const a=1;' }
  });
  assert.deepEqual(payload.contents[2].parts[1].functionResponse, {
    name: 'list_dir',
    response: { entries: ['a.js'] }
  });
});

// ─── #22 [P1] KruschToolNormalizer rejects HTTP-200 error envelopes and missing choices/candidates ───
test('R01-L2 #22: KruschToolNormalizer rejects HTTP-200 provider error envelopes and blocked prompts', () => {
  assert.throws(() => KruschToolNormalizer.parseOpenAIResponse({ error: { message: 'rate limited' } }), /rate limited/);
  assert.throws(() => KruschToolNormalizer.parseOpenAIResponse({ choices: [] }), /choices/);
  assert.throws(() => KruschToolNormalizer.parseGeminiResponse({ error: { message: 'bad key' } }), /bad key/);
  assert.throws(() => KruschToolNormalizer.parseGeminiResponse({ promptFeedback: { blockReason: 'SAFETY' } }), /SAFETY/);
  assert.throws(() => KruschToolNormalizer.parseGeminiResponse({ candidates: [] }), /candidates/);
  assert.throws(() => KruschToolNormalizer.parseOllamaResponse({ error: 'model not found' }), /model not found/);
});

// ─── #23 [P1] MockModelAdapter simulateTrajectory aligns with FSM phases & active tools ───
test('R01-L2 #23: MockModelAdapter simulateTrajectory uses finish_plan and request_verification matching active tools', async () => {
  const mock = new MockModelAdapter({ simulateTrajectory: true });
  const tools = new KruschTools('t-mock', process.cwd());

  const planRes = await mock.execute({ modelId: 'mock', messages: [], tools: tools.getDefinitions(HARNESS_PHASES.PLAN) });
  assert.deepEqual(planRes.toolCalls.map((tc) => tc.name), ['read_file', 'finish_plan']);

  const implRes = await mock.execute({ modelId: 'mock', messages: [], tools: tools.getDefinitions(HARNESS_PHASES.IMPLEMENT) });
  assert.deepEqual(implRes.toolCalls.map((tc) => tc.name), ['stage_diff', 'request_verification']);

  const verifyRes = await mock.execute({ modelId: 'mock', messages: [], tools: tools.getDefinitions(HARNESS_PHASES.VERIFY) });
  assert.deepEqual(verifyRes.toolCalls.map((tc) => tc.name), ['run_command']);

  const gateRes = await mock.execute({ modelId: 'mock', messages: [], tools: tools.getDefinitions(HARNESS_PHASES.APPROVAL_GATE) });
  assert.deepEqual(gateRes.toolCalls, []);
});
