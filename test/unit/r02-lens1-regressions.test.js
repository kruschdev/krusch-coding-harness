import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  cleanOrphanedTempFiles,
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
