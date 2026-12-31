import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  cleanOrphanedTempFiles,
  canonicalizePaths,
  KruschStateManager
} from '../../src/brain/state-manager.js';
import { KruschSymbolIndexer } from '../../src/brain/ast-indexer.js';
import { KruschTelemetry } from '../../src/brain/telemetry.js';
import { generateUnifiedDiff } from '../../src/utils/diff-patch.js';
import { enableEphemeralMode, disableEphemeralMode, isEphemeralMode, pool } from '../../src/brain/pool.js';

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

function applyPatchWithGit(oldContent, newContent, contextLines = 3, fileName = 'file.txt') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-gitpatch-'));
  try {
    const filePath = path.join(tmp, fileName);
    const patchPath = path.join(tmp, 'change.patch');
    if (oldContent !== null && oldContent !== undefined) {
      fs.writeFileSync(filePath, oldContent, 'utf8');
    }
    const patch = generateUnifiedDiff(fileName, oldContent, newContent, contextLines);
    fs.writeFileSync(patchPath, patch, 'utf8');
    execFileSync('git', ['init', '-q'], { cwd: tmp });
    const applyArgs = contextLines === 0 ? ['apply', '--unidiff-zero'] : ['apply'];
    execFileSync('git', [...applyArgs, '--check', patchPath], { cwd: tmp });
    execFileSync('git', [...applyArgs, patchPath], { cwd: tmp });
    if (newContent === null || newContent === undefined) {
      assert.equal(fs.existsSync(filePath), false);
    } else {
      assert.equal(fs.readFileSync(filePath, 'utf8'), newContent);
    }
    return patch;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('R02-L1 #2: cleanOrphanedTempFiles enforces strict timestamp+hex regex and never pattern-deletes when ownership set is present', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-tmpclean-'));
  try {
    const target = path.join(tmp, 'a.js');
    fs.writeFileSync(target, 'export const a = 1;\n', 'utf8');

    const ownedTemp = path.join(tmp, '.a.js.krusch-tmp-1700000000000-0123abcd');
    const otherAtomicRollback = path.join(tmp, '.a.js.krusch-atomic-tmp-1700000000001-deadbeef');
    const nonHexSuffix = path.join(tmp, '.a.js.krusch-tmp-1700000000002-ZZZZ');
    const wordTimestamp = path.join(tmp, '.a.js.krusch-tmp-backup-1234');
    const wordRollback = path.join(tmp, '.a.js.krusch-atomic-tmp-keep-1234');
    const exactLegacy = path.join(tmp, '.a.js.krusch-tmp-1700000000003-a1b2c3d4');

    for (const f of [ownedTemp, otherAtomicRollback, nonHexSuffix, wordTimestamp, wordRollback, exactLegacy]) {
      fs.writeFileSync(f, 'x', 'utf8');
    }

    // With ownership set present, ONLY ownedTemp may be unlinked
    cleanOrphanedTempFiles(target, fs, { ownedTempNames: [path.basename(ownedTemp)] });
    assert.equal(fs.existsSync(ownedTemp), false);
    assert.equal(fs.existsSync(otherAtomicRollback), true, 'must NOT delete unowned atomic-tmp via regex when ownedTempNames is present');
    assert.equal(fs.existsSync(exactLegacy), true);
    assert.equal(fs.existsSync(nonHexSuffix), true);
    assert.equal(fs.existsSync(wordTimestamp), true);
    assert.equal(fs.existsSync(wordRollback), true);

    // Without ownership set, only strict timestamp+lowercase-hex files match
    cleanOrphanedTempFiles(target, fs);
    assert.equal(fs.existsSync(otherAtomicRollback), false);
    assert.equal(fs.existsSync(exactLegacy), false);
    assert.equal(fs.existsSync(nonHexSuffix), true, 'non-hex suffix must NOT match strict regex');
    assert.equal(fs.existsSync(wordTimestamp), true, 'non-numeric timestamp must NOT match strict regex');
    assert.equal(fs.existsSync(wordRollback), true, 'non-numeric rollback timestamp must NOT match strict regex');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R02-L1 #1: recoverInFlightApplies refuses symlink identity change without realpathing journalEntry.fullPath', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-symlink-'));
  try {
    const sharedFile = path.join(tmp, 'shared.js');
    const fileA = path.join(tmp, 'a.js');
    fs.writeFileSync(sharedFile, 'SHARED_ORIGINAL\n', 'utf8');
    fs.symlinkSync(sharedFile, fileA);

    const stagedHash = sha256('STAGED_A\n');
    const origHash = sha256('BASE_A\n');
    const diffRow = {
      id: 1,
      task_id: 'task_sym',
      project_path: tmp,
      file_path: 'a.js',
      status: 'APPLYING',
      sha256_hash: stagedHash,
      original_sha256: origHash,
      original_content: 'BASE_A\n',
      staged_content: 'STAGED_A\n'
    };
    const journalRow = {
      id: 10,
      task_id: 'task_sym',
      project_path: tmp,
      state: 'APPLYING',
      files: JSON.stringify([{
        diffId: 1,
        filePath: 'a.js',
        fullPath: path.join(fs.realpathSync(tmp), 'a.js'),
        stagedHash,
        originalHash: origHash,
        originalContent: 'BASE_A\n',
        diskExisted: true,
        wasSymlink: false
      }])
    };

    const queryFn = async (sql) => {
      if (sql.includes('FROM krusch_apply_journal')) return { rows: [journalRow] };
      if (sql.includes('FROM krusch_staged_diffs')) return { rows: [diffRow] };
      return { rows: [] };
    };
    let readShared = false;
    const spyFs = {
      ...fs,
      readFileSync: (p, ...args) => {
        if (String(p).includes('shared.js')) readShared = true;
        return fs.readFileSync(p, ...args);
      }
    };

    await assert.rejects(
      () => KruschStateManager.recoverInFlightApplies(tmp, {
        taskId: 'task_sym',
        queryFn,
        withTransactionFn: async (cb) => cb({ query: queryFn }),
        fsOps: spyFs
      }),
      /JOURNAL_PATH_ESCAPE/
    );
    assert.equal(readShared, false, 'must never read symlink target');
    assert.equal(fs.readFileSync(sharedFile, 'utf8'), 'SHARED_ORIGINAL\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R02-L1 #10: AST indexer uses lexical brace-depth tracking for JS/TS top-level const/let/var', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-lex-'));
  try {
    const file = path.join(tmp, 'lex.js');
    fs.writeFileSync(
      file,
      [
        '  export const indentedExport = 42;',
        'const topLevelConst = 1;',
        'export const arrowFn = () => {',
        'const unindentedLocal = 99;',
        '/* } decoy closing brace inside block comment */',
        'const stillLocalAfterComment = 100;',
        'return unindentedLocal + stillLocalAfterComment;',
        '};',
        'export const templateHolder = `',
        'const insideTemplate = 1;',
        '${(() => {',
        'const insideInterpolation = 2;',
        'return insideInterpolation;',
        '})()}',
        '`;',
        'export const afterTemplate = 7;',
        ''
      ].join('\n'),
      'utf8'
    );

    const symbols = KruschSymbolIndexer.extractSymbolsFromFile(file, 'lex.js', tmp);
    const names = symbols.map((s) => s.symbol_name);

    assert.ok(names.includes('indentedExport'), 'indented module export must be captured');
    assert.ok(names.includes('topLevelConst'), 'top-level const must be captured');
    assert.ok(names.includes('arrowFn'), 'top-level arrowFn must be captured');
    assert.ok(names.includes('templateHolder'), 'templateHolder must be captured');
    assert.ok(names.includes('afterTemplate'), 'afterTemplate must be captured');

    assert.equal(names.includes('unindentedLocal'), false, 'unindented function-local var must be excluded');
    assert.equal(names.includes('stillLocalAfterComment'), false, 'local var after comment brace decoy must be excluded');
    assert.equal(names.includes('insideTemplate'), false, 'template text var must be excluded');
    assert.equal(names.includes('insideInterpolation'), false, 'template interpolation local var must be excluded');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R02-L1 #11: diff-patch splits mismatched EOF-newline equal edits and fixes contextLines=0 hunk coordinates (verified with git apply)', () => {
  // 1. Append line to file with no trailing newline
  const p1 = applyPatchWithGit('a\nb', 'a\nb\nc\n', 3, 'append.txt');
  assert.doesNotMatch(p1, /^ b\n\\ No newline at end of file/m);
  assert.match(p1, /-b\n\\ No newline at end of file\n\+b\n\+c\n/);

  // 2. Delete trailing line leaving prior line without trailing newline
  const p2 = applyPatchWithGit('a\nb\nc\n', 'a\nb', 3, 'trim.txt');
  assert.doesNotMatch(p2, /^ b\n\\ No newline at end of file/m);
  assert.match(p2, /-b\n\+b\n\\ No newline at end of file\n-c\n/);

  // 3. Both sides lack trailing newline on equal EOF line (valid context EOF marker)
  applyPatchWithGit('a\nb\nc', 'A\nb\nc', 3, 'both_no_nl.txt');

  // 4. contextLines=0 pure insertion in middle of file must use oldStart - 1
  const p4 = applyPatchWithGit('line1\nline2\n', 'line1\ninserted\nline2\n', 0, 'insert_zero_ctx.txt');
  assert.match(p4, /@@ -1,0 \+2,1 @@/);

  // 5. contextLines=0 pure deletion in middle of file must use newStart - 1
  const p5 = applyPatchWithGit('line1\nline2\nline3\n', 'line1\nline3\n', 0, 'delete_zero_ctx.txt');
  assert.match(p5, /@@ -2,1 \+1,0 @@/);

  // 6. contextLines=0 append at EOF
  const p6 = applyPatchWithGit('line1\nline2\n', 'line1\nline2\nline3\n', 0, 'eof_zero_ctx.txt');
  assert.match(p6, /@@ -2,0 \+3,1 @@/);

  // 7. contextLines=0 insertion into empty file stays @@ -0,0 +1,1 @@
  const p7 = applyPatchWithGit('', 'only\n', 0, 'empty_zero_ctx.txt');
  assert.match(p7, /@@ -0,0 \+1,1 @@/);
});

test('R02-L1 #14: KruschTelemetry.buildTrace normalizes all span timestamps to ISO-8601 strings', () => {
  const createdDate = new Date('2026-12-30T10:00:00.000Z');
  const appliedDate = new Date('2026-12-30T10:01:00.000Z');
  const completedDate = new Date('2026-12-30T10:02:00.000Z');

  const trace = KruschTelemetry.buildTrace({
    id: 'task_tel_iso',
    goal: 'ISO timestamps',
    project_path: '/tmp/proj',
    phase: 'COMMITTED',
    created_at: createdDate,
    turns: [{ turn_number: 1, model_id: 'mock/deterministic', token_usage: {}, latency_ms: 5, created_at: createdDate }],
    verifications: [{ command: 'true', exit_code: 0, passed: true, duration_ms: 10, created_at: createdDate }],
    stagedDiffs: [{
      file_path: 'a.js',
      status: 'COMMITTED',
      sha256_hash: 'h1',
      original_sha256: 'h0',
      created_at: createdDate,
      applied_at: appliedDate
    }],
    applyJournals: [{
      id: 1,
      state: 'APPLIED',
      created_at: createdDate,
      completed_at: completedDate,
      error_message: null
    }]
  });

  for (const span of trace.spans) {
    assert.equal(typeof span.startTime, 'string');
    assert.equal(span.startTime, '2026-12-30T10:00:00.000Z');
  }
  const diffSpan = trace.spans.find((s) => s.name === 'staged_diff:a.js');
  assert.equal(diffSpan.attributes['diff.applied_at'], '2026-12-30T10:01:00.000Z');
  const journalSpan = trace.spans.find((s) => s.name === 'apply_journal:1');
  assert.equal(journalSpan.attributes['journal.completed_at'], '2026-12-30T10:02:00.000Z');
});

test('R02-L1 #8: stageDiff propagates diff_restaged event failure instead of swallowing it', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-restage-'));
  const wasEphemeral = isEphemeralMode();
  try {
    enableEphemeralMode();
    const fakeClient = {
      async query(sql) {
        if (sql.includes('FROM krusch_tasks')) {
          return { rows: [{ project_path: tmp, phase: 'IMPLEMENT' }] };
        }
        if (sql.includes('FROM krusch_staged_diffs') && sql.includes('FOR UPDATE')) {
          return {
            rows: [{
              id: 7,
              task_id: 't_restage',
              status: 'PENDING',
              lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
              sha256_hash: sha256('old\n'),
              original_sha256: sha256('base\n')
            }]
          };
        }
        if (sql.includes('UPDATE krusch_staged_diffs')) {
          return { rows: [{ id: 7, task_id: 't_restage', file_path: 'a.js', status: 'PENDING' }] };
        }
        if (sql.includes('FROM krusch_verification_runs')) {
          return { rows: [{ id: 42 }] };
        }
        if (sql.includes('INSERT INTO krusch_events') && sql.includes('diff_restaged')) {
          throw new Error('simulated event insert failure');
        }
        return { rows: [] };
      }
    };

    await assert.rejects(
      () => KruschStateManager.stageDiff('t_restage', {
        filePath: 'a.js',
        originalContent: 'base\n',
        stagedContent: 'new_modified\n',
        diffPatch: 'p',
        projectPath: tmp,
        client: fakeClient
      }),
      /simulated event insert failure/
    );
  } finally {
    await pool.end();
    if (!wasEphemeral) disableEphemeralMode();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R03-L1 #2: cleanOrphanedTempFiles treats explicit empty [] and Set() as zero-deletion ownership mode', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r03-emptyown-'));
  try {
    const target = path.join(tmp, 'a.js');
    const strictTmp = path.join(tmp, '.a.js.krusch-tmp-1700000000000-0123abcd');
    const strictAtomic = path.join(tmp, '.a.js.krusch-atomic-tmp-1700000000001-deadbeef');
    fs.writeFileSync(target, 'ok\n', 'utf8');
    fs.writeFileSync(strictTmp, 'tmp\n', 'utf8');
    fs.writeFileSync(strictAtomic, 'atomic\n', 'utf8');

    cleanOrphanedTempFiles(target, fs, { ownedTempNames: [] });
    assert.equal(fs.existsSync(strictTmp), true, 'empty array must permit zero deletions');
    assert.equal(fs.existsSync(strictAtomic), true, 'empty array must permit zero deletions');

    cleanOrphanedTempFiles(target, fs, { ownedTempNames: new Set() });
    assert.equal(fs.existsSync(strictTmp), true, 'empty Set must permit zero deletions');
    assert.equal(fs.existsSync(strictAtomic), true, 'empty Set must permit zero deletions');

    // Explicit null/undefined retains legacy grammar cleanup
    cleanOrphanedTempFiles(target, fs, { ownedTempNames: null });
    assert.equal(fs.existsSync(strictTmp), false);
    assert.equal(fs.existsSync(strictAtomic), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R03-L1 #1: recoverInFlightApplies rejects parent-directory symlink swaps during rollback with JOURNAL_PATH_ESCAPE', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r03-parentswap-'));
  try {
    const projDir = path.join(root, 'proj');
    const realSub = path.join(projDir, 'sub');
    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(realSub, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const realA = path.join(realSub, 'a.js');
    const realB = path.join(realSub, 'b.js');
    const outsideA = path.join(outsideDir, 'a.js');
    fs.writeFileSync(realA, 'STAGED_A\n', 'utf8');
    fs.writeFileSync(realB, 'BASE_B\n', 'utf8');
    fs.writeFileSync(outsideA, 'OUTSIDE_SECRET\n', 'utf8');

    const realProj = fs.realpathSync(projDir);
    const diffA = {
      id: 101,
      task_id: 'task_pswap',
      project_path: realProj,
      file_path: 'sub/a.js',
      status: 'APPLYING',
      sha256_hash: sha256('STAGED_A\n'),
      original_sha256: sha256('BASE_A\n'),
      original_content: 'BASE_A\n',
      staged_content: 'STAGED_A\n'
    };
    const diffB = {
      id: 102,
      task_id: 'task_pswap',
      project_path: realProj,
      file_path: 'sub/b.js',
      status: 'APPLYING',
      sha256_hash: sha256('STAGED_B\n'),
      original_sha256: sha256('BASE_B\n'),
      original_content: 'BASE_B\n',
      staged_content: 'STAGED_B\n'
    };
    const journalRow = {
      id: 200,
      task_id: 'task_pswap',
      project_path: realProj,
      state: 'APPLYING',
      files: JSON.stringify([
        {
          diffId: 101,
          filePath: 'sub/a.js',
          fullPath: path.join(realProj, 'sub/a.js'),
          stagedHash: sha256('STAGED_A\n'),
          originalHash: sha256('BASE_A\n'),
          originalContent: 'BASE_A\n',
          diskExisted: true,
          wasSymlink: false
        },
        {
          diffId: 102,
          filePath: 'sub/b.js',
          fullPath: path.join(realProj, 'sub/b.js'),
          stagedHash: sha256('STAGED_B\n'),
          originalHash: sha256('BASE_B\n'),
          originalContent: 'BASE_B\n',
          diskExisted: true,
          wasSymlink: false
        }
      ])
    };

    let swapped = false;
    let outsideMutated = false;
    const spyFs = {
      ...fs,
      readFileSync: (p, ...args) => {
        const res = fs.readFileSync(p, ...args);
        // Swap parent directory right after inspecting b.js (just before rollback reads a.js)
        if (!swapped && String(p) === path.join(realProj, 'sub/b.js')) {
          swapped = true;
          fs.renameSync(realSub, path.join(root, 'sub_old'));
          fs.symlinkSync(outsideDir, realSub);
        }
        return res;
      },
      openSync: (p, ...args) => {
        if (String(p).includes('outside')) outsideMutated = true;
        return fs.openSync(p, ...args);
      },
      renameSync: (src, dst) => {
        if (String(dst).includes('outside')) outsideMutated = true;
        return fs.renameSync(src, dst);
      }
    };

    const queryFn = async (sql) => {
      if (sql.includes('FROM krusch_apply_journal')) return { rows: [journalRow] };
      if (sql.includes('FROM krusch_staged_diffs')) return { rows: [diffA, diffB] };
      return { rows: [] };
    };

    await assert.rejects(
      () => KruschStateManager.recoverInFlightApplies(realProj, {
        taskId: 'task_pswap',
        queryFn,
        withTransactionFn: async (cb) => cb({ query: queryFn }),
        fsOps: spyFs
      }),
      (err) => err.code === 'JOURNAL_PATH_ESCAPE'
    );
    assert.equal(swapped, true);
    assert.equal(outsideMutated, false);
    assert.equal(fs.readFileSync(outsideA, 'utf8'), 'OUTSIDE_SECRET\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R03-L1 #3: recoverInFlightApplies persists reserved rollback temp filename BEFORE openSync creates it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r03-rbreserve-'));
  try {
    const realProj = fs.realpathSync(dir);
    fs.writeFileSync(path.join(realProj, 'a.js'), 'STAGED_A\n', 'utf8');
    fs.writeFileSync(path.join(realProj, 'b.js'), 'BASE_B\n', 'utf8');

    const diffA = {
      id: 301,
      task_id: 'task_rbres',
      project_path: realProj,
      file_path: 'a.js',
      status: 'APPLYING',
      sha256_hash: sha256('STAGED_A\n'),
      original_sha256: sha256('BASE_A\n'),
      original_content: 'BASE_A\n',
      staged_content: 'STAGED_A\n'
    };
    const diffB = {
      id: 302,
      task_id: 'task_rbres',
      project_path: realProj,
      file_path: 'b.js',
      status: 'APPLYING',
      sha256_hash: sha256('STAGED_B\n'),
      original_sha256: sha256('BASE_B\n'),
      original_content: 'BASE_B\n',
      staged_content: 'STAGED_B\n'
    };
    const journalRow = {
      id: 400,
      task_id: 'task_rbres',
      project_path: realProj,
      state: 'APPLYING',
      files: JSON.stringify([
        {
          diffId: 301,
          filePath: 'a.js',
          fullPath: path.join(realProj, 'a.js'),
          stagedHash: sha256('STAGED_A\n'),
          originalHash: sha256('BASE_A\n'),
          originalContent: 'BASE_A\n',
          diskExisted: true,
          wasSymlink: false
        },
        {
          diffId: 302,
          filePath: 'b.js',
          fullPath: path.join(realProj, 'b.js'),
          stagedHash: sha256('STAGED_B\n'),
          originalHash: sha256('BASE_B\n'),
          originalContent: 'BASE_B\n',
          diskExisted: true,
          wasSymlink: false
        }
      ])
    };

    const timeline = [];
    let persistedName = null;
    let openedTempName = null;

    const queryFn = async (sql, params) => {
      if (sql.includes('UPDATE krusch_apply_journal SET files')) {
        const parsed = JSON.parse(params[0]);
        const entryA = parsed.find((e) => e.diffId === 301);
        persistedName = entryA?.rollbackTempFileName || null;
        timeline.push({ op: 'persist_journal', name: persistedName });
        return { rows: [] };
      }
      if (sql.includes('FROM krusch_apply_journal')) return { rows: [journalRow] };
      if (sql.includes('FROM krusch_staged_diffs')) return { rows: [diffA, diffB] };
      return { rows: [] };
    };

    const spyFs = {
      ...fs,
      openSync: (p, mode, ...args) => {
        const base = path.basename(String(p));
        if (base.includes('.krusch-atomic-tmp-')) {
          openedTempName = base;
          timeline.push({ op: 'open_temp', name: base });
        }
        return fs.openSync(p, mode, ...args);
      }
    };

    const res = await KruschStateManager.recoverInFlightApplies(realProj, {
      taskId: 'task_rbres',
      queryFn,
      withTransactionFn: async (cb) => cb({ query: queryFn }),
      fsOps: spyFs
    });
    assert.ok(res.every((r) => r.outcome === 'BATCH_ROLLBACK_REVERTED_TO_PENDING'));
    assert.ok(persistedName, 'rollbackTempFileName must be persisted');
    assert.equal(openedTempName, persistedName, 'atomicWriteFile must reuse the preallocated journaled filename');
    assert.deepEqual(
      timeline.map((e) => e.op),
      ['persist_journal', 'open_temp'],
      'journal persistence must strictly precede temp file creation'
    );
    assert.equal(fs.readFileSync(path.join(realProj, 'a.js'), 'utf8'), 'BASE_A\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R03-L1 #6: AST indexer regex literal scanning prevents lexical desync and preserves key repo symbols', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r03-regex-'));
  try {
    const file = path.join(tmp, 'regex_lex.js');
    fs.writeFileSync(
      file,
      [
        'export const quoteInRegex = `"${"x".replace(/"/g, \'""\')}"`;',
        'export function splitCmd(s) {',
        '  const parts = s.split(/(?:&&|\\|\\||[;|&()\\n`])/);',
        '  const tricky = /["\'`{}/*\\]]\\/test/gi;',
        '  const ratio = parts.length / 2;',
        '  const divThenRegex = ratio / /abc/.source.length;',
        '  const unindentedLocalAfterRegex = 1;',
        '  return divThenRegex + unindentedLocalAfterRegex + tricky.source.length;',
        '}',
        'export const afterRegex = 123;',
        ''
      ].join('\n'),
      'utf8'
    );

    const syms = KruschSymbolIndexer.extractSymbolsFromFile(file, 'regex_lex.js', tmp);
    const names = syms.map((s) => s.symbol_name);
    assert.ok(names.includes('quoteInRegex'));
    assert.ok(names.includes('splitCmd'));
    assert.ok(names.includes('afterRegex'));
    assert.equal(names.includes('unindentedLocalAfterRegex'), false, 'local after regex/division must remain scoped');

    // Real repository checks requested by Astra #6 + Carbon #1
    const toolsFile = path.resolve('src/tools/index.js');
    const toolsSyms = KruschSymbolIndexer.extractSymbolsFromFile(toolsFile, 'src/tools/index.js', process.cwd());
    assert.ok(
      toolsSyms.some((s) => s.symbol_type === 'class' && s.symbol_name === 'KruschTools'),
      'export class KruschTools must be extracted from src/tools/index.js'
    );

    const floorFile = path.resolve('src/approvals/policy-floor.js');
    const floorSyms = KruschSymbolIndexer.extractSymbolsFromFile(floorFile, 'src/approvals/policy-floor.js', process.cwd());
    assert.ok(
      floorSyms.some((s) => s.symbol_type === 'constant' && s.symbol_name === 'KRUSCH_HARDLINE_FLOOR_RULES'),
      'export const KRUSCH_HARDLINE_FLOOR_RULES must be extracted from src/approvals/policy-floor.js'
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R03-L1 #7 (Cross-lens L2 #6): canonicalizePaths allows double-dot filenames while rejecting parent traversal', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r03-dots-'));
  try {
    fs.mkdirSync(path.join(tmp, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '..notes.txt'), 'ok\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'sub', '..draft.md'), 'ok\n', 'utf8');

    const rootDot = canonicalizePaths(tmp, '..notes.txt');
    assert.equal(rootDot.filePath, '..notes.txt');

    const nestedDot = canonicalizePaths(tmp, 'sub/..draft.md');
    assert.equal(nestedDot.filePath, 'sub/..draft.md');

    const missingDot = canonicalizePaths(tmp, '..future.txt');
    assert.equal(missingDot.filePath, '..future.txt');

    assert.throws(() => canonicalizePaths(tmp, '..'), /traverses outside project root/);
    assert.throws(() => canonicalizePaths(tmp, '../escape.txt'), /traverses outside project root/);
    assert.throws(() => canonicalizePaths(tmp, 'sub/../../escape.txt'), /traverses outside project root/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R04-L1 #1, #4, #5: recovery guards temp cleanup against parent symlinks, enforces durable journal coverage, and revalidates beforeRename', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r04-l1-'));
  try {
    const proj = path.join(root, 'proj');
    const sub = path.join(proj, 'sub');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const realProj = fs.realpathSync(proj);
    const realSub = fs.realpathSync(sub);

    fs.writeFileSync(path.join(realSub, 'a.js'), 'STAGED_A\n', 'utf8');
    fs.writeFileSync(path.join(realSub, 'b.js'), 'BASE_B\n', 'utf8');
    const outsideTmp = path.join(outside, '.a.js.krusch-tmp-1700000000000-0123abcd');
    fs.writeFileSync(outsideTmp, 'KEEP_OUTSIDE_TMP\n', 'utf8');

    const diffA = {
      id: 401, task_id: 'task_r04_clean', project_path: realProj, file_path: 'sub/a.js',
      status: 'APPLYING', sha256_hash: sha256('STAGED_A\n'), original_sha256: sha256('BASE_A\n'),
      original_content: 'BASE_A\n', staged_content: 'STAGED_A\n'
    };
    const diffB = {
      id: 402, task_id: 'task_r04_clean', project_path: realProj, file_path: 'sub/b.js',
      status: 'APPLYING', sha256_hash: sha256('STAGED_B\n'), original_sha256: sha256('BASE_B\n'),
      original_content: 'BASE_B\n', staged_content: 'STAGED_B\n'
    };
    const jRow = {
      id: 500, task_id: 'task_r04_clean', project_path: realProj, state: 'APPLYING',
      files: JSON.stringify([
        {
          diffId: 401, filePath: 'sub/a.js', fullPath: path.join(realProj, 'sub/a.js'),
          stagedHash: sha256('STAGED_A\n'), originalHash: sha256('BASE_A\n'),
          originalContent: 'BASE_A\n', diskExisted: true, wasSymlink: false,
          tempFileName: '.a.js.krusch-tmp-1700000000000-0123abcd'
        },
        {
          diffId: 402, filePath: 'sub/b.js', fullPath: path.join(realProj, 'sub/b.js'),
          stagedHash: sha256('STAGED_B\n'), originalHash: sha256('BASE_B\n'),
          originalContent: 'BASE_B\n', diskExisted: true, wasSymlink: false
        }
      ])
    };

    // (a) Parent symlink swapped right before cleanOrphanedTempFiles -> must NOT touch outsideTmp
    let swapped = false;
    let unlinkedOutside = false;
    const spyFs1 = {
      ...fs,
      readFileSync: (p, ...args) => {
        const res = fs.readFileSync(p, ...args);
        if (!swapped && String(p) === path.join(realProj, 'sub/b.js')) {
          swapped = true;
          fs.renameSync(realSub, path.join(root, 'sub_saved'));
          fs.symlinkSync(outside, realSub);
        }
        return res;
      },
      unlinkSync: (p) => {
        if (String(p).includes('sub/.a.js') && swapped) unlinkedOutside = true;
        return fs.unlinkSync(p);
      }
    };
    const queryFn1 = async (sql) => {
      if (sql.includes('FROM krusch_apply_journal')) return { rows: [jRow] };
      if (sql.includes('FROM krusch_staged_diffs')) return { rows: [diffA, diffB] };
      return { rows: [] };
    };
    await assert.rejects(
      () => KruschStateManager.recoverInFlightApplies(realProj, {
        taskId: 'task_r04_clean', queryFn: queryFn1,
        withTransactionFn: async (cb) => cb({ query: queryFn1 }), fsOps: spyFs1
      }),
      (err) => err.code === 'JOURNAL_PATH_ESCAPE'
    );
    assert.equal(unlinkedOutside, false);
    assert.equal(fs.existsSync(outsideTmp), true);

    // Restore sub directory for (b) and (c)
    fs.unlinkSync(realSub);
    fs.renameSync(path.join(root, 'sub_saved'), realSub);

    // (b) Incomplete durable coverage (UPDATE returns rowCount: 0) defers rollback BEFORE openSync
    let openedRollbackTemp = false;
    const spyFs2 = {
      ...fs,
      openSync: (p, ...args) => {
        if (String(p).includes('.krusch-atomic-tmp-')) openedRollbackTemp = true;
        return fs.openSync(p, ...args);
      }
    };
    const queryFn2 = async (sql) => {
      if (sql.includes('FROM krusch_apply_journal')) return { rows: [{ ...jRow }] };
      if (sql.includes('FROM krusch_staged_diffs')) return { rows: [diffA, diffB] };
      if (sql.includes('UPDATE krusch_apply_journal SET files')) return { rows: [], rowCount: 0 };
      return { rows: [] };
    };
    const covRes = await KruschStateManager.recoverInFlightApplies(realProj, {
      taskId: 'task_r04_clean', queryFn: queryFn2,
      withTransactionFn: async (cb) => cb({ query: queryFn2 }), fsOps: spyFs2
    });
    assert.equal(covRes[0].outcome, 'RECOVERY_DEFERRED_IO_ERROR');
    assert.match(covRes[0].error, /ROLLBACK_JOURNAL_PERSIST_FAILED/);
    assert.equal(openedRollbackTemp, false, 'Must not open rollback temp when journal update rowCount is 0');

    // (c) Swap parent symlink AFTER write/fsync right before renameSync -> beforeRename catches it
    //     and atomicWriteFile must NOT call unlinkSync(tempPath) after destination validation fails
    let swappedDuringFsync = false;
    let renameCalledAfterSwap = false;
    let unlinkCalledAfterSwap = false;
    const outsideA = path.join(outside, 'a.js');
    fs.writeFileSync(outsideA, 'OUTSIDE_UNTAMPERED\n', 'utf8');
    const spyFs3 = {
      ...fs,
      fsyncSync: (fd) => {
        fs.fsyncSync(fd);
        if (!swappedDuringFsync) {
          swappedDuringFsync = true;
          fs.renameSync(realSub, path.join(root, 'sub_saved2'));
          fs.symlinkSync(outside, realSub);
        }
      },
      renameSync: (src, dst) => {
        if (swappedDuringFsync) renameCalledAfterSwap = true;
        return fs.renameSync(src, dst);
      },
      unlinkSync: (p) => {
        if (swappedDuringFsync) unlinkCalledAfterSwap = true;
        return fs.unlinkSync(p);
      }
    };
    const queryFn3 = async (sql) => {
      if (sql.includes('FROM krusch_apply_journal')) return { rows: [{ ...jRow }] };
      if (sql.includes('FROM krusch_staged_diffs')) return { rows: [diffA, diffB] };
      if (sql.includes('UPDATE krusch_apply_journal SET files')) return { rows: [], rowCount: 1 };
      return { rows: [] };
    };
    await assert.rejects(
      () => KruschStateManager.recoverInFlightApplies(realProj, {
        taskId: 'task_r04_clean', queryFn: queryFn3,
        withTransactionFn: async (cb) => cb({ query: queryFn3 }), fsOps: spyFs3
      }),
      (err) => err.code === 'JOURNAL_PATH_ESCAPE'
    );
    assert.equal(swappedDuringFsync, true);
    assert.equal(renameCalledAfterSwap, false, 'beforeRename must block renameSync after mid-write swap');
    assert.equal(unlinkCalledAfterSwap, false, 'atomicWriteFile must NOT unlinkSync tempPath when beforeRename throws JOURNAL_PATH_ESCAPE');
    assert.equal(fs.readFileSync(outsideA, 'utf8'), 'OUTSIDE_UNTAMPERED\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R04-L1 #6: AST indexer preserves module-level exports after JSX closing tags and postfix ++/-- division', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r04-jsx-'));
  try {
    const jsxFile = path.join(tmp, 'comp.jsx');
    fs.writeFileSync(jsxFile, [
      'function Card() { return <span>OK</span>; }',
      'function Frag() { return <><br /></>; }',
      'export const afterJsx = 42;',
      ''
    ].join('\n'), 'utf8');
    const jsxSyms = KruschSymbolIndexer.extractSymbolsFromFile(jsxFile, 'comp.jsx', tmp).map((s) => s.symbol_name);
    assert.ok(jsxSyms.includes('Card'));
    assert.ok(jsxSyms.includes('afterJsx'), 'JSX closing tags must not start a regex literal');

    const divFile = path.join(tmp, 'math.js');
    fs.writeFileSync(divFile, [
      'function next(i, n) { return i++ / n; }',
      'function prev(j, n) { return j-- / n; }',
      'export const afterPostfixDiv = 99;',
      ''
    ].join('\n'), 'utf8');
    const divSyms = KruschSymbolIndexer.extractSymbolsFromFile(divFile, 'math.js', tmp).map((s) => s.symbol_name);
    assert.ok(divSyms.includes('next'));
    assert.ok(divSyms.includes('afterPostfixDiv'), 'Postfix ++/-- followed by / must be division, not regex');

    // R05/R06-L1: regex literals starting with `>` (including after block `}`) and JSX tags (including boolean keyword props, text children, TSX generics)
    const regexGtFile = path.join(tmp, 'regex-gt.tsx');
    fs.writeFileSync(regexGtFile, [
      'function hasGt(s) { return />/g.test(s); }',
      'function gtBacktick(s) { return />`/.test(s); }',
      'function gtBlockStart(s) { return />\\/\\*/.test(s); }',
      'function BoxWrap(x) { return <Box a={x} />; }',
      'function SelfClose() { return <><br /><span>OK</span></>; }',
      'function Track() { return <track src="en.vtt" default />; }',
      'function View() { return <Transition in />; }',
      'function Wrap() { return <div>Hello <Fade in /> world</div>; }',
      'function GenericBox(x) { return <List<Item> a={x > 0 ? <Inner in /> : null} default />; }',
      'function InlineObjGeneric(items) { return <List<{ id: number }> items={items} />; }',
      'function FnGeneric(fn) { return <List<() => void> onClick={fn} />; }',
      'function TupleGeneric(x) { return <List<[string, number]> items={x} />; }',
      'function UnionGeneric(x) { return <List<"a" | "b"> value={x} />; }',
      'function NestedFnGeneric(x) { return <List<Array<(n: number) => void>> value={x} />; }',
      'function MultilineGeneric(x) {',
      '  return <List<',
      '    Item',
      '  > value={x} />;',
      '}',
      'function log(s) { if (!s) { return; } />/g.test(s); }',
      'function blockBacktick(s) {',
      '  if (s) { bar(); }',
      '  />`/.test(s);',
      '}',
      'function blockCommentRegex(s) {',
      '  if (s) { bar(); }',
      '  />\\/\\*/.test(s);',
      '}',
      'const genericFn = <T,>(s: T) => (a<b ? />/g : null);',
      'const idFn = <T>(x: T) => x;',
      'const ternaryRegex = cond ? a<b : />`/.test(s);',
      'type GenFn = <T>(x: T) => T;',
      'function eqRegex(a: number, b: number, s: string) {',
      '  const id = <T extends Foo<Bar>>(x: T) => x;',
      '  return a<b === />[/*]/.test(s);',
      '}',
      'export const afterRegexGt = 777;',
      'export const afterAllGenerics = 888;',
      ''
    ].join('\n'), 'utf8');
    const regexGtSyms = KruschSymbolIndexer.extractSymbolsFromFile(regexGtFile, 'regex-gt.tsx', tmp).map((s) => s.symbol_name);
    for (const expected of [
      'hasGt',
      'gtBacktick',
      'gtBlockStart',
      'BoxWrap',
      'SelfClose',
      'Track',
      'View',
      'Wrap',
      'GenericBox',
      'InlineObjGeneric',
      'FnGeneric',
      'TupleGeneric',
      'UnionGeneric',
      'NestedFnGeneric',
      'MultilineGeneric',
      'log',
      'blockBacktick',
      'blockCommentRegex',
      'eqRegex',
      'afterRegexGt',
      'afterAllGenerics'
    ]) {
      assert.ok(regexGtSyms.includes(expected), `Expected symbol ${expected} to be indexed`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
