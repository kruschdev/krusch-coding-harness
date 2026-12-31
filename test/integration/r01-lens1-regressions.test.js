import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { query, pool, withTransaction } from '../../src/brain/pool.js';
import { KruschStateManager } from '../../src/brain/state-manager.js';
import { KruschSymbolIndexer } from '../../src/brain/ast-indexer.js';
import { KruschContextClient } from '../../src/brain/context-client.js';
import { HARNESS_PHASES } from '../../src/workflow/fsm.js';

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

async function cleanupTestTasks(taskIds) {
  const ids = Array.isArray(taskIds) ? taskIds.filter(Boolean) : [taskIds].filter(Boolean);
  for (const id of ids) {
    try {
      await query(`DELETE FROM krusch_apply_journal WHERE task_id = $1`, [id], { silent: true });
    } catch (_) {}
    try {
      await query(
        `UPDATE krusch_staged_diffs SET status = 'REJECTED' WHERE task_id = $1 AND status IN ('PENDING', 'APPLYING', 'APPLIED')`,
        [id],
        { silent: true }
      );
    } catch (_) {}
    try {
      await query(
        `UPDATE krusch_tasks SET phase = 'ABORTED' WHERE id = $1 AND phase NOT IN ('COMMITTED', 'ABORTED')`,
        [id],
        { silent: true }
      );
    } catch (_) {}
  }
}

test('R01-L1 #1: stageDiff and applyDiffBatch enforce canonical project_path equality', async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-projA-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-projB-'));
  const taskId = `r01_proj_mismatch_${Date.now()}`;
  try {
    await KruschStateManager.createTask({
      id: taskId,
      goal: 'Canonical project path enforcement',
      projectPath: dirA,
      phase: HARNESS_PHASES.IMPLEMENT
    });

    await assert.rejects(
      () => KruschStateManager.stageDiff(taskId, {
        filePath: 'a.js',
        originalContent: null,
        stagedContent: 'x',
        diffPatch: 'p',
        projectPath: dirB
      }),
      /PROJECT_PATH_MISMATCH/
    );

    const staged = await KruschStateManager.stageDiff(taskId, {
      filePath: 'a.js',
      originalContent: null,
      stagedContent: 'export const x = 1;\n',
      diffPatch: 'p',
      projectPath: dirA
    });

    await KruschStateManager.updateTask(taskId, { phase: HARNESS_PHASES.VERIFY });
    await KruschStateManager.recordVerificationRun(taskId, {
      command: 'true',
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      passed: true
    });
    await KruschStateManager.updateTask(taskId, { phase: HARNESS_PHASES.APPROVAL_GATE });

    await assert.rejects(
      () => KruschStateManager.applyDiffBatch(taskId, [staged.id], dirB),
      /PROJECT_PATH_MISMATCH/
    );

    await KruschStateManager.abortTask(taskId, 'cleanup');
  } finally {
    await cleanupTestTasks(taskId);
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('R01-L1 #2: applyDiffBatch locks rows FOR UPDATE and revalidates status/hash before journal commit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-lock-reval-'));
  const taskId = `r01_lock_reval_${Date.now()}`;
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'base\n', 'utf8');
    await KruschStateManager.createTask({
      id: taskId,
      goal: 'Revalidate locked diff rows',
      projectPath: dir,
      phase: HARNESS_PHASES.APPROVAL_GATE
    });
    await KruschStateManager.recordVerificationRun(taskId, {
      command: 'true',
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      passed: true
    });
    const staged = await KruschStateManager.stageDiff(taskId, {
      filePath: 'a.js',
      originalContent: 'base\n',
      stagedContent: 'staged\n',
      diffPatch: 'p',
      projectPath: dir
    });

    // Simulate concurrent hash mutation right before Step 3 journal tx locks row
    const raceJournalTx = async (cb) => {
      await query(`UPDATE krusch_staged_diffs SET sha256_hash = $1 WHERE id = $2`, [sha256('mutated'), staged.id]);
      return await withTransaction(cb);
    };

    await assert.rejects(
      () => KruschStateManager.applyDiffBatch(taskId, [staged.id], dir, { withJournalTransactionFn: raceJournalTx }),
      /CONCURRENCY_LEASE_CONFLICT/
    );

    // Disk untouched and no journal row created
    assert.equal(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), 'base\n');
    const jRes = await query(`SELECT id FROM krusch_apply_journal WHERE task_id = $1`, [taskId]);
    assert.equal(jRes.rows.length, 0);

    await KruschStateManager.abortTask(taskId, 'cleanup');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R01-L1 #3: applyDiffBatch failure rollback leaves externally-edited files untouched', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-rb-drift-'));
  const taskId = `r01_rb_drift_${Date.now()}`;
  try {
    const fileA = path.join(dir, 'a.js');
    const fileB = path.join(dir, 'b.js');
    fs.writeFileSync(fileA, 'baseA\n', 'utf8');
    fs.writeFileSync(fileB, 'baseB\n', 'utf8');

    await KruschStateManager.createTask({
      id: taskId,
      goal: 'Rollback drift preservation',
      projectPath: dir,
      phase: HARNESS_PHASES.APPROVAL_GATE
    });
    await KruschStateManager.recordVerificationRun(taskId, {
      command: 'true',
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      passed: true
    });
    await KruschStateManager.stageDiff(taskId, {
      filePath: 'a.js',
      originalContent: 'baseA\n',
      stagedContent: 'stagedA\n',
      diffPatch: 'a',
      projectPath: dir
    });
    await KruschStateManager.stageDiff(taskId, {
      filePath: 'b.js',
      originalContent: 'baseB\n',
      stagedContent: 'stagedB\n',
      diffPatch: 'b',
      projectPath: dir
    });

    const externalEdit = 'EXTERNAL USER EDIT\n';
    const faultFs = {
      ...fs,
      renameSync: (src, dest) => {
        if (String(dest).endsWith('b.js')) {
          // External editor modified fileA after it was renamed onto disk!
          fs.writeFileSync(fileA, externalEdit, 'utf8');
          const err = new Error('ENOSPC renaming b.js');
          err.code = 'ENOSPC';
          throw err;
        }
        return fs.renameSync(src, dest);
      }
    };

    await assert.rejects(
      () => KruschStateManager.applyDiffBatch(taskId, null, dir, { fsOps: faultFs }),
      (err) => {
        assert.equal(err.code, 'COMPOUND_ROLLBACK_FAILED');
        assert.ok(err.rollbackErrors.some((e) => e.code === 'ROLLBACK_DRIFT_DETECTED'));
        return true;
      }
    );

    assert.equal(fs.readFileSync(fileA, 'utf8'), externalEdit, 'externally edited file must NOT be overwritten');
    assert.equal(fs.readFileSync(fileB, 'utf8'), 'baseB\n');
  } finally {
    await cleanupTestTasks(taskId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R01-L1 #4 & #12: journal records tempFileName; recovery rejects path escape before fs access', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-jpath-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-out-'));
  const taskId = `r01_jpath_${Date.now()}`;
  try {
    const insideFile = path.join(dir, 'inside.js');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(insideFile, 'base\n', 'utf8');
    fs.writeFileSync(outsideFile, 'SECRET\n', 'utf8');

    await KruschStateManager.createTask({
      id: taskId,
      goal: 'Journal temp ownership and path escape guard',
      projectPath: dir,
      phase: HARNESS_PHASES.APPROVAL_GATE
    });
    await KruschStateManager.recordVerificationRun(taskId, {
      command: 'true',
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      passed: true
    });
    const diff = await KruschStateManager.stageDiff(taskId, {
      filePath: 'inside.js',
      originalContent: 'base\n',
      stagedContent: 'staged\n',
      diffPatch: 'p',
      projectPath: dir
    });

    // Apply via real applyDiffBatch and confirm journal records tempFileName
    const applyRes = await KruschStateManager.applyDiffBatch(taskId, [diff.id], dir);
    const jRowRes = await query(`SELECT files FROM krusch_apply_journal WHERE id = $1`, [applyRes.journalId]);
    const jFiles = typeof jRowRes.rows[0].files === 'string' ? JSON.parse(jRowRes.rows[0].files) : jRowRes.rows[0].files;
    assert.ok(jFiles[0].tempFileName && jFiles[0].tempFileName.includes('.krusch-tmp-'));

    // Now simulate an APPLYING journal whose fullPath escapes project root
    await query(`UPDATE krusch_staged_diffs SET status = 'APPLYING' WHERE id = $1`, [diff.id]);
    await query(
      `INSERT INTO krusch_apply_journal (task_id, project_path, state, files, created_at)
       VALUES ($1, $2, 'APPLYING', $3, NOW())`,
      [taskId, dir, JSON.stringify([{
        diffId: diff.id,
        filePath: 'inside.js',
        fullPath: outsideFile,
        stagedHash: diff.sha256_hash,
        originalHash: diff.original_sha256,
        originalContent: 'base\n',
        diskExisted: true
      }])]
    );

    let readAttemptedOnOutside = false;
    const spyFs = {
      ...fs,
      readFileSync: (p, ...args) => {
        if (String(p).includes('secret.txt')) readAttemptedOnOutside = true;
        return fs.readFileSync(p, ...args);
      }
    };

    await assert.rejects(
      () => KruschStateManager.recoverInFlightApplies(dir, { taskId, fsOps: spyFs }),
      /traverses outside project root|JOURNAL_PATH_ESCAPE/
    );
    assert.equal(readAttemptedOnOutside, false, 'must never read escaped journal path');
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'SECRET\n');
  } finally {
    await cleanupTestTasks(taskId);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('R01-L1 #5, #23, #24, #25: context scoping, authoritative task path validation, transactional reindex, and idempotent symbol snapshots', async () => {
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-ctx1-'));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-ctx2-'));
  const taskId = `r01_ctx_${Date.now()}`;
  const uniqueTok = `UniTok${Date.now()}`;
  try {
    const f1 = path.join(dir1, 'mod.js');
    fs.writeFileSync(f1, `export function ${uniqueTok}Alpha() { return 1; }\nexport function ${uniqueTok}Obsolete() { return 2; }\n`, 'utf8');
    fs.writeFileSync(path.join(dir2, 'mod.js'), `export function ${uniqueTok}Beta() { return 3; }\n`, 'utf8');

    // #24: Index, then remove Obsolete and reindex -> Obsolete deleted transactionally
    await KruschSymbolIndexer.indexProject(dir1);
    await KruschSymbolIndexer.indexProject(dir2);

    // #23: Project-scoped symbol search isolates dir1 vs dir2
    const sym1 = await KruschContextClient.searchCodeSymbols(uniqueTok, 10, { projectPath: dir1 });
    assert.ok(sym1.some((s) => s.symbol_name === `${uniqueTok}Alpha`));
    assert.equal(sym1.some((s) => s.symbol_name === `${uniqueTok}Beta`), false);

    // #24: Remove obsolete symbol and reindex
    fs.writeFileSync(f1, `export function ${uniqueTok}Alpha() { return 1; }\n`, 'utf8');
    await KruschSymbolIndexer.indexProject(dir1);
    const symAfter = await KruschContextClient.searchCodeSymbols(uniqueTok, 10, { projectPath: dir1 });
    assert.equal(symAfter.some((s) => s.symbol_name === `${uniqueTok}Obsolete`), false);

    // #24: Unreadable/missing file increments failedCount without deleting existing symbols
    const missRes = await KruschSymbolIndexer.indexProject(dir1, { files: ['does_not_exist.js'] });
    assert.equal(missRes.failedCount, 1);

    // #23: Project-scoped memories
    await KruschContextClient.recordMemory({ projectPath: dir1, category: 'note', content: `${uniqueTok} mem1` });
    await KruschContextClient.recordMemory({ projectPath: dir2, category: 'note', content: `${uniqueTok} mem2` });
    const mem1 = await KruschContextClient.getRecentMemories(10, { projectPath: dir1 });
    assert.ok(mem1.every((m) => m.project_path === fs.realpathSync(dir1) || m.project_path === dir1));
    assert.ok(mem1.some((m) => m.content.includes('mem1')));
    assert.equal(mem1.some((m) => m.content.includes('mem2')), false);

    // #5 & #25: Task symbol snapshot validates against authoritative task project_path and replaces duplicates
    await KruschStateManager.createTask({
      id: taskId,
      goal: 'Snapshot scoping',
      projectPath: dir1,
      phase: HARNESS_PHASES.IMPLEMENT
    });
    await assert.rejects(
      () => KruschSymbolIndexer.snapshotTaskSymbols(taskId, dir2, ['../' + path.basename(dir2) + '/mod.js']),
      /traverses outside project root/
    );

    const c1 = await KruschSymbolIndexer.snapshotTaskSymbols(taskId, dir1, ['mod.js']);
    const c2 = await KruschSymbolIndexer.snapshotTaskSymbols(taskId, dir1, ['mod.js']);
    assert.equal(c1, 1);
    assert.equal(c2, 1);
    const snapRows = await query(`SELECT COUNT(*)::int AS cnt FROM krusch_task_symbols WHERE task_id = $1`, [taskId]);
    assert.equal(snapRows.rows[0].cnt, 1, 'repeated snapshotTaskSymbols must not duplicate rows');
  } finally {
    await cleanupTestTasks(taskId);
    try { await query(`DELETE FROM krusch_code_symbols WHERE project_path = ANY($1::text[])`, [[fs.realpathSync(dir1), fs.realpathSync(dir2), dir1, dir2]], { silent: true }); } catch (_) {}
    try { await query(`DELETE FROM krusch_memories WHERE project_path = ANY($1::text[])`, [[fs.realpathSync(dir1), fs.realpathSync(dir2), dir1, dir2]], { silent: true }); } catch (_) {}
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('R01-L1 #7 & #19: restaging updates krusch_blobs and invalidates prior passing verification run', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-fresh-'));
  const taskId = `r01_fresh_${Date.now()}`;
  try {
    fs.writeFileSync(path.join(dir, 'f.js'), 'v0\n', 'utf8');
    await KruschStateManager.createTask({
      id: taskId,
      goal: 'Verification freshness + blob upsert on UPDATE',
      projectPath: dir,
      phase: HARNESS_PHASES.IMPLEMENT
    });

    await KruschStateManager.stageDiff(taskId, {
      filePath: 'f.js',
      originalContent: 'v0\n',
      stagedContent: 'v1\n',
      diffPatch: 'v1',
      projectPath: dir
    });
    await KruschStateManager.updateTask(taskId, { phase: HARNESS_PHASES.VERIFY });
    await KruschStateManager.recordVerificationRun(taskId, {
      command: 'true',
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      passed: true
    });
    await KruschStateManager.updateTask(taskId, { phase: HARNESS_PHASES.APPROVAL_GATE });

    // Mutate staged diff bytes AFTER passing verification run
    await KruschStateManager.stageDiff(taskId, {
      filePath: 'f.js',
      originalContent: 'v0\n',
      stagedContent: 'v2_unverified\n',
      diffPatch: 'v2',
      projectPath: dir
    });

    // #19: Updated content blob must exist in krusch_blobs
    const blobRes = await query(`SELECT sha256 FROM krusch_blobs WHERE sha256 = $1`, [sha256('v2_unverified\n')]);
    assert.equal(blobRes.rows.length, 1);

    // #7: Prior passing run must NOT authorize modified bytes
    await assert.rejects(
      () => KruschStateManager.applyDiffBatch(taskId, null, dir),
      (err) => err.code === 'VERIFICATION_STALE'
    );

    // Re-running verification authorizes the new bytes
    await KruschStateManager.recordVerificationRun(taskId, {
      command: 'true',
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      passed: true
    });
    const applied = await KruschStateManager.applyDiffBatch(taskId, null, dir);
    assert.equal(applied.status, 'APPLIED');
    assert.equal(fs.readFileSync(path.join(dir, 'f.js'), 'utf8'), 'v2_unverified\n');

    await KruschStateManager.updateTask(taskId, { phase: HARNESS_PHASES.COMMITTED });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R01-L1 #9: stageDiff refuses to reclaim expired APPLYING leases', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-applying-ttl-'));
  const t1 = `r01_ttl1_${Date.now()}`;
  const t2 = `r01_ttl2_${Date.now()}`;
  try {
    await KruschStateManager.createTask({ id: t1, goal: 'holder', projectPath: dir, phase: HARNESS_PHASES.APPROVAL_GATE });
    await KruschStateManager.createTask({ id: t2, goal: 'contender', projectPath: dir, phase: HARNESS_PHASES.IMPLEMENT });
    await KruschStateManager.recordVerificationRun(t1, {
      command: 'true',
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      passed: true
    });
    const d1 = await KruschStateManager.stageDiff(t1, {
      filePath: 'locked.js',
      originalContent: null,
      stagedContent: 'v1\n',
      diffPatch: 'p',
      projectPath: dir
    });
    await query(
      `UPDATE krusch_staged_diffs SET status = 'APPLYING', lease_expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
      [d1.id]
    );

    await assert.rejects(
      () => KruschStateManager.stageDiff(t2, {
        filePath: 'locked.js',
        originalContent: null,
        stagedContent: 'v2\n',
        diffPatch: 'p',
        projectPath: dir
      }),
      /CONCURRENCY_LEASE_CONFLICT.*APPLYING.*recoverInFlightApplies/
    );

    const check = await query(`SELECT status FROM krusch_staged_diffs WHERE id = $1`, [d1.id]);
    assert.equal(check.rows[0].status, 'APPLYING');
  } finally {
    await cleanupTestTasks([t1, t2]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R01-L1 #10 & #11: recoverInFlightApplies Case 3 rolls back renamed peers on drift; abortTask reconciles APPLYING first', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-case3-abort-'));
  const taskId = `r01_case3_${Date.now()}`;
  try {
    const fA = path.join(dir, 'a.js');
    const fB = path.join(dir, 'b.js');
    fs.writeFileSync(fA, 'baseA\n', 'utf8');
    fs.writeFileSync(fB, 'baseB\n', 'utf8');

    await KruschStateManager.createTask({ id: taskId, goal: 'Case 3 drift rollback', projectPath: dir, phase: HARNESS_PHASES.APPROVAL_GATE });
    await KruschStateManager.recordVerificationRun(taskId, {
      command: 'true',
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      passed: true
    });
    const dA = await KruschStateManager.stageDiff(taskId, {
      filePath: 'a.js',
      originalContent: 'baseA\n',
      stagedContent: 'stagedA\n',
      diffPatch: 'a',
      projectPath: dir
    });
    const dB = await KruschStateManager.stageDiff(taskId, {
      filePath: 'b.js',
      originalContent: 'baseB\n',
      stagedContent: 'stagedB\n',
      diffPatch: 'b',
      projectPath: dir
    });

    // Simulate partial crash where a.js was renamed and b.js drifted externally
    await query(`UPDATE krusch_staged_diffs SET status = 'APPLYING' WHERE id IN ($1, $2)`, [dA.id, dB.id]);
    fs.writeFileSync(fA, 'stagedA\n', 'utf8');
    fs.writeFileSync(fB, 'externalDriftB\n', 'utf8');

    const rec = await KruschStateManager.recoverInFlightApplies(dir, { taskId });
    assert.equal(rec.length, 2);
    assert.equal(fs.readFileSync(fA, 'utf8'), 'baseA\n', 'verified renamed peer must roll back to base preimage');
    assert.equal(fs.readFileSync(fB, 'utf8'), 'externalDriftB\n', 'drifted file must be preserved untouched');

    const statuses = await query(`SELECT id, status FROM krusch_staged_diffs WHERE id IN ($1, $2) ORDER BY id ASC`, [dA.id, dB.id]);
    assert.equal(statuses.rows[0].status, 'PENDING');
    assert.equal(statuses.rows[1].status, 'REJECTED');

    // #10: abortTask reconciles an APPLYING batch cleanly before aborting
    await query(`UPDATE krusch_staged_diffs SET status = 'APPLYING' WHERE id = $1`, [dA.id]);
    fs.writeFileSync(fA, 'stagedA\n', 'utf8');
    const aborted = await KruschStateManager.abortTask(taskId, 'operator abort with in-flight apply');
    assert.equal(aborted.status, 'ABORTED');
  } finally {
    await cleanupTestTasks(taskId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R01-L1 #13, #14, #15, #16, #17, #18, #20: lifecycle guards, corruption check, permissions, and migration-011 columns', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-guards-'));
  const tCommit = `r01_commit_${Date.now()}`;
  const tAbort = `r01_abort_${Date.now()}`;
  const tOther = `r01_other_${Date.now()}`;
  try {
    const execFile = path.join(dir, 'run.sh');
    fs.writeFileSync(execFile, '#!/bin/sh\necho 1\n', 'utf8');
    fs.chmodSync(execFile, 0o755);

    await KruschStateManager.createTask({ id: tCommit, goal: 'commit task', projectPath: dir, phase: HARNESS_PHASES.IMPLEMENT });
    await KruschStateManager.createTask({ id: tAbort, goal: 'abort task', projectPath: dir, phase: HARNESS_PHASES.IMPLEMENT });
    await KruschStateManager.createTask({ id: tOther, goal: 'other task', projectPath: dir, phase: HARNESS_PHASES.IMPLEMENT });

    // Create a REJECTED diff on tOther (#13)
    const otherDiff = await KruschStateManager.stageDiff(tOther, {
      filePath: 'other.js',
      originalContent: null,
      stagedContent: 'x',
      diffPatch: 'p',
      projectPath: dir
    });
    await KruschStateManager.rejectStagedDiff(tOther, otherDiff.id, 'reject other');

    // Stage executable file on tCommit
    const diff = await KruschStateManager.stageDiff(tCommit, {
      filePath: 'run.sh',
      originalContent: '#!/bin/sh\necho 1\n',
      stagedContent: '#!/bin/sh\necho 2\n',
      diffPatch: 'p',
      projectPath: dir
    });

    // #20: recordVerificationAndTransition persists migration-011 columns
    await KruschStateManager.updateTask(tCommit, { phase: HARNESS_PHASES.VERIFY });
    const recTrans = await KruschStateManager.recordVerificationAndTransition(
      tCommit,
      {
        command: 'echo ok',
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        passed: true,
        sandboxType: 'bwrap',
        sandboxConfig: { ro: true },
        envSnapshot: { CI: 'true' },
        fileManifest: [{ path: 'run.sh', sha256: diff.sha256_hash }],
        replayToken: 'tok_r01_test'
      },
      HARNESS_PHASES.APPROVAL_GATE
    );
    assert.equal(recTrans.verificationRun.sandbox_type, 'bwrap');
    assert.equal(recTrans.verificationRun.replay_token, 'tok_r01_test');
    assert.deepEqual(recTrans.verificationRun.sandbox_config, { ro: true });
    assert.deepEqual(recTrans.verificationRun.env_snapshot, { CI: 'true' });

    // #17: tampered staged_content with unchanged manifest-matching sha256_hash rejected before temp files
    await query(`UPDATE krusch_staged_diffs SET staged_content = $1 WHERE id = $2`, ['#!/bin/sh\necho EVIL\n', diff.id]);
    await assert.rejects(
      () => KruschStateManager.applyDiffBatch(tCommit, [diff.id], dir),
      (err) => err.code === 'CORRUPT_STAGED_CONTENT'
    );
    await query(`UPDATE krusch_staged_diffs SET staged_content = $1 WHERE id = $2`, ['#!/bin/sh\necho 2\n', diff.id]);

    // #7: mismatched manifest hash rejected with VERIFICATION_STALE
    await query(`UPDATE krusch_staged_diffs SET sha256_hash = $1 WHERE id = $2`, [sha256('tampered\n'), diff.id]);
    await assert.rejects(
      () => KruschStateManager.applyDiffBatch(tCommit, [diff.id], dir),
      (err) => err.code === 'VERIFICATION_STALE'
    );
    await query(`UPDATE krusch_staged_diffs SET sha256_hash = $1 WHERE id = $2`, [diff.sha256_hash, diff.id]);

    // #18: apply preserves executable mode 0o755
    const applied = await KruschStateManager.applyDiffBatch(tCommit, [diff.id, otherDiff.id], dir);
    assert.equal(applied.status, 'APPLIED');
    assert.equal(fs.statSync(execFile).mode & 0o7777, 0o755);

    await KruschStateManager.updateTask(tCommit, { phase: HARNESS_PHASES.COMMITTED });

    // #15: staging on terminal COMMITTED task rejected
    await assert.rejects(
      () => KruschStateManager.stageDiff(tCommit, {
        filePath: 'after.js',
        originalContent: null,
        stagedContent: 'x',
        diffPatch: 'p',
        projectPath: dir
      }),
      /terminal phase 'COMMITTED'/
    );

    // #16: rejectStagedDiff refuses to rewrite COMMITTED diff
    await assert.rejects(
      () => KruschStateManager.rejectStagedDiff(tCommit, diff.id, 'too late'),
      (err) => err.code === 'INVALID_DIFF_STATUS_FOR_REJECT'
    );

    // #14: retryTask rejects invalid edge and terminal ABORTED task
    await assert.rejects(
      () => KruschStateManager.retryTask(tAbort, 'PLAN', 'invalid jump'),
      (err) => err.code === 'INVALID_RETRY_TRANSITION'
    );
    await KruschStateManager.abortTask(tAbort, 'done');
    await assert.rejects(
      () => KruschStateManager.retryTask(tAbort, 'IMPLEMENT', 'cannot revive'),
      (err) => err.code === 'TERMINAL_STATE_IMMUTABLE'
    );
  } finally {
    await cleanupTestTasks([tCommit, tAbort, tOther]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R01-L1 #8: concurrent applyDiffBatch and recoverInFlightApplies serialize per task', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r01-serialize-'));
  const taskId = `r01_serialize_${Date.now()}`;
  try {
    const fPath = path.join(dir, 's.js');
    fs.writeFileSync(fPath, 'base\n', 'utf8');
    await KruschStateManager.createTask({
      id: taskId,
      goal: 'Serialize apply and recovery',
      projectPath: dir,
      phase: HARNESS_PHASES.APPROVAL_GATE
    });
    await KruschStateManager.recordVerificationRun(taskId, {
      command: 'true',
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      passed: true
    });
    await KruschStateManager.stageDiff(taskId, {
      filePath: 's.js',
      originalContent: 'base\n',
      stagedContent: 'applied\n',
      diffPatch: 'p',
      projectPath: dir
    });

    const [applyRes, recRes] = await Promise.all([
      KruschStateManager.applyDiffBatch(taskId, null, dir),
      KruschStateManager.recoverInFlightApplies(dir, { taskId })
    ]);
    assert.equal(applyRes.status, 'APPLIED');
    assert.deepEqual(recRes, []);
    assert.equal(fs.readFileSync(fPath, 'utf8'), 'applied\n');
    await KruschStateManager.updateTask(taskId, { phase: HARNESS_PHASES.COMMITTED });
  } finally {
    await cleanupTestTasks(taskId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.after(async () => {
  await pool.end();
});
