import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  startBridgeServer,
  routePipeline,
  runHeadlessCi,
  runVerifyModels,
} from '../../src/control/control-plane.js';
import { renderFactoryControlRoomHtml } from '../../src/control/factory-ui.js';
import { createMcpServer } from '../../src/server/mcp-server.js';
import {
  AsyncHitlSlackGate,
  computeSlackSignature,
} from '../../src/approvals/hitl-slack-gate.js';
import { createKruschPolicyFloor } from '../../src/approvals/policy-floor.js';
import { CostKillSwitchMiddleware } from '../../src/router/cost-killswitch.js';
import { KruschCascadeRouter } from '../../src/router/cascade.js';
import { KruschStateManager } from '../../src/brain/state-manager.js';
import { KruschVerificationContract } from '../../src/verify/contract.js';
import { KruschStateMachine } from '../../src/workflow/state-machine.js';
import { ModelRegistry } from '../../src/models/registry.js';
import { OpenRouterAdapter } from '../../src/models/providers/openrouter.js';
import { OllamaAdapter } from '../../src/models/providers/ollama.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const BIN_PATH = path.join(REPO_ROOT, 'bin/krusch.js');

function signSlackHeaders(secret, nowMs, rawBody) {
  const tsSec = Math.floor(nowMs / 1000);
  return {
    'x-slack-request-timestamp': String(tsSec),
    'x-slack-signature': computeSlackSignature(secret, tsSec, rawBody),
  };
}

test('R02-L3 #1 [P0]: lease unlock scopes strictly to canonical cwd unless --task or --project is passed', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-lease-'));
  const projA = path.join(tmpDir, 'projA');
  const projB = path.join(tmpDir, 'projB');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  const realProjA = fs.realpathSync(projA).split(path.sep).join('/');
  const realProjB = fs.realpathSync(projB).split(path.sep).join('/');

  const stateManagerUrl = pathToFileURL(path.join(REPO_ROOT, 'src/brain/state-manager.js')).href;
  const recordFile = path.join(tmpDir, 'released.json');
  const preloadFile = path.join(tmpDir, 'preload.mjs');
  fs.writeFileSync(
    preloadFile,
    `import fs from 'node:fs';
import { KruschStateManager } from ${JSON.stringify(stateManagerUrl)};
const leases = [
  { task_id: 'task-b', project_path: ${JSON.stringify(realProjB)}, file_path: 'src/app.js', status: 'PENDING' },
];
KruschStateManager.listActiveLeases = async (filterProj = null) => {
  return filterProj ? leases.filter((l) => l.project_path === filterProj) : leases;
};
KruschStateManager.releaseLease = async (taskId, filePath, projectPath) => {
  fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ taskId, filePath, projectPath }));
  return { id: 1, task_id: taskId, file_path: filePath };
};
`,
    'utf8',
  );
  const preloadUrl = pathToFileURL(preloadFile).href;

  try {
    // 1. Default invocation from projA must NOT unlock projB's lease
    const defaultRun = spawnSync(
      process.execPath,
      ['--import', preloadUrl, BIN_PATH, 'lease', 'unlock', 'src/app.js'],
      { cwd: projA, encoding: 'utf8' },
    );
    assert.equal(defaultRun.status, 0, defaultRun.stderr);
    assert.equal(fs.existsSync(recordFile), false, 'Must not release cross-project lease without --task or --project');
    assert.match(defaultRun.stdout, /use --task <taskId> or --project <path>/);

    // 2. Explicit --project unlocks projB's lease
    const projRun = spawnSync(
      process.execPath,
      ['--import', preloadUrl, BIN_PATH, 'lease', 'unlock', 'src/app.js', '--project', projB],
      { cwd: projA, encoding: 'utf8' },
    );
    assert.equal(projRun.status, 0, projRun.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(recordFile, 'utf8')), {
      taskId: 'task-b',
      filePath: 'src/app.js',
      projectPath: realProjB,
    });

    // 3. Explicit --task unlocks cross-project lease
    fs.unlinkSync(recordFile);
    const taskRun = spawnSync(
      process.execPath,
      ['--import', preloadUrl, BIN_PATH, 'lease', 'unlock', 'src/app.js', '--task', 'task-b'],
      { cwd: projA, encoding: 'utf8' },
    );
    assert.equal(taskRun.status, 0, taskRun.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(recordFile, 'utf8')), {
      taskId: 'task-b',
      filePath: 'src/app.js',
      projectPath: realProjB,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R02-L3 #2 [P1]: HITL exclusive resume claim rejects concurrent cross-instance deliveries, recovers stale claims, and fences finalization by claimId', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-hitl-'));
  const stateFile = path.join(tmpDir, 'gates.json');
  const secret = 'r02-hitl-secret';
  const nowMs = 1_760_000_000_000;

  try {
    const gateA = new AsyncHitlSlackGate({
      stateFilePath: stateFile,
      signingSecret: secret,
      resumeLeaseTtlMs: 1_000,
    });
    const gateB = new AsyncHitlSlackGate({
      stateFilePath: stateFile,
      signingSecret: secret,
      resumeLeaseTtlMs: 1_000,
    });

    const draft = gateA.draftAction({
      taskId: 't-claim',
      actionType: 'DEPLOY',
      summary: 'Deploy v2',
      nowMs,
    });
    const gateId = draft.data.gate.gateId;
    const rawBody = JSON.stringify({ gateId, decision: 'APPROVED', reviewer: 'ops' });
    const headers = signSlackHeaders(secret, nowMs, rawBody);

    let releaseFirst = null;
    const firstEntered = new Promise((r) => {
      releaseFirst = r;
    });
    let continueFirst = null;
    const firstWait = new Promise((r) => {
      continueFirst = r;
    });

    // Instance A starts resuming and persists IN_PROGRESS claim
    const firstPromise = gateA.handleSlackWebhook({
      rawBody,
      headers,
      nowMs,
      onResume: async () => {
        releaseFirst();
        await firstWait;
        return { attempt: 1 };
      },
    });
    await firstEntered;

    const midState = JSON.parse(fs.readFileSync(stateFile, 'utf8')).gates[0];
    assert.equal(midState.resumeStatus, 'IN_PROGRESS');
    assert.ok(midState.resumeClaimId);
    assert.equal(midState.resumeOwnerPid, process.pid);
    assert.equal(midState.resumeStartedAtMs, nowMs);

    // Instance B arriving concurrently before lease TTL must be rejected with RESUME_IN_PROGRESS
    const concurrentRes = await gateB.handleSlackWebhook({
      rawBody,
      headers,
      nowMs: nowMs + 100,
      onResume: async () => ({ attempt: 2 }),
    });
    assert.equal(concurrentRes.ok, false);
    assert.equal(concurrentRes.data.status, 'RESUME_IN_PROGRESS');

    // Instance B arriving after lease TTL expires supersedes the stale claim
    const staleHeaders = signSlackHeaders(secret, nowMs + 1_500, rawBody);
    const recoveryRes = await gateB.handleSlackWebhook({
      rawBody,
      headers: staleHeaders,
      nowMs: nowMs + 1_500,
      onResume: async () => ({ attempt: 'recovered' }),
    });
    assert.equal(recoveryRes.ok, true);
    assert.equal(recoveryRes.data.resumed, true);
    assert.equal(recoveryRes.data.gate.resumeStatus, 'COMPLETED');
    assert.deepEqual(recoveryRes.data.resumedResult, { attempt: 'recovered' });

    // Stale first worker finishing late must NOT overwrite the recovered COMPLETED record
    continueFirst();
    const lateRes = await firstPromise;
    assert.equal(lateRes.ok, false);
    assert.equal(lateRes.data.status, 'RESUME_SUPERSEDED');
    const finalRecord = gateA.getGateStatus(gateId, { nowMs: nowMs + 2_000 }).data.gate;
    assert.equal(finalRecord.resumeStatus, 'COMPLETED');
    assert.deepEqual(finalRecord.resumedResult, { attempt: 'recovered' });

    // Dead PID claim must also be immediately recoverable even before TTL expires
    const draft2 = gateA.draftAction({ taskId: 't-dead', actionType: 'DEPLOY', summary: 'v3', nowMs });
    const g2Id = draft2.data.gate.gateId;
    const disk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const rec2 = disk.gates.find((g) => g.gateId === g2Id);
    rec2.status = 'APPROVED';
    rec2.resumeStatus = 'IN_PROGRESS';
    rec2.resumeClaimId = 'dead-claim';
    rec2.resumeOwnerPid = 99999999; // guaranteed non-existent PID
    rec2.resumeStartedAtMs = nowMs;
    fs.writeFileSync(stateFile, JSON.stringify(disk, null, 2));

    const body2 = JSON.stringify({ gateId: g2Id, decision: 'APPROVED', reviewer: 'ops' });
    const deadRecover = await gateB.handleSlackWebhook({
      rawBody: body2,
      headers: signSlackHeaders(secret, nowMs + 10, body2),
      nowMs: nowMs + 10,
      onResume: async () => ({ recoveredFromDeadPid: true }),
    });
    assert.equal(deadRecover.ok, true);
    assert.equal(deadRecover.data.gate.resumeStatus, 'COMPLETED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R02-L3 #3 [P1]: policy-floor blocks sudo -D/-r/-R/-T and env -u/-C/-a/-S flag bypasses', () => {
  const floor = createKruschPolicyFloor();
  const dangerousCommands = [
    'sudo -D /tmp rm -rf /',
    'sudo -r sysadm_r rm -rf /',
    'sudo -R /chroot rm -rf /',
    'sudo -T 30s rm -rf /',
    'sudo --chdir /tmp rm -rf /',
    'sudo --role sysadm_r rm -rf /',
    'sudo --chroot /chroot rm -rf /',
    'sudo --command-timeout 30s rm -rf /',
    'env -u FOO rm -rf /',
    'env --unset FOO rm -rf /',
    'env -C /tmp rm -rf /',
    'env --chdir /tmp rm -rf /',
    'env -a fake rm -rf /',
    'env --argv0 fake rm -rf /',
    'env -- rm -rf /',
    'env -u rm rm -rf /',
    'sudo -D /tmp env -u FOO -C /var rm -rf ~',
  ];
  for (const cmd of dangerousCommands) {
    const res = floor.evaluate('run_command', { command: cmd });
    assert.equal(res.forbidden, true, `Expected FORBIDDEN for: ${cmd}`);
  }
});

test('R02-L3 #4, #13, #14 [P1]: runHeadlessCi preserves applied tasks on post-apply errors, handles NOOP cleanly, forwards verification metadata, and keeps null originalContent in diff', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-ci-'));
  const origLoadContract = KruschVerificationContract.loadContract;
  const origRunInStaged = KruschVerificationContract.runInStagedTree;
  const origCreateTask = KruschStateManager.createTask;
  const origStageDiff = KruschStateManager.stageDiff;
  const origUpdateTask = KruschStateManager.updateTask;
  const origRecordVerif = KruschStateManager.recordVerificationRun;
  const origApplyBatch = KruschStateManager.applyDiffBatch;
  const origAbortTask = KruschStateManager.abortTask;
  // Silence UTF-8 banner console.log output to avoid Node 20 node:test #proccessRawBuffer stdout-multiplexing crash
  const origLog = console.log;
  const logs = [];
  console.log = (...args) => logs.push(args.join(' '));

  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    const patchFile = path.join(tmpDir, 'patch.json');
    fs.writeFileSync(patchFile, JSON.stringify([{ filePath: 'src/new.js', content: 'export const x = 1;\n' }]));

    let capturedDiffPatch = null;
    let capturedVerifMeta = null;
    let abortCalls = 0;

    KruschVerificationContract.loadContract = () => ({ allowedWriteRoots: ['src'], command: 'node -v' });
    KruschStateManager.createTask = async (t) => t;
    KruschStateManager.stageDiff = async (_tid, d) => {
      capturedDiffPatch = d.diffPatch;
      return { id: 10, file_path: d.filePath };
    };
    KruschVerificationContract.runInStagedTree = async () => ({
      command: 'node -v',
      passed: true,
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      durationMs: 5,
      sandboxType: 'bubblewrap',
      sandboxConfig: { network: false },
      envSnapshot: { NODE_ENV: 'test' },
      fileManifest: [{ filePath: 'src/new.js', sha256: 'abc' }],
      replayToken: 'replay-xyz',
    });
    KruschStateManager.recordVerificationRun = async (_tid, meta) => {
      capturedVerifMeta = meta;
      return meta;
    };
    KruschStateManager.applyDiffBatch = async () => ({ status: 'APPLIED', appliedCount: 1, journalId: 77 });
    KruschStateManager.updateTask = async (_tid, params) => {
      if (params.phase === 'COMMITTED') {
        throw new Error('post-apply DB blip');
      }
      return {};
    };
    KruschStateManager.abortTask = async () => {
      abortCalls += 1;
      return {};
    };

    await assert.rejects(() => runHeadlessCi(tmpDir, { patch: patchFile }), /post-apply DB blip/);
    assert.equal(abortCalls, 0, 'Must NOT abort task after applyDiffBatch has already been attempted');
    assert.match(capturedDiffPatch, /^diff --git a\/src\/new\.js b\/src\/new\.js\nnew file mode 100644\n--- \/dev\/null\n/);
    assert.equal(capturedVerifMeta.sandboxType, 'bubblewrap');
    assert.deepEqual(capturedVerifMeta.sandboxConfig, { network: false });
    assert.deepEqual(capturedVerifMeta.envSnapshot, { NODE_ENV: 'test' });
    assert.deepEqual(capturedVerifMeta.fileManifest, [{ filePath: 'src/new.js', sha256: 'abc' }]);
    assert.equal(capturedVerifMeta.replayToken, 'replay-xyz');

    // NOOP result handling
    KruschStateManager.updateTask = async () => ({});
    KruschStateManager.applyDiffBatch = async () => ({ status: 'NOOP', appliedCount: 0 });
    logs.length = 0;
    const noopRes = await runHeadlessCi(tmpDir, {});
    assert.equal(noopRes.journalId, null);
    assert.equal(noopRes.appliedCount, 0);
    assert.equal(logs.some((l) => l.includes('#undefined')), false, 'Must not log Journal #undefined');
  } finally {
    console.log = origLog;
    KruschVerificationContract.loadContract = origLoadContract;
    KruschVerificationContract.runInStagedTree = origRunInStaged;
    KruschStateManager.createTask = origCreateTask;
    KruschStateManager.stageDiff = origStageDiff;
    KruschStateManager.updateTask = origUpdateTask;
    KruschStateManager.recordVerificationRun = origRecordVerif;
    KruschStateManager.applyDiffBatch = origApplyBatch;
    KruschStateManager.abortTask = origAbortTask;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R02-L3 #5 [P1]: POST /api/harness/apply checks PENDING, APPLYING, and REJECTED before COMMITTED and returns 200 on partial apply', async () => {
  const origGetTask = KruschStateManager.getTask;
  const origApplyBatch = KruschStateManager.applyDiffBatch;
  const origGetStaged = KruschStateManager.getStagedDiffs;
  const origUpdateTask = KruschStateManager.updateTask;
  let updatedPhase = null;
  let stagedRows = [];

  KruschStateManager.getTask = async (id) => ({ id, project_path: REPO_ROOT, phase: 'APPROVAL_GATE' });
  KruschStateManager.applyDiffBatch = async () => ({ status: 'APPLIED', appliedCount: 1, journalId: 9 });
  KruschStateManager.getStagedDiffs = async () => stagedRows;
  KruschStateManager.updateTask = async (_id, params) => {
    updatedPhase = params.phase;
    return {};
  };

  const savedBridgeToken = process.env.KRUSCH_BRIDGE_TOKEN;
  delete process.env.KRUSCH_BRIDGE_TOKEN;
  const server = startBridgeServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();

  try {
    for (const status of ['PENDING', 'APPLYING', 'REJECTED']) {
      updatedPhase = null;
      stagedRows = [
        { id: 1, status: 'APPLIED', file_path: 'src/a.js' },
        { id: 2, status, file_path: 'src/b.js' },
      ];
      const res = await fetch(`http://127.0.0.1:${port}/api/harness/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: 't-partial', diffId: 1 }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.committed, false, `Must not commit when ${status} diff remains`);
      assert.equal(body.remainingBlockers.length, 1);
      assert.equal(body.remainingBlockers[0].status, status);
      assert.equal(updatedPhase, null);
    }

    // All APPLIED -> transitions to COMMITTED
    stagedRows = [{ id: 1, status: 'APPLIED', file_path: 'src/a.js' }];
    const okRes = await fetch(`http://127.0.0.1:${port}/api/harness/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: 't-partial' }),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.committed, true);
    assert.equal(updatedPhase, 'COMMITTED');
  } finally {
    await new Promise((r) => server.close(r));
    if (savedBridgeToken === undefined) {
      delete process.env.KRUSCH_BRIDGE_TOKEN;
    } else {
      process.env.KRUSCH_BRIDGE_TOKEN = savedBridgeToken;
    }
    KruschStateManager.getTask = origGetTask;
    KruschStateManager.applyDiffBatch = origApplyBatch;
    KruschStateManager.getStagedDiffs = origGetStaged;
    KruschStateManager.updateTask = origUpdateTask;
  }
});

test('R02-L3 #6 [P1]: recordTurnSpend never blindly evicts unrelated or ambiguous concurrent reservations', () => {
  const guard = new CostKillSwitchMiddleware({ hardLimitUsd: 10.0, maxLoopDepth: 10 });

  const r1 = guard.evaluatePreTurn({
    taskId: 'ambig',
    modelId: 'openai/gpt-5',
    promptTokens: 10_000,
    projectedCompletionTokens: 1_000,
  });
  const r2 = guard.evaluatePreTurn({
    taskId: 'ambig',
    modelId: 'openai/gpt-5',
    promptTokens: 10_000,
    projectedCompletionTokens: 1_000,
  });
  const initialReserved = r2.data.reservedUsd;
  assert.ok(initialReserved > 0);

  // Mismatched modelId without reservationId MUST NOT evict r1
  const mismatch = guard.recordTurnSpend({
    taskId: 'ambig',
    modelId: 'google/gemini-2.5-flash',
    promptTokens: 100,
    completionTokens: 50,
  });
  assert.equal(mismatch.data.reservedUsd, initialReserved);

  // Ambiguous matching modelId with 2 pending reservations MUST NOT evict either
  const dup = guard.recordTurnSpend({
    taskId: 'ambig',
    modelId: 'openai/gpt-5',
    promptTokens: 100,
    completionTokens: 50,
  });
  assert.equal(dup.data.reservedUsd, initialReserved);

  // Explicit reservationId reconciles exactly that reservation
  const exact = guard.recordTurnSpend({
    taskId: 'ambig',
    modelId: 'openai/gpt-5',
    promptTokens: 100,
    completionTokens: 50,
    reservationId: r1.data.reservationId,
  });
  assert.ok(exact.data.reservedUsd < initialReserved);
  assert.ok(exact.data.reservedUsd > 0);

  // Now only 1 reservation remains -> auto-match by matching modelId succeeds
  const single = guard.recordTurnSpend({
    taskId: 'ambig',
    modelId: 'openai/gpt-5',
    promptTokens: 100,
    completionTokens: 50,
  });
  assert.equal(single.data.reservedUsd, 0);
});

test('R02-L3 #7 & #9 [P1]: POST /api/harness/run strictly parses tokens, routes initial model, avoids double-reservation, and releases on throw', async () => {
  const preTurnCalls = [];
  const releasedIds = [];
  let passedCostGuardToSm = null;
  let origRunTask = KruschStateMachine.prototype.runTask;
  const origCreateTask = KruschStateManager.createTask;
  const origGetTask = KruschStateManager.getTask;

  const costGuard = new CostKillSwitchMiddleware({ hardLimitUsd: 5.0, maxLoopDepth: 10 });
  const spyCostGuard = {
    evaluatePreTurn: (params) => {
      preTurnCalls.push(params);
      return costGuard.evaluatePreTurn(params);
    },
    releaseReservation: (taskId, resId) => {
      releasedIds.push({ taskId, resId });
      return costGuard.releaseReservation(taskId, resId);
    },
    recordTurnSpend: (params) => costGuard.recordTurnSpend(params),
  };

  let failCreate = true;
  KruschStateManager.createTask = async () => {
    if (failCreate) throw new Error('DB down');
    return {};
  };
  KruschStateManager.getTask = async (id) => ({
    id,
    stagedDiffs: [{ id: 1, file_path: 'src/brand-new.js', status: 'PENDING', original_content: null, staged_content: 'export const z = 1;\n', diff_patch: null }],
  });
  KruschStateMachine.prototype.runTask = async function (args) {
    passedCostGuardToSm = args.costGuard || this.costGuard;
    // Simulate turn 1 calling evaluatePreTurn -> must release preflight reservation first
    const turn1 = passedCostGuardToSm.evaluatePreTurn({
      taskId: args.taskId,
      modelId: 'openai/gpt-5',
      promptTokens: 1000,
      projectedCompletionTokens: 500,
      turnMode: 'write',
    });
    assert.equal(turn1.ok, true);
    assert.equal(
      costGuard.getLedger(args.taskId).data.reservedUsd,
      turn1.data.projectedTurnUsd,
      'Preflight reservation must not double-reserve with turn 1',
    );
    return { status: 'COMMITTED' };
  };

  const savedBridgeToken = process.env.KRUSCH_BRIDGE_TOKEN;
  delete process.env.KRUSCH_BRIDGE_TOKEN;
  const server = startBridgeServer({ port: 0, host: '127.0.0.1', costGuard: spyCostGuard });
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();

  try {
    const goal = 'SELECT * FROM users WHERE id = 1;';
    const expectedRoute = new KruschCascadeRouter().route(goal, { pinnedModel: null, priorFailureCount: 0 });

    // Invalid token inputs fall back to 1000 / 2048, and createTask failure releases reservation
    const failRes = await fetch(`http://127.0.0.1:${port}/api/harness/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal,
        estimatedPromptTokens: null,
        projectedCompletionTokens: false,
      }),
    });
    assert.equal(failRes.status, 500);
    assert.equal(preTurnCalls[0].modelId, expectedRoute.modelId);
    assert.equal(preTurnCalls[0].promptTokens, 1000);
    assert.equal(preTurnCalls[0].projectedCompletionTokens, 2048);
    assert.equal(releasedIds.length, 1, 'Failed createTask must release preflight reservation');

    // Empty string / negative / NaN also fall back; successful launch passes costGuard without double-reserve
    failCreate = false;
    const okRes = await fetch(`http://127.0.0.1:${port}/api/harness/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal,
        estimatedPromptTokens: '',
        projectedCompletionTokens: -50,
      }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(preTurnCalls[1].promptTokens, 1000);
    assert.equal(preTurnCalls[1].projectedCompletionTokens, 2048);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(passedCostGuardToSm, 'costGuard must be passed into KruschStateMachine');

    // /api/harness/diff preserves null original_content for new-file unified diff header
    const diffRes = await fetch(`http://127.0.0.1:${port}/api/harness/diff?taskId=t1`);
    assert.equal(diffRes.status, 200);
    const diffData = await diffRes.json();
    assert.match(diffData.diffs[0].patch, /new file mode 100644\n--- \/dev\/null\n/);
  } finally {
    await new Promise((r) => server.close(r));
    if (savedBridgeToken === undefined) {
      delete process.env.KRUSCH_BRIDGE_TOKEN;
    } else {
      process.env.KRUSCH_BRIDGE_TOKEN = savedBridgeToken;
    }
    KruschStateManager.createTask = origCreateTask;
    KruschStateManager.getTask = origGetTask;
    KruschStateMachine.prototype.runTask = origRunTask;
  }
});

test('R02-L3 #8 & #10 [P1]: routePipeline shares ModelRegistry.resolveProviderForModel and runVerifyModels calls real adapter buildPayload helpers', async () => {
  const res = await routePipeline('Analyze distributed consensus protocol invariants and architecture');
  assert.equal(res.recommendedProvider, ModelRegistry.resolveProviderForModel(res.recommendedModel));

  const origOr = OpenRouterAdapter.buildPayload;
  const origOl = OllamaAdapter.buildPayload;
  const origLog = console.log;
  let orCalled = 0;
  let olCalled = 0;
  OpenRouterAdapter.buildPayload = function (...args) {
    orCalled += 1;
    return origOr.apply(this, args);
  };
  OllamaAdapter.buildPayload = function (...args) {
    olCalled += 1;
    return origOl.apply(this, args);
  };
  console.log = () => {};
  try {
    const out = await runVerifyModels();
    assert.equal(orCalled, 1, 'runVerifyModels must call OpenRouterAdapter.buildPayload');
    assert.equal(olCalled, 1, 'runVerifyModels must call OllamaAdapter.buildPayload');
    assert.match(out.sha256, /^[0-9a-f]{64}$/);
  } finally {
    console.log = origLog;
    OpenRouterAdapter.buildPayload = origOr;
    OllamaAdapter.buildPayload = origOl;
  }
});

test('R02-L3 #11 [P1]: MCP server aborts before runTask if closing during createTask and awaits abortFn promises on close timeout', async () => {
  let runTaskCalled = false;
  let abortedBeforeLaunch = false;
  const origCreateTask = KruschStateManager.createTask;
  const origAbortTask = KruschStateManager.abortTask;
  const origRunTask = KruschStateMachine.prototype.runTask;

  let releaseCreate = null;
  const createEntered = new Promise((r) => {
    releaseCreate = r;
  });
  let continueCreate = null;
  const createWait = new Promise((r) => {
    continueCreate = r;
  });

  KruschStateManager.createTask = async () => {
    releaseCreate();
    await createWait;
    return {};
  };
  KruschStateManager.abortTask = async (_id, reason) => {
    if (/before task launch/i.test(reason)) {
      abortedBeforeLaunch = true;
    }
    return {};
  };
  KruschStateMachine.prototype.runTask = async () => {
    runTaskCalled = true;
    return { status: 'COMMITTED' };
  };

  try {
    const mcp = createMcpServer({ shutdownTimeoutMs: 25 });
    const callHandler = mcp._requestHandlers.get(CallToolRequestSchema.shape.method.value);
    const runCall = callHandler({
      method: 'tools/call',
      params: { name: 'krusch_run', arguments: { goal: 'shutdown race test', useMock: true } },
    });
    await createEntered;

    const closePromise = mcp.close();
    continueCreate();
    await assert.rejects(
      () => runCall,
      (err) => err?.code === -32603 && /shutting down/i.test(err?.message || ''),
    );
    await closePromise;
    assert.equal(runTaskCalled, false, 'runTask must NOT start if server entered closing during createTask');
    assert.equal(abortedBeforeLaunch, true, 'Created task must be aborted when shutdown cancels launch');

    // Verify close() awaits async abortFn promises on drain timeout
    let abortFinished = false;
    const mcp2 = createMcpServer({ shutdownTimeoutMs: 25 });
    mcp2.registerTask('hung-async-abort', new Promise(() => {}), {
      onAbort: async () => {
        await new Promise((r) => setTimeout(r, 15));
        abortFinished = true;
      },
    });
    await mcp2.close();
    assert.equal(abortFinished, true, 'close() must await async abortFn promises before finishing');
  } finally {
    KruschStateManager.createTask = origCreateTask;
    KruschStateManager.abortTask = origAbortTask;
    KruschStateMachine.prototype.runTask = origRunTask;
  }
});

test('R02-L3 #12 [P1]: Factory UI HTML supports sessionStorage bearer token and checks res.ok before rendering', () => {
  const html = renderFactoryControlRoomHtml();
  assert.match(html, /sessionStorage/);
  assert.match(html, /Authorization/);
  assert.match(html, /async function apiFetch\(/);
  assert.match(html, /res\.status === 401/);
  assert.match(html, /!res\.ok/);
  assert.match(html, /id="bridge-token-input"/);
  assert.match(html, /apiFetch\('\/api\/state\?project=krusch'\)/);
  assert.match(html, /apiFetch\('\/api\/ast\/graph\?symbol='/);
  assert.match(html, /apiFetch\('\/api\/harness\/run'/);
});

test('R02-L3 #13 [P1]: types/index.d.ts keeps TelemetrySpan timestamps as string and declares nullable HeadlessCiResult.journalId', () => {
  const dts = fs.readFileSync(path.join(REPO_ROOT, 'types/index.d.ts'), 'utf8');
  assert.match(dts, /startTime:\s*string;/);
  assert.match(dts, /export interface HeadlessCiResult\s*\{[\s\S]*journalId\?:\s*number\s*\|\s*null;/);
});
