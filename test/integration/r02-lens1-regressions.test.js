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

test.after(async () => {
  await pool.end();
});
