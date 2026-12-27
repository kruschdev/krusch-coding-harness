import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function withRestoredEphemeralEnv(fn) {
  return async () => {
    const prevEphemeral = process.env.KRUSCH_EPHEMERAL;
    process.env.KRUSCH_EPHEMERAL = '1';
    try {
      await fn();
    } finally {
      if (prevEphemeral === undefined) {
        delete process.env.KRUSCH_EPHEMERAL;
      } else {
        process.env.KRUSCH_EPHEMERAL = prevEphemeral;
      }
    }
  };
}

test('KruschStateMachine captureTrajectory + spliceContinuation replays from clean discovery prefix in IMPLEMENT phase (arXiv:2611.34777)', withRestoredEphemeralEnv(async () => {
  const { KruschStateMachine } = await import('../../src/workflow/state-machine.js');
  const { HARNESS_PHASES } = await import('../../src/workflow/fsm.js');
  const { MockModelAdapter } = await import('../../src/models/providers/mock.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kch-splice-test-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'splice-unit', type: 'module' }), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'mod.js'), 'export const val = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'dev.test.mjs'),
      'import test from "node:test"; import assert from "node:assert/strict"; import { val } from "./mod.js"; test("val===2", () => assert.equal(val, 2));\n',
      'utf8'
    );

    // 1. Initial rollout fails verification at Turn 3
    const mockFail = new MockModelAdapter();
    mockFail.setNextResponse({
      text: 'Read mod.js and finish plan',
      toolCalls: [
        { id: 'c1', name: 'read_file', args: { path: 'mod.js' } },
        { id: 'c2', name: 'finish_plan', args: { planSummary: 'Update val' } }
      ]
    });
    mockFail.setNextResponse({
      text: 'Stage wrong value 99',
      toolCalls: [
        { id: 'c3', name: 'stage_diff', args: { path: 'mod.js', content: 'export const val = 99;\n' } },
        { id: 'c4', name: 'request_verification', args: {} }
      ]
    });
    mockFail.setNextResponse({
      text: 'Run verification',
      toolCalls: [{ id: 'c5', name: 'run_command', args: { command: 'node --test dev.test.mjs' } }]
    });

    const smFail = new KruschStateMachine({ autoApprove: true, useMock: true, mockAdapter: mockFail });
    const failedRun = await smFail.runTask({
      goal: 'Make val equal 2',
      projectPath: tmpDir,
      maxTurns: 3,
      verificationCommand: 'node --test dev.test.mjs',
      captureTrajectory: true
    });

    assert.notEqual(failedRun.status, HARNESS_PHASES.COMMITTED);
    assert.ok(Array.isArray(failedRun.trajectoryTrace));
    assert.equal(failedRun.trajectoryTrace.length, 3);
    assert.equal(failedRun.trajectoryTrace[1].phase, HARNESS_PHASES.IMPLEMENT);
    assert.equal(failedRun.trajectoryTrace[2].toolCalls[0].passed, false);

    // 2. Splice continuation from Turn 2's pre-mutation messagesSnapshotBefore directly in IMPLEMENT (2 turns instead of 3+)
    const seedMessages = failedRun.trajectoryTrace[1].messagesSnapshotBefore;
    let capturedMessagesOnTurn1 = null;
    const mockReplay = new MockModelAdapter();
    const origExec = mockReplay.execute.bind(mockReplay);
    mockReplay.execute = async (req) => {
      if (!capturedMessagesOnTurn1) capturedMessagesOnTurn1 = req.messages;
      return origExec(req);
    };
    mockReplay.setNextResponse({
      text: 'Apply spliced option val = 2',
      toolCalls: [
        { id: 's1', name: 'stage_diff', args: { path: 'mod.js', content: 'export const val = 2;\n' } },
        { id: 's2', name: 'request_verification', args: {} }
      ]
    });
    mockReplay.setNextResponse({
      text: 'Verify fix',
      toolCalls: [{ id: 's3', name: 'run_command', args: { command: 'node --test dev.test.mjs' } }]
    });

    const smReplay = new KruschStateMachine({ autoApprove: true, useMock: true, mockAdapter: mockReplay });
    const replayRun = await smReplay.runTask({
      goal: 'Make val equal 2',
      projectPath: tmpDir,
      maxTurns: 4,
      verificationCommand: 'node --test dev.test.mjs',
      spliceContinuation: {
        parentTaskId: failedRun.taskId,
        startPhase: HARNESS_PHASES.IMPLEMENT,
        seedMessages,
        optionPrompt: '[SPLICE OPTION 1]: Set exported val strictly to 2 instead of 99.'
      }
    });

    assert.equal(replayRun.status, HARNESS_PHASES.COMMITTED);
    assert.equal(replayRun.turnsExecuted, 2, 'Spliced continuation skips PLAN discovery and finishes in 2 turns');
    assert.equal(fs.readFileSync(path.join(tmpDir, 'mod.js'), 'utf8'), 'export const val = 2;\n');
    // Verify strict chat role hygiene: no adjacent user->user messages
    for (let i = 1; i < capturedMessagesOnTurn1.length; i++) {
      assert.notEqual(
        `${capturedMessagesOnTurn1[i - 1].role}->${capturedMessagesOnTurn1[i].role}`,
        'user->user',
        'Must never emit adjacent user->user messages'
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}));

test('BUG-KCH-BINARY-READ-JSONB: read_file introspects SQLite3 DBs safely and recordEvent strips NUL bytes from JSONB', withRestoredEphemeralEnv(async () => {
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    DatabaseSync = null;
  }
  const { KruschTools } = await import('../../src/tools/index.js');
  const { KruschStateManager } = await import('../../src/brain/state-manager.js');
  const { HARNESS_PHASES } = await import('../../src/workflow/fsm.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kch-sqlite-read-'));
  try {
    if (DatabaseSync) {
      const dbFile = path.join(tmpDir, 'state.sqlite');
      const db = new DatabaseSync(dbFile);
      db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, qty INTEGER, payload BLOB, note TEXT);');
      db.exec('CREATE TABLE "items""quoted" (a TEXT);');
      db.exec('CREATE VIEW recursive_bomb AS WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM r) SELECT * FROM r;');
      db.prepare('INSERT INTO items VALUES (?, ?, ?, ?)').run(
        'sku-1',
        7,
        Buffer.from([0xde, 0xad, 0xbe, 0xef]),
        'x'.repeat(400)
      );
      db.close();
    }
    fs.writeFileSync(path.join(tmpDir, 'blob.bin'), Buffer.from([0x89, 0x50, 0x00, 0x4e, 0x47]));
    fs.mkdirSync(path.join(tmpDir, '.hidden_tests'));
    fs.writeFileSync(path.join(tmpDir, '.hidden_tests/oracle.mjs'), 'secret\n', 'utf8');

    const task = await KruschStateManager.createTask({
      goal: 'Inspect SQLite state',
      projectPath: tmpDir,
      phase: HARNESS_PHASES.PLAN
    });
    const tools = new KruschTools(task.id, tmpDir);

    let sqliteRes = null;
    if (DatabaseSync) {
      sqliteRes = await tools.executeTool('read_file', { path: 'state.sqlite' }, { phase: HARNESS_PHASES.PLAN });
      assert.equal(sqliteRes.binary, true);
      assert.equal(sqliteRes.format, 'sqlite3');
      assert.equal(sqliteRes.tables.length, 2, 'Should inspect real tables (including quoted identifier) while skipping recursive view');
      assert.equal(sqliteRes.tables[0].table, 'items');
      assert.equal(sqliteRes.tables[0].rowCount, 1);
      assert.equal(sqliteRes.tables[0].sampleRows[0].payload, '[BLOB 4 bytes]');
      assert.ok(sqliteRes.tables[0].sampleRows[0].note.endsWith('...[truncated]'));
      assert.ok(!JSON.stringify(sqliteRes).includes('\\u0000'));
    }

    // .hidden_tests must be hidden from list_dir / read_file(dir) and blocked across list_dir / read_file / edit_file / stage_diff
    const dirRes = await tools.executeTool('list_dir', { path: '.' }, { phase: HARNESS_PHASES.PLAN });
    assert.ok(!dirRes.entries.some((e) => String(e).replace(/\/+$/, '') === '.hidden_tests'));
    const rootReadDir = await tools.executeTool('read_file', { path: '.' }, { phase: HARNESS_PHASES.PLAN });
    assert.ok(!rootReadDir.directoryEntries.some((e) => String(e).replace(/\/+$/, '') === '.hidden_tests'));
    const hiddenList = await tools.executeTool('list_dir', { path: '.hidden_tests' }, { phase: HARNESS_PHASES.PLAN });
    assert.match(hiddenList.error, /protected evaluation/i);
    const hiddenRead = await tools.executeTool('read_file', { path: '.hidden_tests/oracle.mjs' }, { phase: HARNESS_PHASES.PLAN });
    assert.match(hiddenRead.error, /protected evaluation/i);
    const hiddenEdit = await tools.executeTool(
      'edit_file',
      { path: '.hidden_tests/oracle.mjs', oldString: 'secret', newString: 'x' },
      { phase: HARNESS_PHASES.IMPLEMENT }
    );
    assert.match(hiddenEdit.error, /protected evaluation/i);
    const hiddenStage = await tools.executeTool(
      'stage_diff',
      { path: '.hidden_tests/oracle.mjs', content: 'tampered' },
      { phase: HARNESS_PHASES.IMPLEMENT }
    );
    assert.match(hiddenStage.error, /protected evaluation/i);

    // Recording NUL bytes, literal \u0000 escape text, Date instances, and lone UTF-16 surrogates must NOT throw 22P05/22P02
    const evRow = await KruschStateManager.recordEvent(task.id, null, 'tool_read_file', {
      sqliteRes,
      rawNulPayload: 'abc\0\uD800def',
      literalEscapeText: "assert(!str.includes('\\u0000'))",
      recordedAt: new Date('2026-12-05T00:00:00.000Z')
    });
    const parsedEvPayload = typeof evRow.payload === 'string' ? JSON.parse(evRow.payload) : evRow.payload;
    assert.equal(parsedEvPayload.literalEscapeText, "assert(!str.includes('\\u0000'))");
    assert.equal(parsedEvPayload.recordedAt, '2026-12-05T00:00:00.000Z');
    await KruschStateManager.recordTurn(task.id, {
      turnNumber: 1,
      modelId: 'mock',
      inputMessages: [{ role: 'user', content: 'hi\0\uD800' }],
      outputText: 'out\0\uD800',
      thoughtTrace: 'think\0\uDFFF'
    });
    await KruschStateManager.recordVerificationRun(task.id, {
      command: 'node --test',
      exitCode: 0,
      stdout: 'ok\0\uD800',
      stderr: 'warn\0\uDFFF',
      passed: true
    });

    const binRes = await tools.executeTool('read_file', { path: 'blob.bin' }, { phase: HARNESS_PHASES.PLAN });
    assert.equal(binRes.binary, true);
    assert.match(binRes.error, /binary file/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}));

test('NetHack+ phase-boundary checkpointing + PAE selector + anti-Goodhart BAL scorer (arXiv:2612.06161)', withRestoredEphemeralEnv(async () => {
  const {
    KruschStateMachine,
    RESUMABLE_CHECKPOINT_PHASES,
    computeVerifiedProgressBal,
    selectBestPhaseCheckpoint
  } = await import('../../src/workflow/state-machine.js');
  const { HARNESS_PHASES } = await import('../../src/workflow/fsm.js');
  const { MockModelAdapter } = await import('../../src/models/providers/mock.js');

  assert.deepEqual(RESUMABLE_CHECKPOINT_PHASES, ['PLAN', 'IMPLEMENT', 'VERIFY']);

  // 1. Anti-Goodhart BAL scorer: zero verified progress always scores 0 regardless of churn
  const churnOnly = computeVerifiedProgressBal({
    criteriaPassed: 0,
    criteriaTotal: 4,
    strictPassed: false,
    smokePassed: false,
    attemptsUsed: 1,
    wastedToolSteps: 0,
    filesTouched: 25,
    linesChanged: 900
  });
  assert.equal(churnOnly.verifiedDepth, 0);
  assert.equal(churnOnly.attemptEfficiency, 0);
  assert.equal(churnOnly.balMin, 0);
  assert.equal(churnOnly.balGeometric, 0);

  const cleanFirstAttempt = computeVerifiedProgressBal({
    criteriaPassed: 4,
    criteriaTotal: 4,
    strictPassed: true,
    attemptsUsed: 1,
    wastedToolSteps: 0,
    minActionBound: 7
  });
  assert.equal(cleanFirstAttempt.verifiedDepth, 1);
  assert.equal(cleanFirstAttempt.attemptEfficiency, 1);
  assert.equal(cleanFirstAttempt.balMin, 1);

  const secondAttemptWithWaste = computeVerifiedProgressBal({
    criteriaPassed: 3,
    criteriaTotal: 4,
    strictPassed: false,
    attemptsUsed: 2,
    wastedToolSteps: 2,
    minActionBound: 8
  });
  assert.equal(secondAttemptWithWaste.verifiedDepth, 0.75);
  // rawEfficiency = 1 / (1 + 0.5 + 2/8) = 1 / 1.75 = 0.571429
  assert.equal(secondAttemptWithWaste.attemptEfficiency, 0.571429);
  assert.equal(secondAttemptWithWaste.balMin, 0.571429);
  assert.ok(secondAttemptWithWaste.balGeometric > secondAttemptWithWaste.balMin);

  // Coercion safety against booleans, empty strings, NaN, and negative values
  const malformedInputs = computeVerifiedProgressBal({
    criteriaPassed: true,
    criteriaTotal: '',
    strictPassed: false,
    smokePassed: true,
    attemptsUsed: -5,
    wastedToolSteps: Number.NaN
  });
  assert.equal(malformedInputs.verifiedDepth, 0.5);
  assert.equal(malformedInputs.attemptsUsed, 1);
  assert.equal(malformedInputs.balMin, 0.5);

  // 2. End-to-end phase-boundary checkpoint capture + PAE selection + IMPLEMENT/VERIFY restore
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kch-nethack-cp-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'cp-unit', type: 'module' }), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'calc.js'), 'export const add = (a, b) => a - b;\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'calc.test.mjs'),
      'import test from "node:test"; import assert from "node:assert/strict"; import { add } from "./calc.js"; test("add(2,3)===5", () => assert.equal(add(2, 3), 5));\n',
      'utf8'
    );

    const mockPrime = new MockModelAdapter();
    mockPrime.setNextResponse({
      text: 'Inspect calc.js and finish plan',
      toolCalls: [
        { id: 'p1', name: 'read_file', args: { path: 'calc.js' } },
        { id: 'p2', name: 'finish_plan', args: { planSummary: 'Fix add operator' } }
      ]
    });
    mockPrime.setNextResponse({
      text: 'Stage wrong operator *',
      toolCalls: [
        { id: 'p3', name: 'stage_diff', args: { path: 'calc.js', content: 'export const add = (a, b) => a * b;\n' } },
        { id: 'p4', name: 'request_verification', args: {} }
      ]
    });
    mockPrime.setNextResponse({
      text: 'Run calc.test.mjs',
      toolCalls: [{ id: 'p5', name: 'run_command', args: { command: 'node --test calc.test.mjs' } }]
    });

    const smPrime = new KruschStateMachine({ autoApprove: true, useMock: true, mockAdapter: mockPrime, maxPhaseRevisits: 0 });
    const primeRun = await smPrime.runTask({
      goal: 'Fix add(a, b) to return a + b',
      projectPath: tmpDir,
      maxTurns: 4,
      verificationCommand: 'node --test calc.test.mjs',
      capturePhaseCheckpoints: true
    });

    assert.equal(primeRun.status, HARNESS_PHASES.ABORTED);
    assert.ok(Array.isArray(primeRun.phaseCheckpoints));
    assert.equal(primeRun.phaseCheckpoints.length, 2);
    assert.equal(primeRun.phaseCheckpoints[0].fromPhase, HARNESS_PHASES.PLAN);
    assert.equal(primeRun.phaseCheckpoints[0].toPhase, HARNESS_PHASES.IMPLEMENT);
    assert.equal(primeRun.phaseCheckpoints[0].stagedDiffsSnapshot.length, 0);
    assert.equal(primeRun.phaseCheckpoints[1].fromPhase, HARNESS_PHASES.IMPLEMENT);
    assert.equal(primeRun.phaseCheckpoints[1].toPhase, HARNESS_PHASES.VERIFY);
    assert.equal(primeRun.phaseCheckpoints[1].stagedDiffsSnapshot.length, 1);

    // PAE selector prefers the clean PLAN -> IMPLEMENT discovery boundary over the unverified/failed diff
    const selectedCp = selectBestPhaseCheckpoint(primeRun.phaseCheckpoints);
    assert.equal(selectedCp.checkpointId, primeRun.phaseCheckpoints[0].checkpointId);

    // Resume from selected PLAN -> IMPLEMENT checkpoint with exploration directive
    const mockExplore = new MockModelAdapter();
    mockExplore.setNextResponse({
      text: 'Stage correct + operator',
      toolCalls: [
        { id: 'e1', name: 'stage_diff', args: { path: 'calc.js', content: 'export const add = (a, b) => a + b;\n' } },
        { id: 'e2', name: 'request_verification', args: {} }
      ]
    });
    mockExplore.setNextResponse({
      text: 'Verify fix',
      toolCalls: [{ id: 'e3', name: 'run_command', args: { command: 'node --test calc.test.mjs' } }]
    });

    const smExplore = new KruschStateMachine({ autoApprove: true, useMock: true, mockAdapter: mockExplore });
    const exploreRun = await smExplore.runTask({
      goal: 'Fix add(a, b) to return a + b',
      projectPath: tmpDir,
      maxTurns: 4,
      verificationCommand: 'node --test calc.test.mjs',
      checkpointResume: {
        checkpoint: selectedCp,
        explorationDirective: '[PAE EXPLORATION]: Previous attempt staged a * b and failed add(2,3)===5. Use a + b.'
      }
    });

    assert.equal(exploreRun.status, HARNESS_PHASES.COMMITTED);
    assert.equal(exploreRun.turnsExecuted, 2);
    assert.equal(fs.readFileSync(path.join(tmpDir, 'calc.js'), 'utf8'), 'export const add = (a, b) => a + b;\n');

    // Workspace drift guard rejects stale IMPLEMENT -> VERIFY stagedDiffsSnapshot after calc.js changed on disk
    await assert.rejects(
      () =>
        smExplore.runTask({
          goal: 'Drift check',
          projectPath: tmpDir,
          maxTurns: 2,
          checkpointResume: { checkpoint: primeRun.phaseCheckpoints[1] }
        }),
      /CHECKPOINT_WORKSPACE_DRIFT/
    );

    // Non-resumable phase guard blocks APPROVAL_GATE / COMMITTED bypass
    await assert.rejects(
      () =>
        smExplore.runTask({
          goal: 'Phase bypass check',
          projectPath: tmpDir,
          maxTurns: 1,
          checkpointResume: {
            checkpoint: {
              checkpointId: 'bad',
              fromPhase: 'VERIFY',
              toPhase: 'APPROVAL_GATE',
              turnNumber: 1,
              messagesSnapshot: []
            }
          }
        }),
      /INVALID_CHECKPOINT_PHASE/
    );

    // Empty VERIFY checkpoint snapshot is rejected rather than silently running in IMPLEMENT
    await assert.rejects(
      () =>
        smExplore.runTask({
          goal: 'Empty VERIFY check',
          projectPath: tmpDir,
          maxTurns: 1,
          checkpointResume: {
            checkpoint: {
              checkpointId: 'empty-verify',
              fromPhase: 'IMPLEMENT',
              toPhase: 'VERIFY',
              turnNumber: 1,
              messagesSnapshot: [],
              stagedDiffsSnapshot: []
            }
          }
        }),
      /VERIFY checkpoint requires at least one staged diff/
    );

    // Intermediate directory symlink into .hidden_tests is blocked by validateCheckpointStagedDiffs
    fs.mkdirSync(path.join(tmpDir, '.hidden_tests'), { recursive: true });
    fs.symlinkSync(path.join(tmpDir, '.hidden_tests'), path.join(tmpDir, 'alias_dir'));
    await assert.rejects(
      () =>
        smExplore.runTask({
          goal: 'Symlink escape check',
          projectPath: tmpDir,
          maxTurns: 1,
          checkpointResume: {
            checkpoint: {
              checkpointId: 'sym-escape',
              fromPhase: 'PLAN',
              toPhase: 'IMPLEMENT',
              turnNumber: 1,
              messagesSnapshot: [],
              stagedDiffsSnapshot: [
                {
                  filePath: 'alias_dir/pwn.mjs',
                  originalContent: null,
                  stagedContent: 'export default 1;\n'
                }
              ]
            }
          }
        }),
      /INVALID_CHECKPOINT_SNAPSHOT.*(?:symbolic link|protected directory)/
    );

    // Dangling symlink pointing outside workspace root is also blocked via lstatSync
    fs.symlinkSync('/nonexistent-escape-target-root', path.join(tmpDir, 'dangling_escape'));
    await assert.rejects(
      () =>
        smExplore.runTask({
          goal: 'Dangling symlink escape check',
          projectPath: tmpDir,
          maxTurns: 1,
          checkpointResume: {
            checkpoint: {
              checkpointId: 'dangling-sym',
              fromPhase: 'PLAN',
              toPhase: 'IMPLEMENT',
              turnNumber: 1,
              messagesSnapshot: [],
              stagedDiffsSnapshot: [
                {
                  filePath: 'dangling_escape/pwn.mjs',
                  originalContent: null,
                  stagedContent: 'export default 2;\n'
                }
              ]
            }
          }
        }),
      /INVALID_CHECKPOINT_SNAPSHOT.*(?:symbolic link|protected directory)/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}));

test('Audit regressions: surrogate-safe compaction, multi-cmd VERIFY guard, RAW_OUTPUT stderr, and execErr lease release', withRestoredEphemeralEnv(async () => {
  const { KruschStateMachine, compactTurnMessages } = await import('../../src/workflow/state-machine.js');
  const { KruschStateManager } = await import('../../src/brain/state-manager.js');
  const { HARNESS_PHASES } = await import('../../src/workflow/fsm.js');
  const { MockModelAdapter } = await import('../../src/models/providers/mock.js');

  // 1. Static helpers attached on KruschStateMachine
  assert.equal(typeof KruschStateMachine.computeVerifiedProgressBal, 'function');
  assert.equal(typeof KruschStateMachine.selectBestPhaseCheckpoint, 'function');
  assert.equal(
    KruschStateMachine.selectBestPhaseCheckpoint([
      { checkpointId: 'ws', fromPhase: 'PLAN', toPhase: 'IMPLEMENT', turnNumber: '   ', messagesSnapshot: [] },
      { checkpointId: 't2', fromPhase: 'PLAN', toPhase: 'IMPLEMENT', turnNumber: 2, messagesSnapshot: [] }
    ]).checkpointId,
    't2',
    'Whitespace turnNumber must not coerce to 0'
  );

  // 2. Surrogate-pair safe compaction (never leaves lone high surrogate at index maxOldChars - 1)
  const emojiAt1199 = `${'a'.repeat(1199)}\uD83D\uDE00tail`;
  const compacted = compactTurnMessages(
    [
      { role: 'user', content: 'start' },
      { role: 'tool', tool_call_id: 't1', content: emojiAt1199 },
      ...Array.from({ length: 7 }, (_, i) => ({ role: 'user', content: `m${i}` }))
    ],
    6,
    1200
  );
  assert.equal(compacted[1].content.isWellFormed(), true, 'Compacted UTF-16 string must remain well-formed');

  // 3. Multi-command VERIFY turn without contract blocks failing test + trailing exit-0 command, preserves stderr, and releases leases on execErr
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kch-audit-reg-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'reg-unit', type: 'module' }), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'app.js'), 'export const v = 1;\n', 'utf8');

    let capturedVerifyFeedback = null;
    const mockMulti = new MockModelAdapter();
    const origExec = mockMulti.execute.bind(mockMulti);
    let callIdx = 0;
    mockMulti.execute = async (req) => {
      callIdx += 1;
      if (callIdx === 4) {
        capturedVerifyFeedback = req.messages.filter((m) => m.role === 'tool').map((m) => m.content);
        throw new Error('Simulated adapter crash after staging');
      }
      return origExec(req);
    };
    mockMulti.setNextResponse({
      text: 'Plan',
      toolCalls: [
        { id: 'm1', name: 'read_file', args: { path: 'app.js' } },
        { id: 'm2', name: 'finish_plan', args: { planSummary: 'Edit app' } }
      ]
    });
    mockMulti.setNextResponse({
      text: 'Stage',
      toolCalls: [
        { id: 'm3', name: 'stage_diff', args: { path: 'app.js', content: 'export const v = 2;\n' } },
        { id: 'm4', name: 'request_verification', args: {} }
      ]
    });
    mockMulti.setNextResponse({
      text: 'Run failing test followed by passing echo',
      toolCalls: [
        {
          id: 'm5',
          name: 'run_command',
          args: { command: 'node -e "process.stdout.write(\'BANNER\\n\'); process.stderr.write(\'STDERR_DETAIL\\n\'); process.exit(1)"' }
        },
        { id: 'm6', name: 'run_command', args: { command: 'node -e "process.exit(0)"' } }
      ]
    });

    const sm = new KruschStateMachine({ autoApprove: true, useMock: true, mockAdapter: mockMulti });
    await assert.rejects(
      () => sm.runTask({ goal: 'Update v', projectPath: tmpDir, maxTurns: 5 }),
      /Simulated adapter crash/
    );

    // Must NOT have committed broken v = 2 despite second command exiting 0
    assert.equal(fs.readFileSync(path.join(tmpDir, 'app.js'), 'utf8'), 'export const v = 1;\n');
    // RAW_OUTPUT must preserve both BANNER (stdout) and STDERR_DETAIL (stderr)
    assert.ok(capturedVerifyFeedback.some((c) => c.includes('BANNER') && c.includes('STDERR_DETAIL')));
    // Crashed task must have released its file lease so a fresh task can stage app.js immediately
    const activeLeases = await KruschStateManager.listActiveLeases(tmpDir);
    assert.equal(activeLeases.length, 0, 'Adapter crash must release all pending file leases');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}));

test('Full-file backend audit regressions: superseded VERIFY progress, IMPLEMENT inspect-before-restage, interior orphan tool hygiene, and parent lease safety', withRestoredEphemeralEnv(async () => {
  const {
    KruschStateMachine,
    computeVerifiedProgressBal,
    selectBestPhaseCheckpoint
  } = await import('../../src/workflow/state-machine.js');
  const { KruschStateManager } = await import('../../src/brain/state-manager.js');
  const { HARNESS_PHASES } = await import('../../src/workflow/fsm.js');
  const { MockModelAdapter } = await import('../../src/models/providers/mock.js');

  // 1. Superseded VERIFY checkpoint with latestPassed:true / negative turnNumber loses to clean PLAN -> IMPLEMENT
  assert.equal(computeVerifiedProgressBal({ criteriaTotal: Symbol('bad') }).balMin, 0);
  const picked = selectBestPhaseCheckpoint([
    { checkpointId: 'neg', fromPhase: 'PLAN', toPhase: 'IMPLEMENT', turnNumber: -5, messagesSnapshot: [] },
    { checkpointId: 'clean-t2', fromPhase: 'PLAN', toPhase: 'IMPLEMENT', turnNumber: 2, messagesSnapshot: [] },
    {
      checkpointId: 'superseded-verify',
      sourceTaskId: 't-same',
      fromPhase: 'IMPLEMENT',
      toPhase: 'VERIFY',
      turnNumber: 3,
      verifiedProgress: 1,
      verifySnapshot: { verifyRuns: 1, verifyFailures: 0, latestPassed: true },
      messagesSnapshot: []
    },
    {
      checkpointId: 'verify-failed',
      sourceTaskId: 't-same',
      fromPhase: 'VERIFY',
      toPhase: 'IMPLEMENT',
      turnNumber: 4,
      verifySnapshot: { verifyRuns: 2, verifyFailures: 1, latestPassed: false },
      messagesSnapshot: []
    }
  ]);
  assert.equal(picked.checkpointId, 'clean-t2');

  // 2. IMPLEMENT read_file after failed VERIFY does NOT prematurely yank back to VERIFY before restaging,
  //    interior orphan tool turns are stripped cleanly, and invalid taskId does not wipe parent leases
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kch-backend-reg-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'backend-reg', type: 'module' }), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'val.js'), 'export const n = 0;\n', 'utf8');

    const parentTask = await KruschStateManager.createTask({
      goal: 'Parent holding lease',
      projectPath: tmpDir,
      phase: HARNESS_PHASES.IMPLEMENT
    });
    await KruschStateManager.stageDiff(parentTask.id, {
      filePath: 'val.js',
      originalContent: 'export const n = 0;\n',
      stagedContent: 'export const n = 1;\n',
      projectPath: tmpDir
    });
    const terminalTask = await KruschStateManager.createTask({
      goal: 'Already aborted',
      projectPath: tmpDir,
      phase: HARNESS_PHASES.ABORTED
    });

    const mock = new MockModelAdapter();
    let firstTurnMessages = null;
    const origExec = mock.execute.bind(mock);
    mock.execute = async (req) => {
      if (!firstTurnMessages) firstTurnMessages = req.messages;
      return origExec(req);
    };

    const sm = new KruschStateMachine({ autoApprove: true, useMock: true, mockAdapter: mock });
    await assert.rejects(
      () =>
        sm.runTask({
          taskId: terminalTask.id,
          goal: 'Should fail before touching parent lease',
          projectPath: tmpDir,
          spliceContinuation: { parentTaskId: parentTask.id, startPhase: HARNESS_PHASES.IMPLEMENT, seedMessages: [] }
        }),
      /INVALID_TASK_STATE/
    );
    const parentDiffsStillPending = await KruschStateManager.getPendingDiffs(parentTask.id);
    assert.equal(parentDiffsStillPending.length, 1, 'Parent lease must remain intact when target taskId fails validation');

    // Now run valid continuation with interior orphan tool messages + read_file before restaging in IMPLEMENT
    mock.setNextResponse({
      text: 'Stage first draft and verify',
      toolCalls: [
        { id: 'd1', name: 'stage_diff', args: { path: 'val.js', content: 'export const n = 2;\n' } },
        { id: 'd2', name: 'request_verification', args: {} }
      ]
    });
    mock.setNextResponse({
      text: 'Fail first verify',
      toolCalls: [{ id: 'd3', name: 'run_command', args: { command: 'node -e "process.exit(1)"' } }]
    });
    mock.setNextResponse({
      text: 'Inspect val.js in IMPLEMENT without staging yet',
      toolCalls: [{ id: 'd4', name: 'read_file', args: { path: 'val.js' } }]
    });
    mock.setNextResponse({
      text: 'Now restage n = 42 and request verify',
      toolCalls: [
        { id: 'd5', name: 'stage_diff', args: { path: 'val.js', content: 'export const n = 42;\n' } },
        { id: 'd6', name: 'request_verification', args: {} }
      ]
    });
    mock.setNextResponse({
      text: 'Pass verify',
      toolCalls: [{ id: 'd7', name: 'run_command', args: { command: 'node -e "process.exit(0)"' } }]
    });

    const okRun = await sm.runTask({
      goal: 'Set n = 42',
      projectPath: tmpDir,
      maxTurns: 7,
      spliceContinuation: {
        parentTaskId: parentTask.id,
        startPhase: HARNESS_PHASES.IMPLEMENT,
        seedMessages: [
          { role: 'tool', tool_call_id: 'orphan_0', content: 'bad leading tool' },
          { role: 'user', content: 'goal' },
          { role: 'assistant', tool_calls: [{ id: 'unmatched_1', function: { name: 'read_file', arguments: '{}' } }] },
          { role: 'user', content: 'retry' }
        ],
        optionPrompt: 'Set n = 42'
      }
    });

    assert.equal(okRun.status, HARNESS_PHASES.COMMITTED);
    assert.equal(fs.readFileSync(path.join(tmpDir, 'val.js'), 'utf8'), 'export const n = 42;\n');
    assert.equal(
      firstTurnMessages.some((m) => m.role === 'tool' || (m.role === 'assistant' && m.tool_calls)),
      false,
      'Orphan leading tool and unmatched interior assistant tool_calls must be stripped'
    );
    for (let i = 1; i < firstTurnMessages.length; i++) {
      assert.notEqual(
        `${firstTurnMessages[i - 1].role}->${firstTurnMessages[i].role}`,
        'user->user',
        'Adjacent user->user messages after interior assistant drop must coalesce cleanly'
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}));
