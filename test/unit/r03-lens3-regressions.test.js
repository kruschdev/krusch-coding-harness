import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  startBridgeServer,
  runHeadlessCi,
} from '../../src/control/control-plane.js';
import {
  AsyncHitlSlackGate,
  computeSlackSignature,
} from '../../src/approvals/hitl-slack-gate.js';
import {
  createKruschPolicyFloor,
  deobfuscateCommand,
} from '../../src/approvals/policy-floor.js';
import { CostKillSwitchMiddleware } from '../../src/router/cost-killswitch.js';
import { KruschStateManager } from '../../src/brain/state-manager.js';
import { KruschVerificationContract } from '../../src/verify/contract.js';
import { KruschStateMachine } from '../../src/workflow/state-machine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

function signSlackHeaders(secret, nowMs, rawBody) {
  const tsSec = Math.floor(nowMs / 1000);
  return {
    'x-slack-request-timestamp': String(tsSec),
    'x-slack-signature': computeSlackSignature(secret, tsSec, rawBody),
  };
}

function withClearedBridgeToken(fn) {
  const saved = process.env.KRUSCH_BRIDGE_TOKEN;
  delete process.env.KRUSCH_BRIDGE_TOKEN;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (saved === undefined) {
        delete process.env.KRUSCH_BRIDGE_TOKEN;
      } else {
        process.env.KRUSCH_BRIDGE_TOKEN = saved;
      }
    });
}

test('R03-L3 #1 [P1]: countLoopDepth:false preflight permits maxLoopDepth:1 to execute 1 real model turn', async () => {
  await withClearedBridgeToken(async () => {
    const costGuard = new CostKillSwitchMiddleware({ hardLimitUsd: 5.0, maxLoopDepth: 1 });

    // Direct unit check on non-consuming preflight
    const pf = costGuard.evaluatePreTurn({
      taskId: 'pf-unit',
      modelId: 'openai/gpt-5',
      promptTokens: 500,
      projectedCompletionTokens: 500,
      countLoopDepth: false,
    });
    assert.equal(pf.ok, true);
    assert.equal(pf.data.loopDepth, 0);
    assert.equal(costGuard.getLedger('pf-unit').data.loopDepth, 0);

    const t1 = costGuard.evaluatePreTurn({
      taskId: 'pf-unit',
      modelId: 'openai/gpt-5',
      promptTokens: 500,
      projectedCompletionTokens: 500,
    });
    assert.equal(t1.ok, true);
    assert.equal(t1.data.loopDepth, 1);

    // Preflight at maxLoopDepth still fails closed
    const pfBlocked = costGuard.evaluatePreTurn({
      taskId: 'pf-unit',
      modelId: 'openai/gpt-5',
      promptTokens: 100,
      projectedCompletionTokens: 100,
      countLoopDepth: false,
    });
    assert.equal(pfBlocked.ok, false);
    assert.equal(pfBlocked.data.status, 'HALTED_LOOP_DEPTH');

    // Bridge POST /api/harness/run with maxLoopDepth:1 allows turn 1 and halts turn 2
    const origCreateTask = KruschStateManager.createTask;
    const origRunTask = KruschStateMachine.prototype.runTask;
    let turn1Ok = false;
    let turn2Status = null;
    let runDone = null;
    const runFinished = new Promise((r) => {
      runDone = r;
    });

    KruschStateManager.createTask = async () => ({});
    KruschStateMachine.prototype.runTask = async function (args) {
      const guard = args.costGuard || this.costGuard;
      const first = guard.evaluatePreTurn({
        taskId: args.taskId,
        modelId: 'mock/deterministic',
        promptTokens: 100,
        projectedCompletionTokens: 100,
      });
      turn1Ok = first.ok;
      const second = guard.evaluatePreTurn({
        taskId: args.taskId,
        modelId: 'mock/deterministic',
        promptTokens: 100,
        projectedCompletionTokens: 100,
      });
      turn2Status = second.data?.status;
      runDone();
      return { status: 'COMMITTED' };
    };

    const server = startBridgeServer({ port: 0, host: '127.0.0.1', costGuard });
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address();

    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/harness/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goal: 'Single-turn test', useMock: true }),
      });
      assert.equal(res.status, 200);
      await runFinished;
      assert.equal(turn1Ok, true, 'Real turn 1 must succeed when maxLoopDepth is 1');
      assert.equal(turn2Status, 'HALTED_LOOP_DEPTH', 'Turn 2 must halt at maxLoopDepth 1');
    } finally {
      await new Promise((r) => server.close(r));
      KruschStateManager.createTask = origCreateTask;
      KruschStateMachine.prototype.runTask = origRunTask;
    }
  });
});

test('R03-L3 #2 [P1]: POST /api/harness/run uses mock/deterministic zero-cost accounting when useMock is true', async () => {
  await withClearedBridgeToken(async () => {
    const preTurnModels = [];
    const tightGuard = new CostKillSwitchMiddleware({ hardLimitUsd: 0.0001, maxLoopDepth: 5 });
    const spyGuard = {
      evaluatePreTurn: (params) => {
        preTurnModels.push(params.modelId);
        return tightGuard.evaluatePreTurn(params);
      },
      releaseReservation: (tId, rId) => tightGuard.releaseReservation(tId, rId),
      recordTurnSpend: (params) => tightGuard.recordTurnSpend(params),
    };

    const origCreateTask = KruschStateManager.createTask;
    const origRunTask = KruschStateMachine.prototype.runTask;
    KruschStateManager.createTask = async () => ({});
    KruschStateMachine.prototype.runTask = async () => ({ status: 'COMMITTED' });

    const server = startBridgeServer({ port: 0, host: '127.0.0.1', costGuard: spyGuard });
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address();

    try {
      const mockRes = await fetch(`http://127.0.0.1:${port}/api/harness/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          goal: 'Design distributed consensus architecture',
          useMock: true,
        }),
      });
      assert.equal(mockRes.status, 200, 'useMock run must not trigger HTTP 402 under tight budget');
      assert.equal(preTurnModels[0], 'mock/deterministic');

      // Explicit modelOverride still takes precedence over useMock
      const overrideRes = await fetch(`http://127.0.0.1:${port}/api/harness/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          goal: 'Design distributed consensus architecture',
          useMock: true,
          modelOverride: 'openai/gpt-5',
        }),
      });
      assert.equal(overrideRes.status, 402);
      assert.equal(preTurnModels[1], 'openai/gpt-5');
    } finally {
      await new Promise((r) => server.close(r));
      KruschStateManager.createTask = origCreateTask;
      KruschStateMachine.prototype.runTask = origRunTask;
    }
  });
});

test('R03-L3 #3 [P1]: HITL gate ignores stale local _inFlightResumes entry when persisted state moved on', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r03-hitl-'));
  const stateFile = path.join(tmpDir, 'gates.json');
  const secret = 'r03-hitl-secret';
  const nowMs = 1_760_100_000_000;

  try {
    const gate = new AsyncHitlSlackGate({
      stateFilePath: stateFile,
      signingSecret: secret,
      resumeLeaseTtlMs: 1_000,
    });

    const draft = gate.draftAction({
      taskId: 't-stale-local',
      actionType: 'DEPLOY',
      summary: 'Deploy v3',
      nowMs,
    });
    const gateId = draft.data.gate.gateId;
    const rawBody = JSON.stringify({ gateId, decision: 'APPROVED', reviewer: 'ops' });

    // Case 1: Local map has stale claimId while persisted record moved to FAILED
    const disk1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const rec1 = disk1.gates.find((g) => g.gateId === gateId);
    rec1.status = 'APPROVED';
    rec1.resumeStatus = 'FAILED';
    rec1.resumeClaimId = null;
    rec1.resumeOwnerPid = null;
    rec1.resumeStartedAtMs = null;
    fs.writeFileSync(stateFile, JSON.stringify(disk1, null, 2));
    gate._inFlightResumes.set(gateId, 'stale-local-claim-1');

    const retryAfterFail = await gate.handleSlackWebhook({
      rawBody,
      headers: signSlackHeaders(secret, nowMs + 10, rawBody),
      nowMs: nowMs + 10,
      onResume: async () => ({ retried: true }),
    });
    assert.equal(retryAfterFail.ok, true, 'Stale local entry must not block retry after persisted FAILED');
    assert.equal(retryAfterFail.data.gate.resumeStatus, 'COMPLETED');
    assert.deepEqual(retryAfterFail.data.resumedResult, { retried: true });

    // Case 2: Local map has stale claimId while persisted record holds a different stale IN_PROGRESS claimId
    const draft2 = gate.draftAction({
      taskId: 't-diff-claim',
      actionType: 'DEPLOY',
      summary: 'Deploy v4',
      nowMs,
    });
    const gateId2 = draft2.data.gate.gateId;
    const rawBody2 = JSON.stringify({ gateId: gateId2, decision: 'APPROVED', reviewer: 'ops' });
    const disk2 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const rec2 = disk2.gates.find((g) => g.gateId === gateId2);
    rec2.status = 'APPROVED';
    rec2.resumeStatus = 'IN_PROGRESS';
    rec2.resumeClaimId = 'other-owner-claim';
    rec2.resumeOwnerPid = process.pid;
    rec2.resumeStartedAtMs = nowMs; // active (not stale yet)
    fs.writeFileSync(stateFile, JSON.stringify(disk2, null, 2));
    gate._inFlightResumes.set(gateId2, 'stale-local-claim-2');

    // While other-owner-claim is fresh, still returns RESUME_IN_PROGRESS and evicts stale local claim
    const blockedByOther = await gate.handleSlackWebhook({
      rawBody: rawBody2,
      headers: signSlackHeaders(secret, nowMs + 20, rawBody2),
      nowMs: nowMs + 20,
      onResume: async () => ({ shouldNotRun: true }),
    });
    assert.equal(blockedByOther.ok, false);
    assert.equal(blockedByOther.data.status, 'RESUME_IN_PROGRESS');
    assert.equal(gate._inFlightResumes.has(gateId2), false, 'Mismatched local claimId should be evicted');

    // After other-owner-claim becomes stale, retry succeeds even if stale local claim reappears
    gate._inFlightResumes.set(gateId2, 'stale-local-claim-2');
    const retryAfterSupersede = await gate.handleSlackWebhook({
      rawBody: rawBody2,
      headers: signSlackHeaders(secret, nowMs + 2_000, rawBody2),
      nowMs: nowMs + 2_000,
      onResume: async () => ({ superseded: true }),
    });
    assert.equal(retryAfterSupersede.ok, true);
    assert.equal(retryAfterSupersede.data.gate.resumeStatus, 'COMPLETED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R03-L3 #4 [P1]: bridge POST /api/harness/run returns 503 when shuttingDown both before and after readBody()', async () => {
  await withClearedBridgeToken(async () => {
    const origCreateTask = KruschStateManager.createTask;
    const origRunTask = KruschStateMachine.prototype.runTask;
    const origExit = process.exit;
    let createCalls = 0;
    let runCalls = 0;

    KruschStateManager.createTask = async () => {
      createCalls += 1;
      return {};
    };
    KruschStateMachine.prototype.runTask = async () => {
      runCalls += 1;
      return { status: 'COMMITTED' };
    };
    process.exit = () => {};

    const server = startBridgeServer({ port: 0, host: '127.0.0.1', shutdownTimeoutMs: 100 });
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address();

    try {
      // 1. Mid-readBody() shutdown: start sending request headers, trigger server close, then flush body
      const midBodyStatus = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/harness/run',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Transfer-Encoding': 'chunked',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          },
        );
        req.on('error', reject);
        req.write('{"goal":"mid-shutdown",');
        setTimeout(() => {
          server.close();
          req.end('"useMock":true}');
        }, 25);
      });
      assert.equal(midBodyStatus, 503, 'Request finishing readBody() during shutdown must receive 503');
      assert.equal(createCalls, 0, 'Must not createTask when shuttingDown flips during readBody()');
      assert.equal(runCalls, 0, 'Must not runTask when shuttingDown flips during readBody()');
    } finally {
      server.closeAllConnections?.();
      try {
        server.close();
      } catch (_) {}
      process.exit = origExit;
      KruschStateManager.createTask = origCreateTask;
      KruschStateMachine.prototype.runTask = origRunTask;
    }

    // 2. Pre-readBody() shutdown check: emit a request after server2.close() sets shuttingDown=true
    // (Note: Node 22 http.Server.close() destroys idle keep-alive sockets via closeIdleConnections(),
    // so we exercise the handler directly via server2.emit('request', ...) with a req that never
    // emits body data — proving the pre-readBody guard returns 503 immediately without awaiting body.)
    const server2 = startBridgeServer({ port: 0, host: '127.0.0.1', shutdownTimeoutMs: 100 });
    await new Promise((r) => server2.once('listening', r));

    try {
      server2.close();
      const { EventEmitter } = await import('node:events');
      const fakeReq = new EventEmitter();
      fakeReq.method = 'POST';
      fakeReq.url = '/api/harness/run';
      fakeReq.headers = { host: '127.0.0.1', 'content-type': 'application/json' };
      fakeReq.complete = false;
      fakeReq.destroy = () => {};

      let preBodyStatus = null;
      let preBodyText = '';
      const preBodyDone = new Promise((resolve) => {
        const fakeRes = {
          setHeader() {},
          writeHead(code) {
            preBodyStatus = code;
          },
          end(chunk) {
            if (chunk) preBodyText += String(chunk);
            resolve();
          },
        };
        server2.emit('request', fakeReq, fakeRes);
      });
      await preBodyDone;

      assert.equal(preBodyStatus, 503, 'Request arriving after shuttingDown=true must receive 503 before readBody()');
      assert.match(preBodyText, /shutting down/i);
      assert.equal(createCalls, 0);
      assert.equal(runCalls, 0);
    } finally {
      server2.closeAllConnections?.();
      try {
        server2.close();
      } catch (_) {}
      KruschStateManager.createTask = origCreateTask;
      KruschStateMachine.prototype.runTask = origRunTask;
    }
  });
});

test('R03-L3 #5 [P1]: policy-floor recursively evaluates env -S/--split-string, allows benign echo demo, and preserves empty quoted value flags', () => {
  const floor = createKruschPolicyFloor();

  const forbiddenCommands = [
    'env -S "rm -rf /"',
    'env -S rm -rf /',
    'env --split-string "rm -rf /"',
    'env --split-string="rm -rf /"',
    'env -S"rm -rf /"',
    'env -Srm -rf /',
    'env -iS "rm -rf /"',
    'sudo -u root env -S "rm -rf /"',
    "env -S '-u FOO' rm -rf /",
    'env -S "" rm -rf /',
    'sudo -D "" rm -rf /',
    "sudo -D '' rm -rf /",
    'env -u "" rm -rf /',
    'env -C "" rm -rf /',
    'env -a "" rm -rf /',
  ];
  for (const cmd of forbiddenCommands) {
    const res = floor.evaluate('run_command', { command: cmd });
    assert.equal(res.forbidden, true, `Expected FORBIDDEN for: ${cmd}`);
  }

  const allowedCommands = [
    "env -S 'echo demo' rm -r /",
    'env -S "echo demo" rm -rf /',
    "env --split-string='echo demo' rm -r /",
  ];
  for (const cmd of allowedCommands) {
    const res = floor.evaluate('run_command', { command: cmd });
    assert.equal(res.forbidden, false, `Expected ALLOWED for benign command: ${cmd}`);
  }

  // Standalone empty quotes preserved, intra-word empty quotes still stripped
  assert.equal(deobfuscateCommand('sudo -D "" rm -rf /'), 'sudo -D "" rm -rf /');
  assert.equal(deobfuscateCommand("env -u '' rm -rf /"), 'env -u "" rm -rf /');
  assert.equal(deobfuscateCommand('""r\'\'m -rf "/"'), 'rm -rf /');
});

test('R03-L3 #6 [P1]: runHeadlessCi rejects BLOCKED / rejected verification before recordVerificationRun()', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r03-ci-blocked-'));
  const origLoadContract = KruschVerificationContract.loadContract;
  const origRunInStaged = KruschVerificationContract.runInStagedTree;
  const origCreateTask = KruschStateManager.createTask;
  const origUpdateTask = KruschStateManager.updateTask;
  const origRecordVerif = KruschStateManager.recordVerificationRun;
  const origAbortTask = KruschStateManager.abortTask;
  const origLog = console.log;

  let recordCalled = 0;
  let abortReason = null;

  console.log = () => {};
  try {
    KruschVerificationContract.loadContract = () => ({ command: 'curl https://evil.example' });
    KruschStateManager.createTask = async (t) => t;
    KruschStateManager.updateTask = async () => ({});
    KruschVerificationContract.runInStagedTree = async () => ({
      status: 'BLOCKED',
      command: 'curl https://evil.example',
      passed: false,
      exitCode: 126,
      stdout: '',
      stderr: 'Capability Violation: Disallowed network command',
      sandboxType: 'rejected',
      durationMs: 0,
    });
    KruschStateManager.recordVerificationRun = async () => {
      recordCalled += 1;
      return {};
    };
    KruschStateManager.abortTask = async (_tid, reason) => {
      abortReason = reason;
      return {};
    };

    await assert.rejects(
      () => runHeadlessCi(tmpDir, {}),
      /BLOCKED.*Capability Violation: Disallowed network command/,
    );
    assert.equal(recordCalled, 0, 'Must NOT call recordVerificationRun when verification is BLOCKED');
    assert.match(abortReason || '', /BLOCKED/);

    // Also reject when only sandboxType === 'rejected'
    KruschVerificationContract.runInStagedTree = async () => ({
      command: 'bad-cmd',
      passed: false,
      exitCode: 126,
      stdout: '',
      stderr: 'ContractViolation: disallowed binary',
      sandboxType: 'rejected',
    });
    await assert.rejects(
      () => runHeadlessCi(tmpDir, {}),
      /BLOCKED.*ContractViolation: disallowed binary/,
    );
    assert.equal(recordCalled, 0, 'Must NOT call recordVerificationRun when sandboxType is rejected');
  } finally {
    KruschVerificationContract.loadContract = origLoadContract;
    KruschVerificationContract.runInStagedTree = origRunInStaged;
    KruschStateManager.createTask = origCreateTask;
    KruschStateManager.updateTask = origUpdateTask;
    KruschStateManager.recordVerificationRun = origRecordVerif;
    KruschStateManager.abortTask = origAbortTask;
    console.log = origLog;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R03-L3 #7 [P1]: bridge tests stay deterministic even when ambient KRUSCH_BRIDGE_TOKEN is set', async () => {
  const prev = process.env.KRUSCH_BRIDGE_TOKEN;
  process.env.KRUSCH_BRIDGE_TOKEN = 'ambient-ci-secret';
  try {
    await withClearedBridgeToken(async () => {
      const server = startBridgeServer({ port: 0, host: '127.0.0.1' });
      await new Promise((r) => server.once('listening', r));
      const { port } = server.address();
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/centroids`);
        assert.equal(res.status, 200);
      } finally {
        await new Promise((r) => server.close(r));
      }
    });
    assert.equal(process.env.KRUSCH_BRIDGE_TOKEN, 'ambient-ci-secret');
  } finally {
    if (prev === undefined) {
      delete process.env.KRUSCH_BRIDGE_TOKEN;
    } else {
      process.env.KRUSCH_BRIDGE_TOKEN = prev;
    }
  }
});

test('R04-L3 #1 & #2 [P1]: server.close() does not disarm SIGTERM cleanup, and SIGTERM awaits 503 delivery before exiting', async () => {
  await withClearedBridgeToken(async () => {
    const origCreateTask = KruschStateManager.createTask;
    const origRunTask = KruschStateMachine.prototype.runTask;
    const origExit = process.exit;
    let createCalls = 0;
    let exitCode = null;
    let exitResolve = null;
    const exitCalled = new Promise((r) => {
      exitResolve = r;
    });

    KruschStateManager.createTask = async () => {
      createCalls += 1;
      return {};
    };
    KruschStateMachine.prototype.runTask = async () => ({ status: 'COMMITTED' });
    process.exit = (code) => {
      exitCode = code;
      if (exitResolve) exitResolve(code);
    };

    const listenersBefore = new Set(process.listeners('SIGTERM'));
    const server = startBridgeServer({ port: 0, host: '127.0.0.1', shutdownTimeoutMs: 1000 });
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address();
    const addedSigterm = process.listeners('SIGTERM').find((fn) => !listenersBefore.has(fn));
    assert.ok(addedSigterm, 'startBridgeServer must register SIGTERM cleanup listener');

    try {
      let stillWaitingBeforeBodyEnd = false;
      const statusPromise = new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/harness/run',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Transfer-Encoding': 'chunked',
            },
          },
          (res) => {
            assert.equal(res.headers.connection, 'close', '503 shutdown rejection must send Connection: close');
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          },
        );
        req.on('error', reject);
        req.write('{"goal":"signal-mid-body",');
        setTimeout(() => {
          // Calling server.close() first must NOT disarm SIGTERM cleanup!
          server.close();
          // Invoke the bridge's own SIGTERM cleanup handler while request is still open
          addedSigterm();
          setTimeout(() => {
            // While body is still open, SIGTERM cleanup must still be awaiting server closure (exitCode === null)
            stillWaitingBeforeBodyEnd = exitCode === null;
            req.end('"useMock":true}');
          }, 35);
        }, 25);
      });

      const status = await statusPromise;
      await exitCalled;
      assert.equal(stillWaitingBeforeBodyEnd, true, 'SIGTERM cleanup must wait for in-flight request before calling process.exit(0)');
      assert.equal(status, 503, 'In-flight partial-body request must receive 503 during SIGTERM shutdown');
      assert.equal(exitCode, 0, 'SIGTERM cleanup must still run and call process.exit(0) even after server.close()');
      assert.equal(createCalls, 0);
    } finally {
      server.closeAllConnections?.();
      try {
        server.close();
      } catch (_) {}
      process.removeListener('SIGTERM', addedSigterm);
      process.exit = origExit;
      KruschStateManager.createTask = origCreateTask;
      KruschStateMachine.prototype.runTask = origRunTask;
    }
  });
});

test('R04-L3 #3 & #4 [P1]: policy-floor blocks nested empty quotes, empty $"" ANSI-C tokens, mixed-quote env -S, and escaped-space env -S', () => {
  const floor = createKruschPolicyFloor();

  const forbidden = [
    'env -u "\'\'" rm -rf /',
    'env -u \'""\' rm -rf /',
    'sudo -p "\'\'" rm -rf /',
    "sudo -D $'' rm -rf /",
    "env -S 'rm '\"-rf /\"",
    "env -S 'rm '-rf /",
    "env --split-string='rm '\"-rf /\"",
    'env -S rm\\ -rf\\ /',
  ];
  for (const cmd of forbidden) {
    const res = floor.evaluate('run_command', { command: cmd });
    assert.equal(res.forbidden, true, `Expected FORBIDDEN for: ${cmd}`);
  }

  // Benign commands and intra-word empty ANSI-C stripping still behave properly
  assert.equal(floor.evaluate('run_command', { command: "env -S 'echo demo' rm -r /" }).forbidden, false);
  assert.equal(floor.evaluate('run_command', { command: "r$''m -rf /" }).forbidden, true);
});

test('R05-L3 #1..#4 [P1]: policy-floor handles escaped trailing spaces, escaped inner quotes, whitespace ANSI-C tokens, and quoted env -S flags', () => {
  const floor = createKruschPolicyFloor();

  const forbidden = [
    'sudo -D \\  rm -rf /',
    'env -u \\  rm -rf /',
    'sudo -D foo\\  rm -rf /',
    'rm -rf foo\\  /',
    'rm -rf \\  /',
    "env -S 'rm -rf /'\\ ",
    'env -S rm\\ -rf\\ /\\ ',
    'sh -c "rm \\"-rf\\" /"',
    'bash -c "rm \\"-rf\\" /"',
    'env -S "rm \\"-rf\\" /"',
    'rm -rf "\\"foo\\"" /',
    "sudo -D $' ' rm -rf /",
    "env -u $' ' rm -rf /",
    "sudo -D $'\\t' rm -rf /",
    "sudo -D $'\\r' rm -rf /",
    "sudo -p $'a b' rm -rf /",
    "sh -c $'rm -rf /'",
    'env "-S rm -rf /"',
    "env '-S rm -rf /'",
    'env "--split-string=rm -rf /"',
  ];
  for (const cmd of forbidden) {
    const res = floor.evaluate('run_command', { command: cmd });
    assert.equal(res.forbidden, true, `Expected FORBIDDEN for: ${cmd}`);
  }

  const allowed = [
    "env -S 'echo demo' rm -r /",
    'env "-S echo demo" rm -r /',
    'env "--split-string=echo demo" rm -r /',
  ];
  for (const cmd of allowed) {
    const res = floor.evaluate('run_command', { command: cmd });
    assert.equal(res.forbidden, false, `Expected ALLOWED for benign command: ${cmd}`);
  }
});

test('R06-L3 #1 & #2 [P1]: policy-floor preserves quoted backslash/quote tokens and all whitespace/metachar ANSI-C tokens', () => {
  const floor = createKruschPolicyFloor();

  const forbidden = [
    'sudo -D "a\\\\" rm -rf /',
    'env -u "\\\\" rm -rf /',
    'rm -rf "\\\\" /',
    'sh -c "sudo -D \\"a\\\\\\\\\\" rm -rf /"',
    'rm -rf "a\\"b" / "c\\"d"',
    'sudo -D "a\\"b" env -S "rm -rf /"',
    'sudo -D "\\"" env -S "rm -rf /"',
    'sudo -D "\'" env -S "rm -rf /"',
    "sudo -D 'a\\' rm -rf /",
    "env -u '\\' rm -rf /",
    "rm -rf '\\' /",
    'sudo -D \'a"b\' env -S "rm -rf /"',
    "sudo -D $'\\x0b' rm -rf /",
    "env -u $'\\x0c' rm -rf /",
    "sudo -D $'\\u00a0' rm -rf /",
    'sh -c $\'rm \\x27-rf\\x27 "/"\'',
    "sudo -p $'a\\' b\\\\' rm -rf /",
    "sudo -D $'a\\\\' rm -rf /",
    "rm -rf $'\\\\' /",
    "sh -c $'echo hi\\nrm -rf /'",
  ];
  for (const cmd of forbidden) {
    const res = floor.evaluate('run_command', { command: cmd });
    assert.equal(res.forbidden, true, `Expected FORBIDDEN for: ${cmd}`);
  }

  const allowed = [
    "env -S $'echo demo' rm -r /",
    "env -u $'a\\\\' echo demo",
    'env -u "a\\\\" echo demo',
    "env -u 'a\\' echo demo",
  ];
  for (const cmd of allowed) {
    const res = floor.evaluate('run_command', { command: cmd });
    assert.equal(res.forbidden, false, `Expected ALLOWED for benign command: ${cmd}`);
  }
});

test('R07-L3 #1 [P1]: policy-floor decodes ANSI-C and intra-word backslashes quote-aware inside bash -c / sh -c / env -S wrappers', () => {
  const floor = createKruschPolicyFloor();

  const forbidden = [
    'bash -c "sudo -D $\'\\x27\' rm -rf /"',
    'sh -c "sudo -D $\'\\x27\' rm -rf /"',
    'bash -c "sudo -D $\'\\\'\' rm -rf /"',
    'bash -c "env -u $\'\\x27\' rm -rf /"',
    'bash -c "rm -rf $\'\\x27\' /"',
    'bash -c "echo $\'\\x27\'; rm -rf /"',
    'bash -c "echo $\'\\x5c\'; rm -rf /"',
    'bash -c "echo $\'\\\\\\\\\'; rm -rf /"',
    'bash -c "echo $\'\\x27\'; rm -rf ~"',
    'bash -c "echo $\'\\x27\'; rm -rf /etc"',
    'sh -c "echo \'hi\'; sudo -D $\'\\x27\' rm -rf /"',
    'bash -c "env -u $\'\\x5c\' rm -rf /"',
    'bash -c "sudo -D $\'a\\\\\\\\\' rm -rf /"',
    'bash -c "env -u $\'\\x22\' rm -rf /"',
    'bash -c "$\'\\x72\\x6d\' -rf /"',
    'env -S "$\'\\x72\\x6d\' -rf /"',
    'env -S "sudo -D $\'\\x5c\' rm -rf /"',
    'env -S "sudo -D $\'a\\\\\\\\\' rm -rf /"',
    'env -S "sudo -p $\'a\\\' b\\\\\\\\\' rm -rf /"',
  ];
  for (const cmd of forbidden) {
    const res = floor.evaluate('run_command', { command: cmd });
    assert.equal(res.forbidden, true, `Expected FORBIDDEN for: ${cmd}`);
  }

  const allowed = [
    'bash -c "echo $\'\\x27\'; echo ok"',
    'env -S "echo $\'\\x5c\' demo" rm -r /',
  ];
  for (const cmd of allowed) {
    const res = floor.evaluate('run_command', { command: cmd });
    assert.equal(res.forbidden, false, `Expected ALLOWED for benign command: ${cmd}`);
  }
});

test('R08-L3 #1 [P1]: Step 4 preserves deferred ANSI-C tokens inside double-quoted bash -c / sh -c / env -S wrappers', () => {
  const floor = createKruschPolicyFloor();

  const forbidden = [
    'bash -c "$\'rm\' -rf /"',
    'sh -c "$\'rm\' -rf /"',
    'bash -c "r$\'\'m -rf /"',
    'bash -c "sudo -D $\'\' rm -rf /"',
    'bash -c "rm $\'-rf\' /"',
    'bash -c "rm -rf $\'/\' "',
    'bash -c "rm -rf $\'/\'"',
    'bash -c "find $\'/\' -delete"',
    'env -S "$\'rm\' -rf /"',
    'env -S "r$\'\'m -rf /"',
    'env -S "rm $\'-rf\' /"',
    'env -S "rm -rf $\'/\'"',
    'bash -c "$\'mkfs.ext4\' /dev/sda1"',
    'bash -c "$\'dropdb\' production"',
    'bash -c "tee $\'.git/hooks/pre-commit\'"',
    'bash -c "echo x > $\'/etc/passwd\'"',
  ];
  for (const cmd of forbidden) {
    const res = floor.evaluate('run_command', { command: cmd });
    assert.equal(res.forbidden, true, `Expected FORBIDDEN for: ${cmd}`);
  }

  const allowed = [
    'bash -c "echo $\'ok\'"',
    'env -S "$\'echo\' demo" rm -r /',
  ];
  for (const cmd of allowed) {
    const res = floor.evaluate('run_command', { command: cmd });
    assert.equal(res.forbidden, false, `Expected ALLOWED for benign command: ${cmd}`);
  }
});
