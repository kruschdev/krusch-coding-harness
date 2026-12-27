import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  canonicalizePaths,
  KruschStateManager,
  KruschTestRunner,
  KruschVerificationContract,
  KruschTools
} from '../../src/index.js';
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
          message: 'hidden check failed',
          file: '.HIDDEN_TESTS/secret.test.js',
          line: 12
        }
      ]
    },
    { projectPath: os.tmpdir() }
  );
  assert.equal(fb.firstMismatch.file, null);
  assert.equal(fb.firstMismatch.line, null);
  assert.doesNotMatch(fb.formattedOutput, /\.HIDDEN_TESTS/i);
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

test('Phase 3: SQLite read_file inspection handles 64-bit BigInts and rejects NUL in edit_file', async () => {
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
  try {
    const queries = [];
    const expiredDate = new Date(Date.now() - 3600_000).toISOString();
    const makeClient = (failBlob) => ({
      async query(sql, params) {
        queries.push({ sql: String(sql).trim(), params });
        if (sql.includes('FROM krusch_staged_diffs') && sql.includes('FOR UPDATE')) {
          return {
            rows: [{ id: 99, task_id: 'old_task', status: 'PENDING', lease_expires_at: expiredDate }]
          };
        }
        if (sql.includes('INSERT INTO krusch_staged_diffs')) {
          return { rows: [{ id: 100, task_id: 'new_task', file_path: 'a.js', status: 'PENDING' }] };
        }
        if (failBlob && sql.includes('INSERT INTO krusch_blobs')) {
          throw new Error('relation "krusch_blobs" does not exist');
        }
        return { rows: [] };
      }
    });

    // Success path: FOR UPDATE + SAVEPOINT + RELEASE SAVEPOINT
    const okRow = await KruschStateManager.stageDiff('new_task', {
      filePath: 'a.js',
      originalContent: 'old',
      stagedContent: 'new',
      diffPatch: 'patch',
      projectPath: tmp,
      client: makeClient(false)
    });
    assert.equal(okRow.id, 100);
    assert.ok(queries.some((q) => q.sql.includes('FOR UPDATE')));
    assert.ok(queries.some((q) => q.sql === 'SAVEPOINT krusch_blobs_sp'));
    assert.ok(queries.some((q) => q.sql === 'RELEASE SAVEPOINT krusch_blobs_sp'));

    // Blob failure path: ROLLBACK TO SAVEPOINT krusch_blobs_sp & still returns staged row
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
        client: makeClient(true)
      });
    } finally {
      console.warn = origWarn;
    }
    assert.equal(fallbackRow.id, 100);
    assert.ok(queries.some((q) => q.sql === 'SAVEPOINT krusch_blobs_sp'));
    assert.ok(queries.some((q) => q.sql === 'ROLLBACK TO SAVEPOINT krusch_blobs_sp'));
    assert.ok(queries.some((q) => q.sql === 'RELEASE SAVEPOINT krusch_blobs_sp'));
  } finally {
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

test('Round 2: SQLite read_file converts safe bigints to Number, unsafe bigints to string, and limits to 25 tables', async () => {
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
