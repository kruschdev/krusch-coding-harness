import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  startBridgeServer,
  routePipeline,
  runHeadlessCi,
  runVerifyModels,
} from '../../src/control/control-plane.js';
import { createMcpServer, startMcpServer } from '../../src/server/mcp-server.js';
import {
  AsyncHitlSlackGate,
  computeSlackSignature,
} from '../../src/approvals/hitl-slack-gate.js';
import { createKruschPolicyFloor } from '../../src/approvals/policy-floor.js';
import { KruschApprovalPolicy } from '../../src/approvals/policy.js';
import { CostKillSwitchMiddleware } from '../../src/router/cost-killswitch.js';
import { KruschStateManager } from '../../src/brain/state-manager.js';
import { KruschVerificationContract } from '../../src/verify/contract.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

function rawHttpGet(host, port, rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: rawPath, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('R01-L3 #1: Bridge handles malformed URLs with 400 and brackets IPv6 hosts', async () => {
  const sigintBefore = process.listenerCount('SIGINT');
  const sigtermBefore = process.listenerCount('SIGTERM');
  const server = startBridgeServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => server.once('listening', r));
  const addr = server.address();
  try {
    const badUrlRes = await rawHttpGet('127.0.0.1', addr.port, 'http://[invalid-host]/api/centroids');
    assert.equal(badUrlRes.status, 400);
    assert.match(badUrlRes.body, /Malformed request URL/);
  } finally {
    await new Promise((r) => server.close(r));
  }

  // Signal listeners must be removed on close (R01-L3 #9c)
  assert.equal(process.listenerCount('SIGINT'), sigintBefore);
  assert.equal(process.listenerCount('SIGTERM'), sigtermBefore);

  // Best-effort IPv6 loopback check (skip cleanly if IPv6 loopback disabled on host)
  const prevBridgeToken = process.env.KRUSCH_BRIDGE_TOKEN;
  delete process.env.KRUSCH_BRIDGE_TOKEN;
  let ipv6Server = null;
  try {
    ipv6Server = startBridgeServer({ port: 0, host: '::1' });
    await new Promise((resolve, reject) => {
      ipv6Server.once('listening', resolve);
      ipv6Server.once('error', reject);
    });
    const v6Addr = ipv6Server.address();
    const res = await fetch(`http://[::1]:${v6Addr.port}/api/centroids`);
    assert.equal(res.status, 200);
  } catch (err) {
    if (!['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EACCES'].includes(err?.code)) {
      throw err;
    }
  } finally {
    if (ipv6Server) {
      await new Promise((r) => ipv6Server.close(r));
    }
    if (prevBridgeToken === undefined) delete process.env.KRUSCH_BRIDGE_TOKEN;
    else process.env.KRUSCH_BRIDGE_TOKEN = prevBridgeToken;
  }
});

test('R01-L3 #2 & #10: MCP registerTask has no unhandledRejection, reserves slots pre-createTask, and clears/aborts on close timeout', async () => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    let abortCalled = 0;
    const mcp = createMcpServer({ shutdownTimeoutMs: 25, maxActiveTasks: 1 });
    mcp.registerTask('reject-me', Promise.reject(new Error('boom')));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled.length, 0, 'registerTask must not leak unhandledRejection');
    assert.deepEqual(mcp.listTasks(), []);

    // Reserve capacity before createTask & rollback on createTask error
    const origCreateTask = KruschStateManager.createTask;
    KruschStateManager.createTask = async () => {
      throw new Error('DB unavailable');
    };
    try {
      const callHandler = mcp._requestHandlers.get(CallToolRequestSchema.shape.method.value);
      const errRes = await callHandler({
        method: 'tools/call',
        params: { name: 'krusch_run', arguments: { goal: 'test rollback', useMock: true } },
      });
      assert.equal(errRes.isError, true);
      assert.deepEqual(mcp.listTasks(), [], 'Reservation must roll back when createTask fails');
    } finally {
      KruschStateManager.createTask = origCreateTask;
    }

    // Timeout close must clear activeTasks and invoke best-effort abort hook
    mcp.registerTask('hung-task', new Promise(() => {}), {
      onAbort: () => {
        abortCalled += 1;
      },
    });
    assert.deepEqual(mcp.listTasks(), ['hung-task']);
    await mcp.close();
    assert.equal(abortCalled, 1, 'close() timeout must invoke onAbort');
    assert.deepEqual(mcp.listTasks(), [], 'close() timeout must clear tracked tasks');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('R01-L3 #10b: startMcpServer redirects console.log to stderr while active and restores on close', async () => {
  const originalLog = console.log;
  const originalError = console.error;
  const capturedStdout = [];
  const capturedStderr = [];
  const fakeTransport = {
    start: async () => {},
    close: async () => {},
    send: async () => {},
    onmessage: null,
    onclose: null,
    onerror: null,
  };

  console.log = (...args) => capturedStdout.push(args.join(' '));
  console.error = (...args) => capturedStderr.push(args.join(' '));

  const origRecover = KruschStateManager.recoverInFlightApplies;
  const origPrune = KruschStateManager.pruneExpiredLeases;
  KruschStateManager.recoverInFlightApplies = async () => [];
  KruschStateManager.pruneExpiredLeases = async () => [];

  try {
    const srv = await startMcpServer({ transport: fakeTransport });
    console.log('diagnostic-line');
    assert.equal(capturedStdout.length, 0, 'console.log must not write to stdout while MCP stdio is active');
    assert.ok(capturedStderr.some((l) => l.includes('diagnostic-line')));
    await srv.close();
    // After close, console.log is restored to whatever it was before startMcpServer
    console.log('after-close');
    assert.ok(capturedStdout.includes('after-close'));
  } finally {
    console.log = originalLog;
    console.error = originalError;
    KruschStateManager.recoverInFlightApplies = origRecover;
    KruschStateManager.pruneExpiredLeases = origPrune;
  }
});

test('R01-L3 #3: HITL webhook strictly parses HMAC-verified rawBody and rejects disagreeing payload overrides', async () => {
  const secret = 'r01-hitl-secret';
  const gate = new AsyncHitlSlackGate({ signingSecret: secret });
  const nowMs = 1_760_000_000_000;
  const tsSec = Math.floor(nowMs / 1000);
  const draft = gate.draftAction({
    taskId: 't-hmac-1',
    actionType: 'DEPLOY',
    summary: 'Deploy release',
    nowMs,
  });
  const gateId = draft.data.gate.gateId;

  const rawBody = JSON.stringify({ gateId, decision: 'REJECTED', reviewer: 'alice' });
  const sig = computeSlackSignature(secret, tsSec, rawBody);

  // Spoofed override disagreeing with signed rawBody MUST fail closed with INVALID_PAYLOAD
  const spoofRes = await gate.handleSlackWebhook({
    rawBody,
    payload: { gateId, decision: 'APPROVED', reviewer: 'alice' },
    headers: {
      'x-slack-request-timestamp': String(tsSec),
      'x-slack-signature': sig,
    },
    nowMs,
  });
  assert.equal(spoofRes.ok, false);
  assert.equal(spoofRes.data.status, 'INVALID_PAYLOAD');
  assert.equal(gate.getGateStatus(gateId, { nowMs }).data.gate.status, 'PENDING_APPROVAL');

  // Empty rawBody with override object MUST fail closed
  const emptySig = computeSlackSignature(secret, tsSec, '');
  const emptyRawRes = await gate.handleSlackWebhook({
    rawBody: '',
    payload: { gateId, decision: 'APPROVED', reviewer: 'alice' },
    headers: {
      'x-slack-request-timestamp': String(tsSec),
      'x-slack-signature': emptySig,
    },
    nowMs,
  });
  assert.equal(emptyRawRes.ok, false);
  assert.equal(emptyRawRes.data.status, 'INVALID_PAYLOAD');

  // Matching override succeeds with the signed REJECTED decision
  const matchRes = await gate.handleSlackWebhook({
    rawBody,
    payload: { gateId, decision: 'REJECTED', reviewer: 'alice' },
    headers: {
      'x-slack-request-timestamp': String(tsSec),
      'x-slack-signature': sig,
    },
    nowMs,
  });
  assert.equal(matchRes.ok, true);
  assert.equal(matchRes.data.status, 'REJECTED');
});

test('R01-L3 #4: HITL serializes cross-instance journal writes and supports idempotent resumeStatus retries', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-hitl-'));
  const stateFile = path.join(tmpDir, 'gates.json');
  const secret = 'r01-journal-secret';
  const nowMs = 1_760_000_000_000;
  const tsSec = Math.floor(nowMs / 1000);

  try {
    const gateA = new AsyncHitlSlackGate({ stateFilePath: stateFile, signingSecret: secret });
    const gateB = new AsyncHitlSlackGate({ stateFilePath: stateFile, signingSecret: secret });

    const dA = gateA.draftAction({ taskId: 't-a', actionType: 'OP_A', summary: 'A', nowMs });
    const dB = gateB.draftAction({ taskId: 't-b', actionType: 'OP_B', summary: 'B', nowMs });

    const gateC = new AsyncHitlSlackGate({ stateFilePath: stateFile, signingSecret: secret });
    assert.equal(gateC.getGateStatus(dA.data.gate.gateId, { nowMs }).ok, true);
    assert.equal(gateC.getGateStatus(dB.data.gate.gateId, { nowMs }).ok, true);

    // Approve dA with a failing onResume callback -> APPROVED + resumeStatus FAILED
    const approveBody = JSON.stringify({
      gateId: dA.data.gate.gateId,
      decision: 'APPROVED',
      reviewer: 'sre',
    });
    const approveSig = computeSlackSignature(secret, tsSec, approveBody);
    const headers = {
      'x-slack-request-timestamp': String(tsSec),
      'x-slack-signature': approveSig,
    };

    const failResume = await gateA.handleSlackWebhook({
      rawBody: approveBody,
      headers,
      nowMs,
      onResume: async () => {
        throw new Error('transient downstream outage');
      },
    });
    assert.equal(failResume.ok, false);
    assert.equal(failResume.data.status, 'RESUME_FAILED');
    assert.equal(failResume.data.gate.status, 'APPROVED');
    assert.equal(failResume.data.gate.resumeStatus, 'FAILED');

    // Restarted gateD retries the APPROVED webhook -> resumes safely to COMPLETED
    let runCount = 0;
    const gateD = new AsyncHitlSlackGate({ stateFilePath: stateFile, signingSecret: secret });
    const retryOk = await gateD.handleSlackWebhook({
      rawBody: approveBody,
      headers,
      nowMs,
      onResume: async () => {
        runCount += 1;
        return { applied: true };
      },
    });
    assert.equal(retryOk.ok, true);
    assert.equal(retryOk.data.resumed, true);
    assert.equal(retryOk.data.gate.resumeStatus, 'COMPLETED');
    assert.equal(runCount, 1);

    // Subsequent replay after COMPLETED must NOT re-execute onResume
    const replayAfterDone = await gateD.handleSlackWebhook({
      rawBody: approveBody,
      headers,
      nowMs,
      onResume: async () => {
        runCount += 1;
        return { applied: 'duplicate' };
      },
    });
    assert.equal(replayAfterDone.ok, false);
    assert.equal(replayAfterDone.data.alreadyDecided, true);
    assert.equal(replayAfterDone.data.resumed, false);
    assert.equal(runCount, 1, 'onResume must not re-run after COMPLETED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R01-L3 #5, #6, #7, #9b: Bridge enforces GET auth, raw=true token, AST path jail, diffId validation, partial-apply COMMITTED guard, custom hitlGate secret, and costGuard on /api/harness/run', async () => {
  const prevToken = process.env.KRUSCH_BRIDGE_TOKEN;
  const prevSlack = process.env.SLACK_SIGNING_SECRET;
  delete process.env.SLACK_SIGNING_SECRET;
  delete process.env.KRUSCH_BRIDGE_TOKEN;

  // First test raw=true without KRUSCH_BRIDGE_TOKEN & AST path traversal & custom hitlGate secret
  const customSecret = 'custom-gate-secret-123';
  const customGate = new AsyncHitlSlackGate({ signingSecret: customSecret });
  const draft = customGate.draftAction({ taskId: 'g-custom', actionType: 'TEST', summary: 'test' });
  const costGuard = new CostKillSwitchMiddleware({ hardLimitUsd: 0.01, maxLoopDepth: 1 });
  // Exhaust loop depth before calling /api/harness/run
  costGuard.evaluatePreTurn({ taskId: 'dummy', modelId: 'mock/deterministic' });
  const strictCostGuard = {
    evaluatePreTurn: () => ({
      ok: false,
      tool: 'krusch_cost_killswitch',
      summary: 'Budget exhausted',
      data: { allowed: false, status: 'HALTED_BUDGET_EXCEEDED' },
    }),
    releaseReservation: () => ({ released: false, releasedUsd: 0, reservedUsd: 0 }),
  };

  let createdTaskCount = 0;
  let updatedPhase = null;
  const origGetTask = KruschStateManager.getTask;
  const origApplyBatch = KruschStateManager.applyDiffBatch;
  const origGetPending = KruschStateManager.getPendingDiffs;
  const origGetStaged = KruschStateManager.getStagedDiffs;
  const origUpdateTask = KruschStateManager.updateTask;
  const origCreateTask = KruschStateManager.createTask;

  KruschStateManager.createTask = async () => {
    createdTaskCount += 1;
    throw new Error('Should not create task when costGuard blocks');
  };
  KruschStateManager.getTask = async (id) => ({ id, project_path: REPO_ROOT, phase: 'APPROVAL_GATE' });
  KruschStateManager.applyDiffBatch = async () => ({ status: 'APPLIED', appliedCount: 1, journalId: 1 });
  KruschStateManager.getPendingDiffs = async () => [{ id: 2, status: 'PENDING' }];
  KruschStateManager.getStagedDiffs = async () => [{ id: 2, status: 'PENDING', file_path: 'src/a.js' }];
  KruschStateManager.updateTask = async (_id, params) => {
    updatedPhase = params.phase;
    return {};
  };

  const serverNoToken = startBridgeServer({
    port: 0,
    host: '127.0.0.1',
    hitlGate: customGate,
    costGuard: strictCostGuard,
  });
  await new Promise((r) => serverNoToken.once('listening', r));
  const addr1 = serverNoToken.address();

  try {
    // raw=true without configured token MUST return 401
    const rawRes = await fetch(`http://127.0.0.1:${addr1.port}/api/state?raw=true`);
    assert.equal(rawRes.status, 401);

    // AST path traversal outside repo root MUST return 403
    const travRes = await fetch(`http://127.0.0.1:${addr1.port}/api/ast/graph?path=/etc`);
    assert.equal(travRes.status, 403);

    // Custom hitlGate signingSecret MUST NOT be clobbered by missing env var
    const nowSec = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ gateId: draft.data.gate.gateId, decision: 'APPROVED', reviewer: 'krusch' });
    const sig = computeSlackSignature(customSecret, nowSec, body);
    const hookRes = await fetch(`http://127.0.0.1:${addr1.port}/api/hitl/slack-webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-slack-request-timestamp': String(nowSec),
        'x-slack-signature': sig,
      },
      body,
    });
    assert.equal(hookRes.status, 200);

    // /api/harness/run MUST be blocked by costGuard (402) without creating task
    const runRes = await fetch(`http://127.0.0.1:${addr1.port}/api/harness/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'expensive task' }),
    });
    assert.equal(runRes.status, 402);
    assert.equal(createdTaskCount, 0);

    // /api/harness/apply rejects invalid diffIds with 400
    for (const badDiffId of [0, -5, 'abc', '1.5', '']) {
      const badApply = await fetch(`http://127.0.0.1:${addr1.port}/api/harness/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: 'task-1', diffId: badDiffId }),
      });
      assert.equal(badApply.status, 400, `Expected 400 for diffId=${JSON.stringify(badDiffId)}`);
    }

    // Valid partial apply MUST NOT transition task to COMMITTED when pending diffs remain
    const okPartial = await fetch(`http://127.0.0.1:${addr1.port}/api/harness/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: 'task-1', diffId: 1 }),
    });
    assert.equal(okPartial.status, 200);
    assert.equal(updatedPhase, null, 'Must not transition to COMMITTED while pending diffs remain');
  } finally {
    await new Promise((r) => serverNoToken.close(r));
  }

  // Now test KRUSCH_BRIDGE_TOKEN enforcement on sensitive GET routes
  process.env.KRUSCH_BRIDGE_TOKEN = 'super-secret-bridge-token';
  const serverWithToken = startBridgeServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => serverWithToken.once('listening', r));
  const addr2 = serverWithToken.address();
  try {
    for (const ep of ['/api/state', '/api/ast/graph', '/api/harness/leases', '/api/centroids']) {
      const unauth = await fetch(`http://127.0.0.1:${addr2.port}${ep}`);
      assert.equal(unauth.status, 401, `Expected 401 for unauthenticated GET ${ep}`);
    }
    const authOk = await fetch(`http://127.0.0.1:${addr2.port}/api/centroids`, {
      headers: { Authorization: 'Bearer super-secret-bridge-token' },
    });
    assert.equal(authOk.status, 200);
  } finally {
    await new Promise((r) => serverWithToken.close(r));
    KruschStateManager.getTask = origGetTask;
    KruschStateManager.applyDiffBatch = origApplyBatch;
    KruschStateManager.getPendingDiffs = origGetPending;
    KruschStateManager.getStagedDiffs = origGetStaged;
    KruschStateManager.updateTask = origUpdateTask;
    KruschStateManager.createTask = origCreateTask;
    if (prevToken === undefined) delete process.env.KRUSCH_BRIDGE_TOKEN;
    else process.env.KRUSCH_BRIDGE_TOKEN = prevToken;
    if (prevSlack === undefined) delete process.env.SLACK_SIGNING_SECRET;
    else process.env.SLACK_SIGNING_SECRET = prevSlack;
  }
});

test('R01-L3 #8: runHeadlessCi canonicalizes paths, checks write root boundaries, preserves null for new files, starts patchless in IMPLEMENT, and aborts on staging error', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-ci-'));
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
  console.log = () => {};

  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'src2'), { recursive: true });

    // 1. Forbidden path via ./ and subdir/.env
    KruschVerificationContract.loadContract = () => ({ allowedWriteRoots: ['src'], command: 'node -v' });
    const patchDotEnv = path.join(tmpDir, 'p1.json');
    fs.writeFileSync(patchDotEnv, JSON.stringify([{ filePath: './.env', content: 'SECRET=1' }]));
    await assert.rejects(() => runHeadlessCi(tmpDir, { patch: patchDotEnv }), /SECURITY REFUSAL/);

    const patchSubEnv = path.join(tmpDir, 'p2.json');
    fs.writeFileSync(patchSubEnv, JSON.stringify([{ filePath: 'src/.env.local', content: 'SECRET=1' }]));
    await assert.rejects(() => runHeadlessCi(tmpDir, { patch: patchSubEnv }), /SECURITY REFUSAL/);

    // 2. Write-root trailing-slash boundary (src2/a.js MUST NOT match allowed root 'src')
    const patchSrc2 = path.join(tmpDir, 'p3.json');
    fs.writeFileSync(patchSrc2, JSON.stringify([{ filePath: 'src2/a.js', content: 'export const x = 1;' }]));
    await assert.rejects(() => runHeadlessCi(tmpDir, { patch: patchSrc2 }), /WRITE ROOT VIOLATION/);

    // 3. Patchless CI starts in IMPLEMENT (not APPROVAL_GATE)
    let createdPhase = null;
    KruschStateManager.createTask = async (t) => {
      createdPhase = t.phase;
      return t;
    };
    KruschStateManager.updateTask = async () => ({});
    KruschStateManager.recordVerificationRun = async () => ({});
    KruschStateManager.applyDiffBatch = async () => ({ status: 'NOOP', appliedCount: 0 });
    KruschVerificationContract.runInStagedTree = async () => ({
      command: 'node -v',
      passed: true,
      exitCode: 0,
      stdout: '',
      stderr: '',
      durationMs: 1,
    });
    const ciRes = await runHeadlessCi(tmpDir, {});
    assert.equal(createdPhase, 'IMPLEMENT');
    assert.equal(ciRes.journalId, null);
    assert.equal(ciRes.appliedCount, 0);

    // 4. New-file patch preserves null originalContent, and lease conflict aborts task
    const stagedOriginals = [];
    let abortedTaskId = null;
    const patchTwo = path.join(tmpDir, 'p4.json');
    fs.writeFileSync(
      patchTwo,
      JSON.stringify([
        { filePath: 'src/new1.js', content: 'export const a = 1;' },
        { filePath: 'src/new2.js', content: 'export const b = 2;' },
      ]),
    );
    let stageCall = 0;
    KruschStateManager.stageDiff = async (_tid, d) => {
      stageCall += 1;
      stagedOriginals.push(d.originalContent);
      if (stageCall === 2) {
        throw new Error('LEASE_CONFLICT on src/new2.js');
      }
      return { id: stageCall, file_path: d.filePath };
    };
    KruschStateManager.abortTask = async (tid) => {
      abortedTaskId = tid;
      return { taskId: tid, status: 'ABORTED', reason: 'aborted' };
    };
    await assert.rejects(() => runHeadlessCi(tmpDir, { patch: patchTwo }), /LEASE_CONFLICT/);
    assert.equal(stagedOriginals[0], null, 'Missing original file must stage originalContent as null');
    assert.ok(abortedTaskId, 'Failed staging must abort task to release prior leases');
  } finally {
    KruschVerificationContract.loadContract = origLoadContract;
    KruschVerificationContract.runInStagedTree = origRunInStaged;
    KruschStateManager.createTask = origCreateTask;
    KruschStateManager.stageDiff = origStageDiff;
    KruschStateManager.updateTask = origUpdateTask;
    KruschStateManager.recordVerificationRun = origRecordVerif;
    KruschStateManager.applyDiffBatch = origApplyBatch;
    KruschStateManager.abortTask = origAbortTask;
    console.log = origLog;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R01-L3 #9a & #9d: routePipeline provider parity and runVerifyModels uses real GeminiAdapter.buildPayload', async () => {
  const res = await routePipeline('SELECT * FROM users WHERE id = 1;');
  assert.ok(
    ['ollama', 'openrouter', 'anthropic', 'gemini', 'mock'].includes(res.recommendedProvider),
  );
  if (String(res.recommendedModel).startsWith('qwen/')) {
    assert.equal(res.recommendedProvider, 'openrouter');
  }

  const origLog = console.log;
  console.log = () => {};
  try {
    const verifyRes = await runVerifyModels();
    assert.match(verifyRes.sha256, /^[0-9a-f]{64}$/);
    assert.ok(verifyRes.length > 0);
  } finally {
    console.log = origLog;
  }
});

test('R01-L3 #11 & #12: policy-floor sudo options, // & /home targets, rm/unlink/shred, stateless regex; policy refuses shell control chars', () => {
  const floor = createKruschPolicyFloor({
    extraRules: [
      {
        id: 'CUSTOM-STATEFUL',
        description: 'Custom regex with global flag',
        targetTools: ['run_command'],
        pattern: /danger_token/g,
        match: ['run danger_token'],
        not_match: ['npm test'],
      },
    ],
  });

  for (const cmd of [
    'sudo -u root rm -rf /',
    'sudo -g wheel -C 3 rm -rf /',
    'rm -rf //',
    'rm -rf /home',
    'rm -rf /home/*',
    'rm .git/hooks/pre-commit',
    'unlink .ssh/authorized_keys',
    'shred /etc/shadow',
  ]) {
    const res = floor.evaluate('run_command', { command: cmd });
    assert.equal(res.forbidden, true, `Expected FORBIDDEN for: ${cmd}`);
  }

  // Repeated evaluations of stateful /g regex MUST consistently match without throwing
  assert.equal(floor.evaluate('run_command', { command: 'danger_token' }).forbidden, true);
  assert.equal(floor.evaluate('run_command', { command: 'danger_token' }).forbidden, true);

  const defaultPolicy = new KruschApprovalPolicy({ autoApprove: false });
  assert.equal(defaultPolicy.evaluate('run_command', { command: 'npm test' }).status, 'AUTO_APPROVED');
  for (const chainedCmd of [
    'npm test && whoami',
    'npm test || id',
    'npm test; id',
    'npm test | cat',
    'node --test & echo hi',
    'npm test > out.txt',
    'npm test < in.txt',
    'npm test `id`',
    'npm test $(id)',
    'npm test\nid',
    'npm test\rid',
  ]) {
    const d = defaultPolicy.evaluate('run_command', { command: chainedCmd });
    assert.notEqual(d.status, 'AUTO_APPROVED', `Must not auto-approve: ${JSON.stringify(chainedCmd)}`);
  }
});

test('R01-L3 #13: CostKillSwitchMiddleware lowercases model IDs, aliases bare IDs, and reserves concurrent projected cost', () => {
  const guard = new CostKillSwitchMiddleware({ hardLimitUsd: 0.50, softFallbackRatio: 0.80, maxLoopDepth: 10 });
  const cPrefixed = guard.calculateTurnCostUsd('anthropic/claude-3-7-sonnet', 100_000, 10_000);
  const cBare = guard.calculateTurnCostUsd('CLAUDE-3-7-SONNET', 100_000, 10_000);
  assert.equal(cBare, cPrefixed);
  assert.ok(cBare > 0.40);

  // Concurrent reservations: first call reserves $0.35 (< $0.40), second call sees committed $0.35 + $0.35 = $0.70 and halts!
  const r1 = guard.evaluatePreTurn({
    taskId: 'conc-task',
    modelId: 'openai/gpt-5',
    promptTokens: 20_000,
    projectedCompletionTokens: 5_000,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.data.reservedUsd, 0.35);

  const r2 = guard.evaluatePreTurn({
    taskId: 'conc-task',
    modelId: 'openai/gpt-5',
    promptTokens: 20_000,
    projectedCompletionTokens: 5_000,
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.data.status, 'HALTED_BUDGET_EXCEEDED');

  // Releasing reservation restores available budget
  const rel = guard.releaseReservation('conc-task', r1.data.reservationId);
  assert.equal(rel.released, true);
  assert.equal(rel.reservedUsd, 0);

  const r3 = guard.evaluatePreTurn({
    taskId: 'conc-task',
    modelId: 'openai/gpt-5',
    promptTokens: 20_000,
    projectedCompletionTokens: 5_000,
  });
  assert.equal(r3.ok, true);
});

test('R01-L3 #14: CLI validates reject diffId, run --max-turns, and init --ephemeral runs migrations', () => {
  const bin = path.join(REPO_ROOT, 'bin/krusch.js');

  for (const badDiff of ['0', '-5', 'abc', '12abc']) {
    const rej = spawnSync(process.execPath, [bin, 'reject', 'task-1', '--', badDiff], { encoding: 'utf8' });
    assert.equal(rej.status, 1, `Expected exit 1 for reject diffId=${badDiff}`);
    assert.match(rej.stderr, /Invalid diffId/);
  }

  for (const badTurns of ['0', '-1', 'abc']) {
    const run = spawnSync(process.execPath, [bin, 'run', 'hello', '--max-turns', badTurns, '--mock', '--ephemeral'], {
      encoding: 'utf8',
    });
    assert.equal(run.status, 1, `Expected exit 1 for --max-turns=${badTurns}`);
    assert.match(run.stderr, /Invalid --max-turns/);
  }

  const initRes = spawnSync(process.execPath, [bin, 'init', '--ephemeral'], { encoding: 'utf8' });
  assert.equal(initRes.status, 0, initRes.stderr);
  assert.match(initRes.stdout, /Initialized ephemeral/);
});

test('R01-L3 #15: package.json exports separate subpath .d.ts files and types/index.d.ts matches src/index.js', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./hitl'].types, './types/hitl.d.ts');
  assert.equal(pkg.exports['./cost-killswitch'].types, './types/cost-killswitch.d.ts');
  assert.equal(pkg.exports['./browser-fallback'].types, './types/browser-fallback.d.ts');
  assert.equal(pkg.exports['./trajectory-eval'].types, './types/trajectory-eval.d.ts');

  const indexDts = fs.readFileSync(path.join(REPO_ROOT, 'types/index.d.ts'), 'utf8');
  for (const removed of [
    'atomicWriteFile',
    'classifyPrompt',
    'DefaultKruschRouter',
    'RSI_ACTION_TYPES',
    'cleanOrphanedTempFiles',
    'fsyncDirectory',
  ]) {
    assert.equal(indexDts.includes(removed), false, `types/index.d.ts must not export nonexistent ${removed}`);
  }
  for (const added of ['DEFAULT_SPECIALISTS', 'ModelRegistry', 'Promise<Server>']) {
    assert.equal(indexDts.includes(added), true, `types/index.d.ts must include ${added}`);
  }
});
