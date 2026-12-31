import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  cleanOrphanedTempFiles,
  atomicWriteFile,
  KruschStateManager
} from '../../src/brain/state-manager.js';
import { KruschSymbolIndexer } from '../../src/brain/ast-indexer.js';
import { generateUnifiedDiff, computeLCS } from '../../src/utils/diff-patch.js';
import { getPglite, enableEphemeralMode, disableEphemeralMode, isEphemeralMode, pool, query } from '../../src/brain/pool.js';

test('R01-L1 #4: cleanOrphanedTempFiles never deletes unrelated user files and honors ownedTempNames', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-tmp-'));
  try {
    const target = path.join(tmp, 'a.js');
    fs.writeFileSync(target, 'export const a = 1;\n', 'utf8');

    const unrelatedNotes = path.join(tmp, '.a.js.krusch-notes-tmp-backup');
    const unrelatedShort = path.join(tmp, '.a.js.krusch-tmp-backup');
    const otherTaskTemp = path.join(tmp, '.a.js.krusch-tmp-11111-aaaa');
    const ownedTemp = path.join(tmp, '.a.js.krusch-tmp-22222-bbbb');
    const atomicRollbackTemp = path.join(tmp, '.a.js.krusch-atomic-tmp-33333-deadbeef');

    for (const f of [unrelatedNotes, unrelatedShort, otherTaskTemp, ownedTemp, atomicRollbackTemp]) {
      fs.writeFileSync(f, 'data', 'utf8');
    }

    // With explicit journaled ownedTempNames, ONLY explicitly owned files are removed (no pattern fallback)
    cleanOrphanedTempFiles(target, fs, { ownedTempNames: [path.basename(ownedTemp)] });
    assert.equal(fs.existsSync(ownedTemp), false);
    assert.equal(fs.existsSync(atomicRollbackTemp), true, 'unowned atomic rollback temp must remain when ownership set is present');
    assert.equal(fs.existsSync(otherTaskTemp), true, 'unowned temp file must remain untouched');
    assert.equal(fs.existsSync(unrelatedNotes), true, 'unrelated notes backup must remain untouched');
    assert.equal(fs.existsSync(unrelatedShort), true, 'unrelated short tmp file must remain untouched');

    // Explicitly listing a rollback temp filename in ownedTempNames removes it
    cleanOrphanedTempFiles(target, fs, { ownedTempNames: [path.basename(atomicRollbackTemp)] });
    assert.equal(fs.existsSync(atomicRollbackTemp), false);

    // Legacy fallback (no ownedTempNames) cleans strict timestamp+hex grammar but still skips unrelated files
    cleanOrphanedTempFiles(target, fs);
    assert.equal(fs.existsSync(otherTaskTemp), false);
    assert.equal(fs.existsSync(unrelatedNotes), true);
    assert.equal(fs.existsSync(unrelatedShort), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R01-L1 #6: sanitizePgJsonb uses Object.create(null) to preserve __proto__/constructor/prototype keys', async () => {
  const wasEphemeral = isEphemeralMode();
  try {
    enableEphemeralMode();
    const task = await KruschStateManager.createTask({
      goal: 'JSONB null-proto keys',
      projectPath: os.tmpdir(),
      phase: 'PLAN'
    });
    const payload = JSON.parse('{"__proto__":{"safe":true},"constructor":"ctor-val","prototype":"proto-val","ok":1}');
    await KruschStateManager.recordEvent(task.id, null, 'jsonb_proto_test', payload);

    const res = await query(
      `SELECT payload FROM krusch_events WHERE task_id = $1 AND event_type = 'jsonb_proto_test'`,
      [task.id]
    );
    assert.equal(res.rows.length, 1);
    const stored = res.rows[0].payload;
    assert.equal(stored.constructor, 'ctor-val');
    assert.equal(stored.prototype, 'proto-val');
    assert.equal(stored.ok, 1);
    assert.equal(Object.hasOwn(stored, '__proto__'), true);
    assert.deepEqual(stored['__proto__'], { safe: true });

    // Existing collision guard must still trigger
    await assert.rejects(
      () => KruschStateManager.recordEvent(task.id, null, 'jsonb_collision', { ab: 1, 'a\u0000b': 2 }),
      /JSONB_KEY_COLLISION/
    );
  } finally {
    await pool.end();
    if (!wasEphemeral) disableEphemeralMode();
  }
});

test('R01-L1 #18: atomicWriteFile preserves existing file permissions', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-mode-'));
  try {
    const scriptFile = path.join(tmp, 'run.sh');
    fs.writeFileSync(scriptFile, '#!/bin/sh\necho old\n', 'utf8');
    fs.chmodSync(scriptFile, 0o755);

    atomicWriteFile(scriptFile, '#!/bin/sh\necho new\n');
    const modeAfter = fs.statSync(scriptFile).mode & 0o7777;
    assert.equal(modeAfter, 0o755);
    assert.equal(fs.readFileSync(scriptFile, 'utf8'), '#!/bin/sh\necho new\n');

    const privateFile = path.join(tmp, 'secret.txt');
    fs.writeFileSync(privateFile, 'v1\n', 'utf8');
    fs.chmodSync(privateFile, 0o600);
    atomicWriteFile(privateFile, 'v2\n');
    assert.equal(fs.statSync(privateFile).mode & 0o7777, 0o600);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R01-L1 #21: getPglite caches async initialization promise across concurrent cold starts', async () => {
  const wasEphemeral = isEphemeralMode();
  try {
    await pool.end();
    enableEphemeralMode();
    const [db1, db2, db3] = await Promise.all([getPglite(), getPglite(), getPglite()]);
    assert.equal(db1, db2);
    assert.equal(db2, db3);
    const migRes = await db1.query('SELECT COUNT(*)::int AS cnt FROM krusch_schema_migrations');
    assert.ok(migRes.rows[0].cnt >= 11);
  } finally {
    await pool.end();
    if (!wasEphemeral) disableEphemeralMode();
  }
});

test('R01-L1 #26: AST indexer avoids double-join, ignores local consts, captures single-line callees, and returns null on 0-match query', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-ast-'));
  const prevCwd = process.cwd();
  try {
    const subDir = path.join(tmp, 'subproj');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(
      path.join(subDir, 'sample.js'),
      [
        'export function helper() { return 42; }',
        'export function caller() {',
        '  const localVal = 1;',
        '  let anotherLocal = 2;',
        '  return helper() + localVal + anotherLocal;',
        '}',
        'export const singleLine = () => helper();',
        ''
      ].join('\n'),
      'utf8'
    );

    process.chdir(tmp);
    const discovered = KruschSymbolIndexer.discoverSourceFiles('./subproj', 50);
    assert.equal(discovered.length, 1);
    assert.equal(path.isAbsolute(discovered[0]), true);
    assert.equal(path.relative(path.resolve('./subproj'), discovered[0]), 'sample.js');

    const symbols = KruschSymbolIndexer.extractSymbolsFromFile(discovered[0], 'sample.js', subDir);
    const names = symbols.map((s) => s.symbol_name);
    assert.ok(names.includes('helper'));
    assert.ok(names.includes('caller'));
    assert.ok(names.includes('singleLine'));
    assert.equal(names.includes('localVal'), false, 'local const must not be indexed');
    assert.equal(names.includes('anotherLocal'), false, 'local let must not be indexed');

    // caller() must see helper() despite local const/let inside its body
    const callerBlast = KruschSymbolIndexer.analyzeBlastRadius(subDir, 'caller');
    assert.equal(callerBlast.targetSymbol?.symbol_name, 'caller');
    assert.ok(callerBlast.outboundCallees.some((c) => c.symbol_name === 'helper'));

    // singleLine() must see helper() on its declaration line
    const singleBlast = KruschSymbolIndexer.analyzeBlastRadius(subDir, 'singleLine');
    assert.equal(singleBlast.targetSymbol?.symbol_name, 'singleLine');
    assert.ok(singleBlast.outboundCallees.some((c) => c.symbol_name === 'helper'));

    // 0-match query must return targetSymbol: null and empty lists
    const missingBlast = KruschSymbolIndexer.analyzeBlastRadius(subDir, 'doesNotExistAnywhereXYZ');
    assert.equal(missingBlast.targetSymbol, null);
    assert.deepEqual(missingBlast.inboundCallers, []);
    assert.deepEqual(missingBlast.outboundCallees, []);
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R01-L1 #27: diff-patch preserves EOF newlines, distinguishes null vs empty string, and guards huge LCS', () => {
  // 1. Toggle trailing newline on otherwise identical line
  const dropNewline = generateUnifiedDiff('f.txt', 'hello\n', 'hello');
  assert.match(dropNewline, /@@ -1,1 \+1,1 @@/);
  assert.match(dropNewline, /-hello\n\+hello\n\\ No newline at end of file\n/);

  const addNewline = generateUnifiedDiff('f.txt', 'hello', 'hello\n');
  assert.match(addNewline, /-hello\n\\ No newline at end of file\n\+hello\n/);

  // 2. Absent (null) vs empty existing ("")
  const createEmpty = generateUnifiedDiff('empty.txt', null, '');
  assert.match(createEmpty, /new file mode 100644/);
  assert.match(createEmpty, /--- \/dev\/null/);

  const deleteEmpty = generateUnifiedDiff('empty.txt', '', null);
  assert.match(deleteEmpty, /deleted file mode 100644/);
  assert.match(deleteEmpty, /\+\+\+ \/dev\/null/);

  const fillEmpty = generateUnifiedDiff('empty.txt', '', 'line1\n');
  assert.match(fillEmpty, /--- a\/empty\.txt/);
  assert.match(fillEmpty, /\+\+\+ b\/empty\.txt/);
  assert.match(fillEmpty, /@@ -0,0 \+1,1 @@/);

  // 3. Large divergent arrays hit bounded LCS fallback without OOM
  const aLarge = Array.from({ length: 2500 }, (_, i) => `old_${i}`);
  const bLarge = Array.from({ length: 2500 }, (_, i) => `new_${i}`);
  const t0 = Date.now();
  const edits = computeLCS(aLarge, bLarge);
  assert.equal(edits.length, 5000);
  assert.equal(edits.filter((e) => e.type === 'delete').length, 2500);
  assert.equal(edits.filter((e) => e.type === 'add').length, 2500);
  assert.ok(Date.now() - t0 < 2000, 'bounded LCS fallback must finish rapidly');

  // Verify unused crypto import isn't an issue (sha256 sanity)
  assert.equal(crypto.createHash('sha256').update('').digest('hex').length, 64);
});

test('R01-L1 #22: db/migrate.js uses pg_advisory_lock and pg_advisory_unlock around migration check/apply', () => {
  const migrateSrc = fs.readFileSync(path.resolve('db/migrate.js'), 'utf8');
  assert.match(migrateSrc, /pg_advisory_lock\(\$1,\s*\$2\)/);
  assert.match(migrateSrc, /pg_advisory_unlock\(\$1,\s*\$2\)/);
  assert.ok(
    migrateSrc.indexOf('pg_advisory_lock') < migrateSrc.indexOf('SELECT version FROM krusch_schema_migrations'),
    'advisory lock must be acquired before reading applied versions'
  );
  assert.ok(
    migrateSrc.indexOf('finally') < migrateSrc.indexOf('pg_advisory_unlock'),
    'advisory lock must be released in finally'
  );
});
