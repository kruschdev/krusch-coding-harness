import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}

import crypto from 'node:crypto';
import {
  canonicalizePaths,
  KruschStateManager,
  KruschStateMachine,
  KruschTestRunner,
  KruschVerificationContract,
  KruschTools
} from '../../src/index.js';
import { enableEphemeralMode, disableEphemeralMode, isEphemeralMode, query } from '../../src/brain/pool.js';
import { computeVerifiedProgressBal } from '../../src/workflow/state-machine.js';
import { ModelDrivenContextManager } from '../../src/workflow/context-manager.js';
import { formatFirstMismatchFeedback } from '../../src/verify/assertion-feedback.js';

test('Phase 3: barrel exports & KruschStateManager.canonicalizePaths alias', () => {
  assert.equal(typeof canonicalizePaths, 'function');
  assert.equal(KruschStateManager.canonicalizePaths, canonicalizePaths);
  assert.equal(typeof KruschVerificationContract, 'function');
  assert.equal(typeof KruschVerificationContract.checkStrictCommand, 'function');
  const strict = KruschVerificationContract.checkStrictCommand('npm test', {
    strictCommandOnly: true,
    allowedCommand: 'npm test'
  });
  assert.equal(strict.allowed, true);
});

test('Phase 3: canonicalizePaths walks deepest existing ancestor under symlinks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-canon-'));
  try {
    const realRoot = path.join(tmp, 'real');
    const linkRoot = path.join(tmp, 'link');
    fs.mkdirSync(realRoot, { recursive: true });
    fs.symlinkSync(realRoot, linkRoot);
    const out = canonicalizePaths(linkRoot, path.join(linkRoot, 'a', 'b', 'c.js'));
    assert.equal(out.projectPath, fs.realpathSync(realRoot));
    assert.equal(out.filePath, 'a/b/c.js');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 3: computeVerifiedProgressBal requires strict boolean true', () => {
  const falseStr = computeVerifiedProgressBal({ strictPassed: 'false' });
  assert.equal(falseStr.verifiedDepth, 0);
  assert.equal(falseStr.balMin, 0);

  const falseSmoke = computeVerifiedProgressBal({ smokePassed: 'false' });
  assert.equal(falseSmoke.verifiedDepth, 0);

  const trueStrict = computeVerifiedProgressBal({ strictPassed: true });
  assert.equal(trueStrict.verifiedDepth, 1);
  assert.equal(trueStrict.balMin, 1);
});

test('Phase 3: KruschTestRunner.parseErrors merges chronologically and scopes stack frames', () => {
  const mixed = [
    'TypeError: first failure',
    '    at src/first.js:10:2',
    'not ok 1 - second failure',
    '  ---',
    '  failureType: testCodeFailure',
    '  name: AssertionError',
    '  error: second msg',
    '  location: "test/second.test.js:5:1"',
    '  ...'
  ].join('\n');
  const parsed = KruschTestRunner.parseErrors(mixed, '', { maxErrors: 10 });
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].type, 'TypeError');
  assert.match(parsed[0].message, /first failure/);
  assert.equal(parsed[0].file, 'src/first.js');
  assert.equal(parsed[1].type, 'AssertionError');

  const consec = [
    'TypeError: one',
    '    at a.js:1:1',
    'TypeError: two',
    '    at b.js:2:1'
  ].join('\n');
  const parsedConsec = KruschTestRunner.parseErrors(consec, '');
  assert.equal(parsedConsec.length, 2);
  assert.equal(parsedConsec[0].file, 'a.js');
  assert.equal(parsedConsec[1].file, 'b.js');
});

test('Phase 3: assertion-feedback suppresses case-insensitive .hidden_tests raw file leak', () => {
  const fb = formatFirstMismatchFeedback(
    {
      stdout: '',
      stderr: '',
      extractedErrors: [
        {
          type: 'AssertionError',
          message: 'hidden check failed at .HIDDEN_TESTS/a.js:42 and /tmp/krusch-staged-tree-1/.hidden_tests/secret.test.js:12',
          subtest: 'verify .Hidden_Tests/oracle.mjs:9',
          file: '.HIDDEN_TESTS/secret.test.js',
          line: 12
        }
      ]
    },
    { projectPath: os.tmpdir() }
  );
  assert.equal(fb.firstMismatch.file, null);
  assert.equal(fb.firstMismatch.line, null);
  assert.doesNotMatch(fb.firstMismatch.message, /\.HIDDEN_TESTS/i);
  assert.doesNotMatch(fb.firstMismatch.subtest, /\.HIDDEN_TESTS/i);
  assert.doesNotMatch(fb.formattedOutput, /\.HIDDEN_TESTS/i);
  assert.match(fb.firstMismatch.message, /\[redacted-protected-path\]/);

  // Fallback raw-output path also redacts .hidden_tests without false positives on non-segment names
  const fallback = formatFirstMismatchFeedback(
    {
      stdout: 'boom in .HIDDEN_TESTS/a.js:42; ok in src/my.hidden_tests_backup.js:3',
      stderr: '',
      exitCode: 1
    },
    { projectPath: os.tmpdir() }
  );
  assert.equal(fallback.hasStructuredMismatch, false);
  assert.doesNotMatch(fallback.formattedOutput, /\.HIDDEN_TESTS\/a\.js/i);
  assert.match(fallback.formattedOutput, /my\.hidden_tests_backup\.js:3/);
});

test('Phase 3: ModelDrivenContextManager strict bounds, surrogate-safe prune, non-saving rejection, and pruning gate', () => {
  const cm = new ModelDrivenContextManager({ tokenBudget: 10000, minKeepRecentBlocks: 2 });
  assert.equal('formatContextPromptSection' in cm, false);

  const msgs = [
    { role: 'user', content: 'goal' },
    { role: 'assistant', content: 'step 1', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'a'.repeat(119) + '😀' + 'z'.repeat(200) },
    { role: 'assistant', content: 'recent 1' },
    { role: 'user', content: 'recent 2' }
  ];

  // Out-of-range / null / reversed / string bounds rejected without mutating
  assert.equal(cm.applyCompaction(msgs, { mode: 'drop_messages', startBlock: 99, endBlock: 99 }).compacted, false);
  assert.equal(cm.applyCompaction(msgs, { mode: 'drop_messages', startBlock: null }).compacted, false);
  assert.equal(cm.applyCompaction(msgs, { mode: 'drop_messages', startBlock: '' }).compacted, false);
  assert.equal(cm.applyCompaction(msgs, { mode: 'drop_messages', startBlock: true }).compacted, false);
  assert.equal(cm.applyCompaction(msgs, { mode: 'drop_messages', startBlock: 2, endBlock: 1 }).compacted, false);
  assert.equal(msgs.length, 5);

  // Surrogate-safe pruning
  const pruneRes = cm.applyCompaction(msgs, {
    mode: 'prune_tool_outputs',
    startBlock: 1,
    endBlock: 1,
    maxToolChars: 120
  });
  assert.equal(pruneRes.compacted, true);
  assert.equal(cm.modelCompactions, 1);
  const prunedHead = msgs[2].content.split('\n')[0];
  assert.equal(prunedHead.length, 119);
  assert.equal(prunedHead.isWellFormed(), true);

  // No-op prune must NOT increment modelCompactions
  const noopPrune = cm.applyCompaction(msgs, {
    mode: 'prune_tool_outputs',
    startBlock: 1,
    endBlock: 1,
    maxToolChars: 500
  });
  assert.equal(noopPrune.compacted, false);
  assert.equal(cm.modelCompactions, 1);

  // Non-saving drop_messages rejected without mutation
  const tinyMsgs = [
    { role: 'user', content: 'goal' },
    { role: 'assistant', content: 'x' },
    { role: 'assistant', content: 'recent 1' },
    { role: 'user', content: 'recent 2' }
  ];
  const badDrop = cm.applyCompaction(tinyMsgs, { mode: 'drop_messages', startBlock: 1, endBlock: 1 });
  assert.equal(badDrop.compacted, false);
  assert.equal(badDrop.error, 'NO_TOKEN_SAVINGS');
  assert.equal(tinyMsgs[1].content, 'x');
});

test('Phase 3: SQLite read_file inspection handles 64-bit BigInts and rejects NUL in edit_file', async (t) => {
  if (!DatabaseSync) {
    t.skip('node:sqlite requires Node.js 22+');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-sqlite-'));
  try {
    const dbPath = path.join(tmp, 'big.sqlite');
    const setupDb = new DatabaseSync(dbPath);
    setupDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);');
    setupDb.prepare('INSERT INTO items (id, label) VALUES (?, ?)').run(9007199254740993n, 'big');
    setupDb.close();

    const tools = new KruschTools('task_test', tmp);
    const readRes = await tools.executeTool('read_file', { path: 'big.sqlite' });
    assert.equal(readRes.format, 'sqlite3');
    assert.equal(readRes.tables[0].rowCount, 1);
    assert.equal(readRes.tables[0].sampleRows[0].id, '9007199254740993');

    const nullEdit = await tools.executeTool(
      'edit_file',
      {
        path: 'a.txt',
        oldString: 'x',
        newString: 'y\0z'
      },
      { phase: 'IMPLEMENT' }
    );
    assert.match(nullEdit.error, /null bytes/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 3: KruschStateManager.recordEvent rejects JSONB normalized-key collisions', async () => {
  await assert.rejects(
    () => KruschStateManager.recordEvent('task_dummy', null, 'test_collision', { ab: 1, 'a\u0000b': 2 }),
    /JSONB_KEY_COLLISION/
  );
});

test('Round 2: canonicalizePaths resolves dangling symlinks and guards symlink cycles', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-dangling-'));
  try {
    const proj = path.join(tmp, 'proj');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(proj, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    // Dangling symlink escaping project root must throw traversal error
    const escapeLink = path.join(proj, 'escape.js');
    fs.symlinkSync(path.join(outside, 'nonexistent.js'), escapeLink);
    assert.throws(() => canonicalizePaths(proj, 'escape.js'), /traverses outside project root/);

    // Dangling symlink inside project root resolves to canonical internal target
    const internalDir = path.join(proj, 'real-dir');
    fs.mkdirSync(internalDir, { recursive: true });
    const internalLink = path.join(proj, 'inner-link');
    fs.symlinkSync(path.join(internalDir, 'missing-target.js'), internalLink);
    const resolved = canonicalizePaths(proj, 'inner-link');
    assert.equal(resolved.filePath, 'real-dir/missing-target.js');

    // Dangling intermediate directory symlink escaping root must throw traversal error
    const dirEscapeLink = path.join(proj, 'dir-escape');
    fs.symlinkSync(path.join(outside, 'missing-dir'), dirEscapeLink);
    assert.throws(() => canonicalizePaths(proj, 'dir-escape/new.js'), /traverses outside project root/);

    // Cyclic dangling symlink must fail with bounded hop cap
    const cycleA = path.join(proj, 'cycle-a');
    const cycleB = path.join(proj, 'cycle-b');
    fs.symlinkSync(cycleB, cycleA);
    fs.symlinkSync(cycleA, cycleB);
    assert.throws(() => canonicalizePaths(proj, 'cycle-a'), /too many levels of symbolic links/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round 2: stageDiff locks expired lease FOR UPDATE and guards krusch_blobs with SAVEPOINT', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-stage-sp-'));
  const wasEphemeral = isEphemeralMode();
  try {
    const queries = [];
    const expiredDate = new Date(Date.now() - 3600_000).toISOString();
    const futureDate = new Date(Date.now() + 3600_000).toISOString();

    const makeTxClient = ({
      existingRows = [{ id: 99, task_id: 'old_task', status: 'PENDING', lease_expires_at: expiredDate }],
      failBlob = false,
      insertConflict = false,
      winnerRows = [{ id: 200, task_id: 'winner_task', status: 'PENDING', lease_expires_at: futureDate }]
    } = {}) => {
      let aborted = false;
      const savepoints = [];
      let insertAttempted = false;
      return {
        async query(sql, params) {
          const text = String(sql).trim();
          queries.push({ sql: text, params });
          const spMatch = text.match(/^SAVEPOINT\s+(\w+)$/i);
          if (spMatch) {
            if (aborted) throw Object.assign(new Error('current transaction is aborted'), { code: '25P02' });
            savepoints.push({ name: spMatch[1], abortedAtStart: aborted });
            return { rows: [] };
          }
          const rbMatch = text.match(/^ROLLBACK TO SAVEPOINT\s+(\w+)$/i);
          if (rbMatch) {
            const idx = savepoints.findLastIndex((s) => s.name === rbMatch[1]);
            if (idx === -1) throw new Error(`savepoint "${rbMatch[1]}" does not exist`);
            aborted = savepoints[idx].abortedAtStart;
            savepoints.length = idx + 1;
            return { rows: [] };
          }
          const relMatch = text.match(/^RELEASE SAVEPOINT\s+(\w+)$/i);
          if (relMatch) {
            if (aborted) throw Object.assign(new Error('current transaction is aborted'), { code: '25P02' });
            const idx = savepoints.findLastIndex((s) => s.name === relMatch[1]);
            if (idx === -1) throw new Error(`savepoint "${relMatch[1]}" does not exist`);
            savepoints.splice(idx);
            return { rows: [] };
          }
          if (aborted) {
            throw Object.assign(
              new Error('current transaction is aborted, commands ignored until end of transaction block'),
              { code: '25P02' }
            );
          }
          if (text.includes('FROM krusch_staged_diffs') && text.includes('FOR UPDATE')) {
            return { rows: existingRows };
          }
          if (insertAttempted && text.includes('FROM krusch_staged_diffs') && text.includes('LIMIT 1')) {
            return { rows: winnerRows };
          }
          if (text.includes('INSERT INTO krusch_staged_diffs')) {
            insertAttempted = true;
            if (insertConflict) {
              aborted = true;
              throw Object.assign(
                new Error('duplicate key value violates unique constraint "idx_krusch_staged_diffs_project_file_active"'),
                { code: '23505', constraint: 'idx_krusch_staged_diffs_project_file_active' }
              );
            }
            return { rows: [{ id: 100, task_id: 'new_task', file_path: 'a.js', status: 'PENDING' }] };
          }
          if (failBlob && text.includes('INSERT INTO krusch_blobs')) {
            aborted = true;
            throw new Error('relation "krusch_blobs" does not exist');
          }
          return { rows: [] };
        }
      };
    };

    // Success path: FOR UPDATE + SAVEPOINT + RELEASE SAVEPOINT
    const okRow = await KruschStateManager.stageDiff('new_task', {
      filePath: 'a.js',
      originalContent: 'old',
      stagedContent: 'new',
      diffPatch: 'patch',
      projectPath: tmp,
      client: makeTxClient()
    });
    assert.equal(okRow.id, 100);
    assert.ok(queries.some((q) => q.sql.includes('FOR UPDATE')));
    assert.ok(queries.some((q) => q.sql === 'SAVEPOINT krusch_blobs_sp'));
    assert.ok(queries.some((q) => q.sql === 'RELEASE SAVEPOINT krusch_blobs_sp'));

    // Blob failure path on transaction-aware mock: ROLLBACK TO SAVEPOINT recovers cleanly from aborted state
    queries.length = 0;
    const origWarn = console.warn;
    console.warn = () => {};
    let fallbackRow;
    try {
      fallbackRow = await KruschStateManager.stageDiff('new_task', {
        filePath: 'a.js',
        originalContent: 'old',
        stagedContent: 'new',
        diffPatch: 'patch',
        projectPath: tmp,
        client: makeTxClient({ failBlob: true })
      });
    } finally {
      console.warn = origWarn;
    }
    assert.equal(fallbackRow.id, 100);
    assert.ok(queries.some((q) => q.sql === 'SAVEPOINT krusch_blobs_sp'));
    assert.ok(queries.some((q) => q.sql === 'ROLLBACK TO SAVEPOINT krusch_blobs_sp'));
    assert.ok(queries.some((q) => q.sql === 'RELEASE SAVEPOINT krusch_blobs_sp'));

    // Same-task restage while APPLYING or APPLIED must throw CONCURRENCY_LEASE_CONFLICT
    for (const status of ['APPLYING', 'APPLIED']) {
      await assert.rejects(
        () =>
          KruschStateManager.stageDiff('same_task', {
            filePath: 'a.js',
            originalContent: 'old',
            stagedContent: 'new',
            diffPatch: 'patch',
            projectPath: tmp,
            client: makeTxClient({
              existingRows: [{ id: 55, task_id: 'same_task', status, lease_expires_at: futureDate }]
            })
          }),
        new RegExp(`CONCURRENCY_LEASE_CONFLICT.*${status}`, 'i')
      );
    }

    // Concurrent first-acquisition 23505 maps to CONCURRENCY_LEASE_CONFLICT with winning lease row metadata
    queries.length = 0;
    let caught23505 = null;
    try {
      await KruschStateManager.stageDiff('loser_task', {
        filePath: 'a.js',
        originalContent: 'old',
        stagedContent: 'new',
        diffPatch: 'patch',
        projectPath: tmp,
        client: makeTxClient({ existingRows: [], insertConflict: true })
      });
    } catch (err) {
      caught23505 = err;
    }
    assert.ok(caught23505, 'expected CONCURRENCY_LEASE_CONFLICT on 23505');
    assert.match(caught23505.message, /CONCURRENCY_LEASE_CONFLICT.*winner_task/);
    assert.equal(caught23505.leaseConflictEvent?.taskId, 'loser_task');
    assert.equal(caught23505.leaseConflictEvent?.payload?.conflictTaskId, 'winner_task');
    assert.equal(caught23505.leaseConflictEvent?.payload?.concurrentInsert, true);
    assert.ok(queries.some((q) => q.sql === 'SAVEPOINT krusch_stage_insert_sp'));
    assert.ok(queries.some((q) => q.sql === 'ROLLBACK TO SAVEPOINT krusch_stage_insert_sp'));

    // Real transaction rollback persists lease_conflict event in krusch_events AFTER rollback
    enableEphemeralMode();
    const t1 = await KruschStateManager.createTask({ goal: 'holder', projectPath: tmp, phase: 'IMPLEMENT' });
    const t2 = await KruschStateManager.createTask({ goal: 'contender', projectPath: tmp, phase: 'IMPLEMENT' });
    await KruschStateManager.stageDiff(t1.id, {
      filePath: 'shared.js',
      originalContent: 'a',
      stagedContent: 'b',
      diffPatch: 'p',
      projectPath: tmp
    });
    await assert.rejects(
      () =>
        KruschStateManager.stageDiff(t2.id, {
          filePath: 'shared.js',
          originalContent: 'a',
          stagedContent: 'c',
          diffPatch: 'p',
          projectPath: tmp
        }),
      /CONCURRENCY_LEASE_CONFLICT/
    );
    const evRes = await query(
      `SELECT event_type, payload FROM krusch_events WHERE task_id = $1 AND event_type = 'lease_conflict'`,
      [t2.id]
    );
    assert.equal(evRes.rows.length, 1);
    assert.equal(evRes.rows[0].payload.conflictTaskId, t1.id);
    assert.equal(evRes.rows[0].payload.filePath, 'shared.js');
  } finally {
    if (!wasEphemeral) disableEphemeralMode();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round 2: parseErrors collects all, sorts by source offset, then deduplicates before maxErrors truncation', () => {
  const output = [
    'TypeError: alpha boom',
    '    at src/a.js:1:1',
    'TypeError: alpha boom',
    '    at src/a.js:1:1',
    'TypeError: beta boom',
    '    at src/b.js:2:1',
    'not ok 1 - tap fail',
    '  ---',
    '  failureType: testCodeFailure',
    '  name: TypeError',
    '  error: gamma boom',
    '  location: "src/c.js:3:1"',
    '  ...'
  ].join('\n');

  const parsed = KruschTestRunner.parseErrors(output, '', { maxErrors: 2 });
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].file, 'src/a.js');
  assert.equal(parsed[1].file, 'src/b.js');
  assert.match(parsed[0].message, /alpha boom/);
  assert.match(parsed[1].message, /beta boom/);
});

test('Round 2: SQLite read_file converts safe bigints to Number, unsafe bigints to string, and limits to 25 tables', async (t) => {
  if (!DatabaseSync) {
    t.skip('node:sqlite requires Node.js 22+');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-sqlite-r2-'));
  try {
    const dbPath = path.join(tmp, 'many.sqlite');
    const setupDb = new DatabaseSync(dbPath);
    for (let i = 1; i <= 30; i += 1) {
      const name = `t_${String(i).padStart(2, '0')}`;
      setupDb.exec(`CREATE TABLE ${name} (id INTEGER PRIMARY KEY, small_val INTEGER, big_val INTEGER);`);
    }
    setupDb
      .prepare('INSERT INTO t_01 (id, small_val, big_val) VALUES (?, ?, ?)')
      .run(1n, 42n, 9007199254740993n);
    setupDb.close();

    const tools = new KruschTools('task_test', tmp);
    const readRes = await tools.executeTool('read_file', { path: 'many.sqlite' });
    assert.equal(readRes.format, 'sqlite3');
    assert.equal(readRes.tables.length, 25);
    assert.equal(readRes.tables[0].table, 't_01');
    assert.equal(readRes.tables[24].table, 't_25');
    assert.strictEqual(readRes.tables[0].sampleRows[0].small_val, 42);
    assert.strictEqual(readRes.tables[0].sampleRows[0].big_val, '9007199254740993');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round 2: prune_tool_outputs skips individual messages when pruned string plus trailer is not shorter', () => {
  const cm = new ModelDrivenContextManager({ tokenBudget: 10000, minKeepRecentBlocks: 2 });
  const slightlyOver = 'x'.repeat(130); // cap=120 + trailer (~46 chars) = 166 > 130
  const veryLong = 'y'.repeat(1000);
  const msgs = [
    { role: 'user', content: 'goal' },
    {
      role: 'assistant',
      content: 'calls',
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
        { id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{}' } }
      ]
    },
    { role: 'tool', tool_call_id: 'c1', content: slightlyOver },
    { role: 'tool', tool_call_id: 'c2', content: veryLong },
    { role: 'assistant', content: 'recent 1' },
    { role: 'user', content: 'recent 2' }
  ];

  const res = cm.applyCompaction(msgs, {
    mode: 'prune_tool_outputs',
    startBlock: 1,
    endBlock: 1,
    maxToolChars: 120
  });
  assert.equal(res.compacted, true);
  assert.equal(res.prunedToolMessages, 1);
  assert.equal(msgs[2].content, slightlyOver);
  assert.ok(msgs[3].content.length < veryLong.length);
  assert.match(msgs[3].content, /model-pruned/);
});

test('Astra R2: empty file "" hash is distinct from absent file null across stage, apply drift, and checkpoint restore', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-empty-hash-'));
  const wasEphemeral = isEphemeralMode();
  const emptySha = crypto.createHash('sha256').update('').digest('hex');
  try {
    enableEphemeralMode();
    fs.writeFileSync(path.join(tmp, 'empty.txt'), '', 'utf8');

    const task = await KruschStateManager.createTask({
      goal: 'empty vs null hash',
      projectPath: tmp,
      phase: 'IMPLEMENT'
    });
    const stagedEmpty = await KruschStateManager.stageDiff(task.id, {
      filePath: 'empty.txt',
      originalContent: '',
      stagedContent: 'filled\n',
      diffPatch: 'fill empty',
      projectPath: tmp
    });
    assert.equal(stagedEmpty.original_sha256, emptySha);

    const stagedNew = await KruschStateManager.stageDiff(task.id, {
      filePath: 'new.txt',
      originalContent: null,
      stagedContent: 'created\n',
      diffPatch: 'create new',
      projectPath: tmp
    });
    assert.equal(stagedNew.original_sha256, null);

    // Drift detection distinguishes deleted empty file (disk=null != sha256(''))
    // and unexpectedly existing empty file (disk=sha256('') != null)
    await KruschStateManager.updateTask(task.id, { phase: 'VERIFY' });
    await KruschStateManager.recordVerificationRun(task.id, {
      command: 'true',
      exitCode: 0,
      stdout: '',
      stderr: '',
      passed: true,
      durationMs: 1
    });
    await KruschStateManager.updateTask(task.id, { phase: 'APPROVAL_GATE' });

    fs.unlinkSync(path.join(tmp, 'empty.txt'));
    await assert.rejects(
      () => KruschStateManager.applyDiffBatch(task.id, [stagedEmpty.id], tmp),
      (err) => err.code === 'WORKING_TREE_DRIFT_DETECTED'
    );

    fs.writeFileSync(path.join(tmp, 'new.txt'), '', 'utf8');
    await assert.rejects(
      () => KruschStateManager.applyDiffBatch(task.id, [stagedNew.id], tmp),
      (err) => err.code === 'WORKING_TREE_DRIFT_DETECTED'
    );

    // Checkpoint restore with verifyOriginals=true rejects missing empty file
    const sm = new KruschStateMachine({ autoApprove: true, useMock: true });
    await assert.rejects(
      () =>
        sm.runTask({
          goal: 'missing empty file drift',
          projectPath: tmp,
          maxTurns: 1,
          checkpointResume: {
            checkpoint: {
              checkpointId: 'cp-empty-drift',
              fromPhase: 'PLAN',
              toPhase: 'IMPLEMENT',
              turnNumber: 1,
              messagesSnapshot: [],
              stagedDiffsSnapshot: [
                {
                  filePath: 'gone-empty.txt',
                  originalContent: '',
                  stagedContent: 'x\n'
                }
              ]
            }
          }
        }),
      /CHECKPOINT_WORKSPACE_DRIFT/
    );

    // Legacy snapshot omitting originalSha256 with originalContent='' absent on disk normalizes to null ONLY when verifyOriginals=false
    const resLegacy = await sm.runTask({
      goal: 'legacy absent empty snapshot',
      projectPath: tmp,
      maxTurns: 1,
      checkpointResume: {
        verifyWorkspaceMatchesOriginals: false,
        checkpoint: {
          checkpointId: 'cp-legacy-empty',
          fromPhase: 'PLAN',
          toPhase: 'IMPLEMENT',
          turnNumber: 1,
          messagesSnapshot: [],
          stagedDiffsSnapshot: [
            {
              filePath: 'legacy-new.txt',
              originalContent: '',
              stagedContent: 'hi\n'
            }
          ]
        }
      }
    });
    const restoredLegacy = await KruschStateManager.getPendingDiffs(resLegacy.taskId);
    const legacyRow = restoredLegacy.find((d) => d.file_path === 'legacy-new.txt');
    if (legacyRow) {
      assert.equal(legacyRow.original_content, null);
      assert.equal(legacyRow.original_sha256, null);
    } else {
      const allLegacy = await KruschStateManager.getAllDiffs(resLegacy.taskId);
      const row = allLegacy.find((d) => d.file_path === 'legacy-new.txt');
      assert.ok(row, 'expected restored legacy-new.txt diff row');
      assert.equal(row.original_content, null);
      assert.equal(row.original_sha256, null);
    }
  } finally {
    if (!wasEphemeral) disableEphemeralMode();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Astra R2: parseErrors does not steal preceding diagnostic frames and dedupes on full normalized message', () => {
  const stealOutput = [
    'TypeError: one',
    '    at foo (a.js:1:2)',
    'Error: two'
  ].join('\n');
  const stealParsed = KruschTestRunner.parseErrors(stealOutput, '');
  assert.equal(stealParsed.length, 2);
  assert.equal(stealParsed[0].file, 'a.js');
  assert.equal(stealParsed[0].line, 1);
  assert.equal(stealParsed[1].file, null);
  assert.equal(stealParsed[1].line, null);

  // Leading frame with no preceding diagnostic is still attached backward
  const leadingFrame = [
    '    at test/pre.test.js:7:3',
    'AssertionError: expected 1 to equal 2'
  ].join('\n');
  const leadingParsed = KruschTestRunner.parseErrors(leadingFrame, '');
  assert.equal(leadingParsed.length, 1);
  assert.equal(leadingParsed[0].file, 'test/pre.test.js');
  assert.equal(leadingParsed[0].line, 7);

  // >80-char shared prefix with distinct suffixes must NOT be collapsed into one error
  const sharedPrefix = 'x'.repeat(90);
  const longErrors = [
    `TypeError: ${sharedPrefix} ALPHA`,
    '    at src/long.js:10:1',
    `TypeError: ${sharedPrefix} BETA`,
    '    at src/long.js:10:1',
    `TypeError: ${sharedPrefix} ALPHA`,
    '    at src/long.js:10:1'
  ].join('\n');
  const longParsed = KruschTestRunner.parseErrors(longErrors, '');
  assert.equal(longParsed.length, 2);
  assert.match(longParsed[0].message, /ALPHA$/);
  assert.match(longParsed[1].message, /BETA$/);
});

test('Astra R2: SQLite read_file rowCountTruncated boundary at 100000 vs 100001 rows', async (t) => {
  if (!DatabaseSync) {
    t.skip('node:sqlite requires Node.js 22+');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-sqlite-bound-'));
  try {
    const dbPath = path.join(tmp, 'boundary.sqlite');
    const setupDb = new DatabaseSync(dbPath);
    setupDb.exec('CREATE TABLE exact_100k (id INTEGER PRIMARY KEY);');
    setupDb.exec('CREATE TABLE over_100k (id INTEGER PRIMARY KEY);');
    setupDb.exec('BEGIN;');
    const insExact = setupDb.prepare('INSERT INTO exact_100k (id) VALUES (?)');
    const insOver = setupDb.prepare('INSERT INTO over_100k (id) VALUES (?)');
    for (let i = 1; i <= 100000; i += 1) {
      insExact.run(i);
      insOver.run(i);
    }
    insOver.run(100001);
    setupDb.exec('COMMIT;');
    setupDb.close();

    const tools = new KruschTools('task_test', tmp);
    const readRes = await tools.executeTool('read_file', { path: 'boundary.sqlite' });
    const exactTable = readRes.tables.find((t) => t.table === 'exact_100k');
    const overTable = readRes.tables.find((t) => t.table === 'over_100k');
    assert.ok(exactTable);
    assert.ok(overTable);
    assert.equal(exactTable.rowCount, 100000);
    assert.equal(exactTable.rowCountTruncated, undefined);
    assert.equal(overTable.rowCount, 100000);
    assert.equal(overTable.rowCountTruncated, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
