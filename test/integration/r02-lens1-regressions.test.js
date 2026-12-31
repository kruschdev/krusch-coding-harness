import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { query, pool } from '../../src/brain/pool.js';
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
    try { await query(`DELETE FROM krusch_apply_journal WHERE task_id = $1`, [id], { silent: true }); } catch (_) {}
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

test('R02-L1 #3: snapshotTaskSymbols and assembleTaskContext require authoritative task row instead of falling back', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-notask-'));
  const missingTaskId = `r02_missing_${Date.now()}`;
  try {
    fs.writeFileSync(path.join(dir, 'secret.js'), 'export function secretFn() { return 1; }\n', 'utf8');

    await assert.rejects(
      () => KruschSymbolIndexer.snapshotTaskSymbols(missingTaskId, dir, ['secret.js']),
      (err) => err.code === 'TASK_NOT_FOUND'
    );

    await assert.rejects(
      () => KruschContextClient.assembleTaskContext(missingTaskId, dir),
      (err) => err.code === 'TASK_NOT_FOUND'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R02-L1 #4: canonical projectPath unifies symlinked and relative keys across indexer and memories', async () => {
  const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-realproj-'));
  const symlinkParent = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-symparent-'));
  const linkDir = path.join(symlinkParent, 'linkproj');
  const uniqueTok = `SymCanon${Date.now()}`;
  try {
    fs.symlinkSync(realDir, linkDir);
    fs.writeFileSync(path.join(realDir, 'api.js'), `export function ${uniqueTok}Endpoint() { return true; }\n`, 'utf8');

    // Index via symlink path, query via real path
    await KruschSymbolIndexer.indexProject(linkDir);
    const syms = await KruschContextClient.searchCodeSymbols(uniqueTok, 10, { projectPath: realDir });
    assert.equal(syms.length, 1);
    assert.equal(syms[0].symbol_name, `${uniqueTok}Endpoint`);

    // Write memory via symlink path, read via real path
    const mem = await KruschContextClient.recordMemory({
      projectPath: linkDir,
      category: 'decision',
      content: `${uniqueTok} canonical memory`
    });
    assert.equal(mem.project_path, fs.realpathSync(realDir));
    const fetched = await KruschContextClient.getRecentMemories(5, { projectPath: realDir });
    assert.ok(fetched.some((m) => m.content.includes(`${uniqueTok} canonical memory`)));
  } finally {
    const canonical = fs.existsSync(realDir) ? fs.realpathSync(realDir) : realDir;
    try { await query(`DELETE FROM krusch_code_symbols WHERE project_path = ANY($1::text[])`, [[canonical, realDir, linkDir]], { silent: true }); } catch (_) {}
    try { await query(`DELETE FROM krusch_memories WHERE project_path = ANY($1::text[])`, [[canonical, realDir, linkDir]], { silent: true }); } catch (_) {}
    fs.rmSync(symlinkParent, { recursive: true, force: true });
    fs.rmSync(realDir, { recursive: true, force: true });
  }
});

test('R02-L1 #5: assembleTaskContext filters krusch_task_symbols strictly by validated scopedFiles', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-scope-'));
  const taskId = `r02_scope_${Date.now()}`;
  try {
    fs.writeFileSync(path.join(dir, 'in_scope.js'), 'export function inScopeFn() { return 1; }\n', 'utf8');
    await KruschStateManager.createTask({
      id: taskId,
      goal: 'Scoped symbols only',
      projectPath: dir,
      phase: HARNESS_PHASES.IMPLEMENT
    });

    // Seed an out-of-scope symbol directly in krusch_task_symbols
    await query(
      `INSERT INTO krusch_task_symbols (task_id, file_path, symbol_name, symbol_type, start_line, end_line, signature)
       VALUES ($1, 'stale_out_of_scope.js', 'staleSymbol', 'function', 1, 1, 'function staleSymbol()')`,
      [taskId]
    );

    // With zero scopedFiles, must return [] immediately (no stale symbols leaked)
    const emptyCtx = await KruschContextClient.assembleTaskContext(taskId, dir);
    assert.deepEqual(emptyCtx.scopedFiles, []);
    assert.deepEqual(emptyCtx.symbols, []);

    // With in_scope.js staged, must return only inScopeFn (excluding stale_out_of_scope.js)
    await KruschStateManager.stageDiff(taskId, {
      filePath: 'in_scope.js',
      originalContent: 'export function inScopeFn() { return 1; }\n',
      stagedContent: 'export function inScopeFn() { return 2; }\n',
      diffPatch: 'p',
      projectPath: dir
    });
    const scopedCtx = await KruschContextClient.assembleTaskContext(taskId, dir);
    assert.deepEqual(scopedCtx.scopedFiles, ['in_scope.js']);
    assert.ok(scopedCtx.symbols.some((s) => s.symbol_name === 'inScopeFn'));
    assert.equal(scopedCtx.symbols.some((s) => s.symbol_name === 'staleSymbol'), false);
  } finally {
    await cleanupTestTasks(taskId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R02-L1 #6: recoverInFlightApplies locks FOR UPDATE and refuses APPLIED promotion on hash or staged_content mismatch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-reval-'));
  const taskId = `r02_reval_${Date.now()}`;
  try {
    const fPath = path.join(dir, 'mod.js');
    fs.writeFileSync(fPath, 'staged\n', 'utf8');

    await KruschStateManager.createTask({
      id: taskId,
      goal: 'Recovery hash revalidation',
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
      filePath: 'mod.js',
      originalContent: 'base\n',
      stagedContent: 'staged\n',
      diffPatch: 'p',
      projectPath: dir
    });

    await query(`UPDATE krusch_staged_diffs SET status = 'APPLYING' WHERE id = $1`, [diff.id]);
    await query(
      `INSERT INTO krusch_apply_journal (task_id, project_path, state, files, created_at)
       VALUES ($1, $2, 'APPLYING', $3, NOW())`,
      [taskId, fs.realpathSync(dir), JSON.stringify([{
        diffId: diff.id,
        filePath: 'mod.js',
        fullPath: path.join(fs.realpathSync(dir), 'mod.js'),
        stagedHash: sha256('staged\n'),
        originalHash: sha256('base\n'),
        originalContent: 'base\n',
        diskExisted: true,
        wasSymlink: false
      }])]
    );

    // Tamper staged_content in DB while keeping sha256_hash equal to disk/journal
    await query(`UPDATE krusch_staged_diffs SET staged_content = $1 WHERE id = $2`, ['TAMPERED\n', diff.id]);

    const res = await KruschStateManager.recoverInFlightApplies(dir, { taskId });
    assert.equal(res.length, 1);
    assert.equal(res[0].outcome, 'RECOVERY_DEFERRED_INTEGRITY_ERROR');

    const checkDiff = await query(`SELECT status FROM krusch_staged_diffs WHERE id = $1`, [diff.id]);
    assert.equal(checkDiff.rows[0].status, 'APPLYING', 'mismatched row must NOT be promoted to APPLIED');

    const checkJournal = await query(`SELECT state, error_message FROM krusch_apply_journal WHERE task_id = $1`, [taskId]);
    assert.equal(checkJournal.rows[0].state, 'APPLYING');
    assert.match(checkJournal.rows[0].error_message, /RECOVERY_HASH_MISMATCH/);

    // Restore staged_content and confirm recovery promotes cleanly
    await query(`UPDATE krusch_staged_diffs SET staged_content = $1 WHERE id = $2`, ['staged\n', diff.id]);
    const healed = await KruschStateManager.recoverInFlightApplies(dir, { taskId });
    assert.equal(healed.length, 1);
    assert.equal(healed[0].outcome, 'APPLIED');
  } finally {
    await cleanupTestTasks(taskId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R02-L1 #9: concurrent indexProject and snapshotTaskSymbols serialize cleanly without duplicates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-conc-sym-'));
  const taskId = `r02_conc_sym_${Date.now()}`;
  try {
    fs.writeFileSync(
      path.join(dir, 'conc.js'),
      'export function alpha() { return 1; }\nexport function beta() { return 2; }\n',
      'utf8'
    );
    await KruschStateManager.createTask({
      id: taskId,
      goal: 'Concurrent symbol replacement',
      projectPath: dir,
      phase: HARNESS_PHASES.IMPLEMENT
    });

    await Promise.all([
      KruschSymbolIndexer.indexProject(dir),
      KruschSymbolIndexer.indexProject(dir),
      KruschSymbolIndexer.indexProject(dir)
    ]);
    await Promise.all([
      KruschSymbolIndexer.snapshotTaskSymbols(taskId, dir, ['conc.js']),
      KruschSymbolIndexer.snapshotTaskSymbols(taskId, dir, ['conc.js']),
      KruschSymbolIndexer.snapshotTaskSymbols(taskId, dir, ['conc.js'])
    ]);

    const taskSyms = await query(
      `SELECT COUNT(*)::int AS cnt FROM krusch_task_symbols WHERE task_id = $1 AND file_path = 'conc.js'`,
      [taskId]
    );
    assert.equal(taskSyms.rows[0].cnt, 2, 'concurrent snapshotTaskSymbols must leave exactly 2 rows');
  } finally {
    await cleanupTestTasks(taskId);
    try { await query(`DELETE FROM krusch_code_symbols WHERE project_path = ANY($1::text[])`, [[fs.realpathSync(dir), dir]], { silent: true }); } catch (_) {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R02-L1 #13 (Cross-lens L2 #4 & #9): retryTask resets verifyFailureRevisits; ABORTED -> ABORTED is idempotent under FOR UPDATE', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-xlens-'));
  const taskId = `r02_xlens_${Date.now()}`;
  try {
    await KruschStateManager.createTask({
      id: taskId,
      goal: 'Retry metadata reset and idempotent abort',
      projectPath: dir,
      phase: HARNESS_PHASES.VERIFY,
      metadata: { verifyFailureRevisits: 3, keepMe: 'yes' }
    });
    await query(`UPDATE krusch_tasks SET phase_revisits = 3 WHERE id = $1`, [taskId]);

    await KruschStateManager.retryTask(taskId, 'IMPLEMENT', 'operator reset');
    const afterRetry = await KruschStateManager.getTask(taskId);
    assert.equal(afterRetry.phase, 'IMPLEMENT');
    assert.equal(afterRetry.phase_revisits, 0);
    assert.equal(afterRetry.metadata.verifyFailureRevisits, 0);
    assert.equal(afterRetry.metadata.keepMe, 'yes');

    // Transition to ABORTED, then invoke concurrent ABORTED -> ABORTED transitions
    await KruschStateManager.atomicTransitionPhase(taskId, HARNESS_PHASES.ABORTED, ['IMPLEMENT']);
    const [r1, r2] = await Promise.all([
      KruschStateManager.atomicTransitionPhase(taskId, HARNESS_PHASES.ABORTED, ['IMPLEMENT']),
      KruschStateManager.atomicTransitionPhase(taskId, HARNESS_PHASES.ABORTED, ['VERIFY'])
    ]);
    assert.equal(r1.from, 'ABORTED');
    assert.equal(r1.to, 'ABORTED');
    assert.equal(r1.idempotent, true);
    assert.equal(r2.from, 'ABORTED');
    assert.equal(r2.to, 'ABORTED');
    assert.equal(r2.idempotent, true);
  } finally {
    await cleanupTestTasks(taskId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R02-L1 #7: concurrent applyDiffBatch equal to pool size does not deadlock waiting for a second client', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r02-pool-'));
  const taskIds = [];
  try {
    // Run 10 concurrent applyDiffBatch calls (matching pg.Pool max: 10)
    const count = 10;
    for (let i = 0; i < count; i++) {
      const tid = `r02_pool_${Date.now()}_${i}`;
      taskIds.push(tid);
      const fileName = `f_${i}.js`;
      fs.writeFileSync(path.join(dir, fileName), `base_${i}\n`, 'utf8');
      await KruschStateManager.createTask({
        id: tid,
        goal: `Pool exhaustion check ${i}`,
        projectPath: dir,
        phase: HARNESS_PHASES.APPROVAL_GATE
      });
      await KruschStateManager.recordVerificationRun(tid, {
        command: 'true',
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        passed: true
      });
      await KruschStateManager.stageDiff(tid, {
        filePath: fileName,
        originalContent: `base_${i}\n`,
        stagedContent: `applied_${i}\n`,
        diffPatch: 'p',
        projectPath: dir
      });
    }

    const results = await Promise.all(
      taskIds.map((tid) => KruschStateManager.applyDiffBatch(tid, null, dir))
    );
    assert.equal(results.length, count);
    assert.ok(results.every((r) => r.status === 'APPLIED'));
  } finally {
    await cleanupTestTasks(taskIds);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R03-L1 #4: assembleTaskContext never uses unrestricted queryText fallback for empty or non-empty scopedFiles', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r03-nofallback-'));
  const taskId = `r03_nofallback_${Date.now()}`;
  const tok = `UnrelatedTok${Date.now()}`;
  try {
    const realDir = fs.realpathSync(dir);
    fs.writeFileSync(path.join(realDir, 'unrelated.js'), `export function ${tok}Fn() { return 1; }\n`, 'utf8');
    fs.writeFileSync(path.join(realDir, 'scoped_empty.js'), '// comment only, zero symbols\n', 'utf8');
    await KruschSymbolIndexer.indexProject(realDir);

    await KruschStateManager.createTask({
      id: taskId,
      goal: 'No queryText fallback',
      projectPath: realDir,
      phase: HARNESS_PHASES.IMPLEMENT
    });

    // Empty scopedFiles + matching queryText must still return []
    const emptyCtx = await KruschContextClient.assembleTaskContext(taskId, realDir, { queryText: tok });
    assert.deepEqual(emptyCtx.scopedFiles, []);
    assert.deepEqual(emptyCtx.symbols, []);

    // Non-empty scopedFiles with zero extracted symbols + matching queryText must still return []
    await KruschStateManager.stageDiff(taskId, {
      filePath: 'scoped_empty.js',
      originalContent: '// comment only, zero symbols\n',
      stagedContent: '// updated comment only\n',
      diffPatch: 'p',
      projectPath: realDir
    });
    const scopedCtx = await KruschContextClient.assembleTaskContext(taskId, realDir, { queryText: tok });
    assert.deepEqual(scopedCtx.scopedFiles, ['scoped_empty.js']);
    assert.deepEqual(scopedCtx.symbols, []);
  } finally {
    const canonical = fs.existsSync(dir) ? fs.realpathSync(dir) : dir;
    try { await query(`DELETE FROM krusch_code_symbols WHERE project_path = ANY($1::text[])`, [[canonical, dir]], { silent: true }); } catch (_) {}
    await cleanupTestTasks(taskId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R03-L1 #5: recoverInFlightApplies Case 1 defers promotion if any active journal member is REJECTED or missing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r03-jmem-'));
  const taskIdRej = `r03_jmem_rej_${Date.now()}`;
  const taskIdMiss = `r03_jmem_miss_${Date.now()}`;
  try {
    const realDir = fs.realpathSync(dir);
    fs.writeFileSync(path.join(realDir, 'a.js'), 'staged_a\n', 'utf8');
    fs.writeFileSync(path.join(realDir, 'b.js'), 'staged_b\n', 'utf8');

    // Subcase A: diffB is REJECTED while diffA is APPLYING and renamed
    await KruschStateManager.createTask({
      id: taskIdRej,
      goal: 'Journal membership REJECTED member',
      projectPath: realDir,
      phase: HARNESS_PHASES.APPROVAL_GATE
    });
    await KruschStateManager.recordVerificationRun(taskIdRej, {
      command: 'true',
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      passed: true
    });
    const d1 = await KruschStateManager.stageDiff(taskIdRej, {
      filePath: 'a.js',
      originalContent: 'base_a\n',
      stagedContent: 'staged_a\n',
      diffPatch: 'p1',
      projectPath: realDir
    });
    const d2 = await KruschStateManager.stageDiff(taskIdRej, {
      filePath: 'b.js',
      originalContent: 'base_b\n',
      stagedContent: 'staged_b\n',
      diffPatch: 'p2',
      projectPath: realDir
    });
    await query(`UPDATE krusch_staged_diffs SET status = 'APPLYING' WHERE id = $1`, [d1.id]);
    await query(`UPDATE krusch_staged_diffs SET status = 'REJECTED' WHERE id = $1`, [d2.id]);
    await query(
      `INSERT INTO krusch_apply_journal (task_id, project_path, state, files, created_at)
       VALUES ($1, $2, 'APPLYING', $3, NOW())`,
      [taskIdRej, realDir, JSON.stringify([
        {
          diffId: d1.id, filePath: 'a.js', fullPath: path.join(realDir, 'a.js'),
          stagedHash: sha256('staged_a\n'), originalHash: sha256('base_a\n'),
          originalContent: 'base_a\n', diskExisted: true, wasSymlink: false
        },
        {
          diffId: d2.id, filePath: 'b.js', fullPath: path.join(realDir, 'b.js'),
          stagedHash: sha256('staged_b\n'), originalHash: sha256('base_b\n'),
          originalContent: 'base_b\n', diskExisted: true, wasSymlink: false
        }
      ])]
    );

    const rejRes = await KruschStateManager.recoverInFlightApplies(realDir, { taskId: taskIdRej });
    assert.equal(rejRes[0].outcome, 'RECOVERY_DEFERRED_INTEGRITY_ERROR');
    assert.match(rejRes[0].error, /RECOVERY_JOURNAL_MEMBER_INELIGIBLE/);
    assert.equal((await query(`SELECT status FROM krusch_staged_diffs WHERE id = $1`, [d1.id])).rows[0].status, 'APPLYING');
    assert.equal((await query(`SELECT state FROM krusch_apply_journal WHERE task_id = $1`, [taskIdRej])).rows[0].state, 'APPLYING');

    // Subcase B: journal references a missing diffId (use separate file c.js to avoid Subcase A APPLYING lease on a.js)
    fs.writeFileSync(path.join(realDir, 'c.js'), 'staged_c\n', 'utf8');
    await KruschStateManager.createTask({
      id: taskIdMiss,
      goal: 'Journal membership MISSING member',
      projectPath: realDir,
      phase: HARNESS_PHASES.APPROVAL_GATE
    });
    await KruschStateManager.recordVerificationRun(taskIdMiss, {
      command: 'true',
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      passed: true
    });
    const m1 = await KruschStateManager.stageDiff(taskIdMiss, {
      filePath: 'c.js',
      originalContent: 'base_c\n',
      stagedContent: 'staged_c\n',
      diffPatch: 'p1',
      projectPath: realDir
    });
    await query(`UPDATE krusch_staged_diffs SET status = 'APPLYING' WHERE id = $1`, [m1.id]);
    await query(
      `INSERT INTO krusch_apply_journal (task_id, project_path, state, files, created_at)
       VALUES ($1, $2, 'APPLYING', $3, NOW())`,
      [taskIdMiss, realDir, JSON.stringify([
        {
          diffId: m1.id, filePath: 'c.js', fullPath: path.join(realDir, 'c.js'),
          stagedHash: sha256('staged_c\n'), originalHash: sha256('base_c\n'),
          originalContent: 'base_c\n', diskExisted: true, wasSymlink: false
        },
        {
          diffId: 999999999, filePath: 'd.js', fullPath: path.join(realDir, 'd.js'),
          stagedHash: sha256('staged_d\n'), originalHash: sha256('base_d\n'),
          originalContent: 'base_d\n', diskExisted: true, wasSymlink: false
        }
      ])]
    );

    const missRes = await KruschStateManager.recoverInFlightApplies(realDir, { taskId: taskIdMiss });
    assert.equal(missRes[0].outcome, 'RECOVERY_DEFERRED_INTEGRITY_ERROR');
    assert.match(missRes[0].error, /RECOVERY_JOURNAL_MEMBER_MISSING/);
    assert.equal((await query(`SELECT status FROM krusch_staged_diffs WHERE id = $1`, [m1.id])).rows[0].status, 'APPLYING');
    assert.equal((await query(`SELECT state FROM krusch_apply_journal WHERE task_id = $1`, [taskIdMiss])).rows[0].state, 'APPLYING');
  } finally {
    await cleanupTestTasks([taskIdRej, taskIdMiss]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R03-L1 #1 & #3: applyDiffBatch rollback persists reserved temp name before write and blocks parent symlink swap', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r03-applyrb-'));
  const taskId = `r03_applyrb_${Date.now()}`;
  try {
    const projDir = path.join(root, 'proj');
    const subDir = path.join(projDir, 'sub');
    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'a.js'), 'base_a\n', 'utf8');
    fs.writeFileSync(path.join(subDir, 'b.js'), 'base_b\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'a.js'), 'OUTSIDE_KEEP\n', 'utf8');
    const realProj = fs.realpathSync(projDir);

    await KruschStateManager.createTask({
      id: taskId,
      goal: 'applyDiffBatch rollback guard and temp reservation',
      projectPath: realProj,
      phase: HARNESS_PHASES.APPROVAL_GATE
    });
    await KruschStateManager.recordVerificationRun(taskId, {
      command: 'true',
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      passed: true
    });
    const dA = await KruschStateManager.stageDiff(taskId, {
      filePath: 'sub/a.js',
      originalContent: 'base_a\n',
      stagedContent: 'staged_a\n',
      diffPatch: 'pa',
      projectPath: realProj
    });
    await KruschStateManager.stageDiff(taskId, {
      filePath: 'sub/b.js',
      originalContent: 'base_b\n',
      stagedContent: 'staged_b\n',
      diffPatch: 'pb',
      projectPath: realProj
    });

    let swapped = false;
    const spyFs = {
      ...fs,
      renameSync: (src, dst) => {
        if (String(dst) === path.join(realProj, 'sub/b.js')) {
          if (!swapped) {
            swapped = true;
            fs.renameSync(subDir, path.join(root, 'sub_old'));
            fs.symlinkSync(outsideDir, subDir);
          }
          const err = new Error('simulated ENOSPC on b.js rename');
          err.code = 'ENOSPC';
          throw err;
        }
        return fs.renameSync(src, dst);
      }
    };

    await assert.rejects(
      () => KruschStateManager.applyDiffBatch(taskId, null, realProj, { fsOps: spyFs }),
      (err) => err.code === 'COMPOUND_ROLLBACK_FAILED' &&
        Array.isArray(err.rollbackErrors) &&
        err.rollbackErrors.some((r) => r.code === 'JOURNAL_PATH_ESCAPE')
    );

    // Reserved rollback temp name must already be durably persisted in krusch_apply_journal
    const jRes = await query(`SELECT files FROM krusch_apply_journal WHERE task_id = $1`, [taskId]);
    const jFiles = typeof jRes.rows[0].files === 'string' ? JSON.parse(jRes.rows[0].files) : jRes.rows[0].files;
    const entryA = jFiles.find((e) => e.diffId === dA.id);
    assert.ok(entryA?.rollbackTempFileName, 'rollbackTempFileName must be persisted before rollback write');
    assert.equal(fs.readFileSync(path.join(outsideDir, 'a.js'), 'utf8'), 'OUTSIDE_KEEP\n');
  } finally {
    await cleanupTestTasks(taskId);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R03-L1 #7 (Cross-lens L2 #1): getTask includes ordered events from krusch_events', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r03-getevents-'));
  const taskId = `r03_getevents_${Date.now()}`;
  try {
    await KruschStateManager.createTask({
      id: taskId,
      goal: 'getTask events check',
      projectPath: dir,
      phase: HARNESS_PHASES.PLAN
    });
    await KruschStateManager.recordEvent(taskId, null, 'custom_first', { seq: 1 });
    await KruschStateManager.recordEvent(taskId, null, 'custom_second', { seq: 2 });

    const task = await KruschStateManager.getTask(taskId);
    assert.ok(Array.isArray(task.events), 'getTask must return an events array');
    assert.deepEqual(
      task.events.map((e) => e.event_type),
      ['custom_first', 'custom_second']
    );
    assert.equal(task.events[0].payload.seq, 1);
    assert.equal(task.events[1].payload.seq, 2);
  } finally {
    await cleanupTestTasks(taskId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R04-L1 #2 & #3: applyDiffBatch rollback preserves APPLYING on ENOENT restore fault and skips unlinking temps across swapped parent symlink', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'krusch-r04-apply-'));
  const taskIdEnoent = `r04_enoent_${Date.now()}`;
  const taskIdSwap = `r04_swap_${Date.now()}`;
  try {
    // Subcase A: ENOENT during rollback restore must NOT be suppressed (preserve APPLYING + COMPOUND_ROLLBACK_FAILED)
    const projA = path.join(root, 'projA');
    fs.mkdirSync(projA, { recursive: true });
    const realProjA = fs.realpathSync(projA);
    fs.writeFileSync(path.join(realProjA, 'a.js'), 'BASE_A\n', 'utf8');
    fs.writeFileSync(path.join(realProjA, 'b.js'), 'BASE_B\n', 'utf8');

    await KruschStateManager.createTask({
      id: taskIdEnoent, goal: 'R04 ENOENT rollback', projectPath: realProjA, phase: HARNESS_PHASES.APPROVAL_GATE
    });
    await KruschStateManager.recordVerificationRun(taskIdEnoent, {
      command: 'true', exitCode: 0, stdout: 'ok', stderr: '', passed: true
    });
    await KruschStateManager.stageDiff(taskIdEnoent, {
      filePath: 'a.js', originalContent: 'BASE_A\n', stagedContent: 'STAGED_A\n', diffPatch: 'p1', projectPath: realProjA
    });
    await KruschStateManager.stageDiff(taskIdEnoent, {
      filePath: 'b.js', originalContent: 'BASE_B\n', stagedContent: 'STAGED_B\n', diffPatch: 'p2', projectPath: realProjA
    });

    let renameCountA = 0;
    const spyFsA = {
      ...fs,
      renameSync: (src, dst) => {
        renameCountA++;
        if (renameCountA === 2) {
          const err = new Error('ENOSPC on b.js');
          err.code = 'ENOSPC';
          throw err;
        }
        return fs.renameSync(src, dst);
      },
      openSync: (p, ...args) => {
        if (String(p).includes('.krusch-atomic-tmp-')) {
          const err = new Error('ENOENT during rollback restore');
          err.code = 'ENOENT';
          throw err;
        }
        return fs.openSync(p, ...args);
      }
    };

    await assert.rejects(
      () => KruschStateManager.applyDiffBatch(taskIdEnoent, null, realProjA, { fsOps: spyFsA }),
      (err) => err.code === 'COMPOUND_ROLLBACK_FAILED'
    );
    assert.equal(fs.readFileSync(path.join(realProjA, 'a.js'), 'utf8'), 'STAGED_A\n');
    const jA = await query(`SELECT state FROM krusch_apply_journal WHERE task_id = $1`, [taskIdEnoent]);
    assert.equal(jA.rows[0].state, 'APPLYING', 'Journal must stay APPLYING when ENOENT aborts rollback');

    // Subcase B: parent symlink swap on b.js rename failure must prevent unlinking b.js temp file through symlink
    const projB = path.join(root, 'projB');
    const subB = path.join(projB, 'sub');
    const outsideB = path.join(root, 'outsideB');
    fs.mkdirSync(subB, { recursive: true });
    fs.mkdirSync(outsideB, { recursive: true });
    const realProjB = fs.realpathSync(projB);
    const realSubB = fs.realpathSync(subB);
    fs.writeFileSync(path.join(realSubB, 'a.js'), 'BASE_A\n', 'utf8');
    fs.writeFileSync(path.join(realSubB, 'b.js'), 'BASE_B\n', 'utf8');

    await KruschStateManager.createTask({
      id: taskIdSwap, goal: 'R04 temp cleanup symlink guard', projectPath: realProjB, phase: HARNESS_PHASES.APPROVAL_GATE
    });
    await KruschStateManager.recordVerificationRun(taskIdSwap, {
      command: 'true', exitCode: 0, stdout: 'ok', stderr: '', passed: true
    });
    await KruschStateManager.stageDiff(taskIdSwap, {
      filePath: 'sub/a.js', originalContent: 'BASE_A\n', stagedContent: 'STAGED_A\n', diffPatch: 'p1', projectPath: realProjB
    });
    await KruschStateManager.stageDiff(taskIdSwap, {
      filePath: 'sub/b.js', originalContent: 'BASE_B\n', stagedContent: 'STAGED_B\n', diffPatch: 'p2', projectPath: realProjB
    });

    let renameCountB = 0;
    let swappedB = false;
    let unlinkedThroughSymlink = false;
    const spyFsB = {
      ...fs,
      renameSync: (src, dst) => {
        renameCountB++;
        if (renameCountB === 2) {
          swappedB = true;
          fs.renameSync(realSubB, path.join(root, 'subB_orig'));
          fs.symlinkSync(outsideB, realSubB);
          const err = new Error('ENOSPC on sub/b.js');
          err.code = 'ENOSPC';
          throw err;
        }
        return fs.renameSync(src, dst);
      },
      unlinkSync: (p) => {
        if (swappedB && String(p).includes('sub/.b.js.krusch-tmp-')) {
          unlinkedThroughSymlink = true;
        }
        return fs.unlinkSync(p);
      }
    };

    await assert.rejects(
      () => KruschStateManager.applyDiffBatch(taskIdSwap, null, realProjB, { fsOps: spyFsB }),
      (err) => err.code === 'COMPOUND_ROLLBACK_FAILED'
    );
    assert.equal(swappedB, true);
    assert.equal(unlinkedThroughSymlink, false, 'Must NOT unlink remaining temp file through swapped parent symlink');

    // Subcase C (R05-L1 #2): EIO from lstatSync in temp cleanup guard must record rollback error, skip unlink, and preserve APPLYING
    const taskIdEio = `r05_eio_${Date.now()}`;
    const projC = path.join(root, 'projC');
    fs.mkdirSync(projC, { recursive: true });
    const realProjC = fs.realpathSync(projC);
    fs.writeFileSync(path.join(realProjC, 'a.js'), 'BASE_A\n', 'utf8');
    await KruschStateManager.createTask({
      id: taskIdEio, goal: 'R05 cleanup guard EIO', projectPath: realProjC, phase: HARNESS_PHASES.APPROVAL_GATE
    });
    await KruschStateManager.recordVerificationRun(taskIdEio, {
      command: 'true', exitCode: 0, stdout: 'ok', stderr: '', passed: true
    });
    await KruschStateManager.stageDiff(taskIdEio, {
      filePath: 'a.js', originalContent: 'BASE_A\n', stagedContent: 'STAGED_A\n', diffPatch: 'p1', projectPath: realProjC
    });
    let renameFailedC = false;
    let unlinkCalledC = false;
    const spyFsC = {
      ...fs,
      renameSync: () => {
        renameFailedC = true;
        const err = new Error('ENOSPC on first rename');
        err.code = 'ENOSPC';
        throw err;
      },
      lstatSync: (p, ...args) => {
        if (renameFailedC) {
          const err = new Error('simulated EIO in cleanup guard');
          err.code = 'EIO';
          throw err;
        }
        return fs.lstatSync(p, ...args);
      },
      unlinkSync: (p) => {
        if (renameFailedC) unlinkCalledC = true;
        return fs.unlinkSync(p);
      }
    };
    try {
      await assert.rejects(
        () => KruschStateManager.applyDiffBatch(taskIdEio, null, realProjC, { fsOps: spyFsC }),
        (err) => err.code === 'COMPOUND_ROLLBACK_FAILED'
      );
      assert.equal(unlinkCalledC, false, 'Must skip unlinkSync when cleanup guard fails with EIO');
      const jC = await query(`SELECT state FROM krusch_apply_journal WHERE task_id = $1`, [taskIdEio]);
      assert.equal(jC.rows[0].state, 'APPLYING', 'Journal must stay APPLYING when cleanup guard throws EIO');
    } finally {
      await cleanupTestTasks([taskIdEio]);
    }
  } finally {
    await cleanupTestTasks([taskIdEnoent, taskIdSwap]);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.after(async () => {
  await pool.end();
});
