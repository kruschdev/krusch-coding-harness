import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { query, withTransaction, pool, isEphemeralMode } from './pool.js';
import { KruschTestRunner } from '../verify/test-runner.js';

const BENIGN_DIR_FSYNC_CODES = new Set(['EINVAL', 'EBADF', 'EISDIR', 'ENOTSUP', 'EPERM']);
const inProcessTaskLocks = new Map();
const taskLockStorage = new AsyncLocalStorage();

function getActiveLockContext() {
  const ctx = taskLockStorage.getStore();
  if (!ctx || !ctx.client) return null;
  return ctx;
}

async function scopedQuery(text, params, options = {}) {
  const ctx = getActiveLockContext();
  if (ctx) {
    try {
      return await ctx.client.query(text, params);
    } catch (err) {
      if (!options.silent) {
        console.error(`[krusch:db] Lock-scoped query error: "${String(text).slice(0, 100)}..." -> ${err.message}`);
      }
      throw err;
    }
  }
  return await query(text, params, options);
}

async function scopedWithTransaction(callback) {
  const ctx = getActiveLockContext();
  if (!ctx) {
    return await withTransaction(callback);
  }
  const client = ctx.client;
  if (ctx.txDepth === 0) {
    ctx.txDepth = 1;
    try {
      await client.query('BEGIN');
      const result = await callback(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        ctx.broken = true;
        console.warn(`[KruschStateManager] Failed to rollback lock-scoped transaction: ${rbErr.message}`);
      }
      throw err;
    } finally {
      ctx.txDepth = 0;
    }
  } else {
    const spName = `krusch_lock_sp_${ctx.txDepth}`;
    ctx.txDepth += 1;
    try {
      await client.query(`SAVEPOINT ${spName}`);
      const result = await callback(client);
      await client.query(`RELEASE SAVEPOINT ${spName}`);
      return result;
    } catch (err) {
      try {
        await client.query(`ROLLBACK TO SAVEPOINT ${spName}`);
        await client.query(`RELEASE SAVEPOINT ${spName}`);
      } catch (rbErr) {
        ctx.broken = true;
        console.warn(`[KruschStateManager] Failed to rollback savepoint ${spName}: ${rbErr.message}`);
      }
      throw err;
    } finally {
      ctx.txDepth -= 1;
    }
  }
}

function isParentTraversal(relPath) {
  return relPath === '..' || relPath.startsWith(`..${path.sep}`) || relPath.startsWith('../');
}

function throwJournalPathEscape(message) {
  const err = new Error(message.startsWith('JOURNAL_PATH_ESCAPE:') ? message : `JOURNAL_PATH_ESCAPE: ${message}`);
  err.code = 'JOURNAL_PATH_ESCAPE';
  throw err;
}

function assertNotUnexpectedSymlink(targetPath, fsOps = fs, allowSymlink = false) {
  if (allowSymlink || typeof fsOps.lstatSync !== 'function') return;
  let lstat = null;
  try {
    lstat = fsOps.lstatSync(targetPath, { throwIfNoEntry: false });
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (lstat && lstat.isSymbolicLink()) {
    throwJournalPathEscape(
      `target path '${targetPath}' is a symbolic link and cannot be recovered safely.`
    );
  }
}

function assertRollbackDestinationSafe({
  canonicalBaseProject,
  relPath,
  expectedFullPath,
  fsOps = fs,
  allowSymlink = false
}) {
  const normalizedExpected = path.resolve(expectedFullPath).split(path.sep).join('/');
  if (!canonicalBaseProject || !relPath) {
    assertNotUnexpectedSymlink(expectedFullPath, fsOps, allowSymlink);
    return;
  }

  const normalizedBase = path.resolve(canonicalBaseProject).split(path.sep).join('/');
  const lexicalFull = path.isAbsolute(relPath)
    ? path.resolve(relPath)
    : path.resolve(canonicalBaseProject, relPath);
  const normalizedLexical = lexicalFull.split(path.sep).join('/');
  const relFromBase = path.relative(canonicalBaseProject, lexicalFull);

  if (isParentTraversal(relFromBase) || path.isAbsolute(relFromBase)) {
    throwJournalPathEscape(
      `rollback target '${relPath}' traverses outside project root '${canonicalBaseProject}'.`
    );
  }
  if (normalizedLexical !== normalizedExpected) {
    throwJournalPathEscape(
      `lexical rollback target '${lexicalFull}' does not match expected destination '${expectedFullPath}'.`
    );
  }

  // Walk every ancestor directory under canonicalBaseProject (and the leaf unless allowSymlink)
  if (typeof fsOps.lstatSync === 'function' && relFromBase.length > 0) {
    const segments = relFromBase.split(path.sep).filter(Boolean);
    let current = path.resolve(canonicalBaseProject);
    for (let i = 0; i < segments.length; i++) {
      current = path.join(current, segments[i]);
      const isLeaf = i === segments.length - 1;
      let lstat = null;
      try {
        lstat = fsOps.lstatSync(current, { throwIfNoEntry: false });
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        throw err;
      }
      if (lstat && lstat.isSymbolicLink()) {
        if (isLeaf && allowSymlink) continue;
        throwJournalPathEscape(
          isLeaf
            ? `target path '${current}' is a symbolic link and cannot be recovered safely.`
            : `ancestor directory '${current}' is a symbolic link and cannot be recovered safely.`
        );
      }
    }
  }

  let canonical;
  try {
    canonical = canonicalizePaths(canonicalBaseProject, relPath);
  } catch (canonErr) {
    throwJournalPathEscape(
      `canonical revalidation failed for '${relPath}' under '${canonicalBaseProject}': ${canonErr.message}`
    );
  }
  const canonicalFullPath = path.resolve(canonical.projectPath, canonical.filePath).split(path.sep).join('/');
  if ((canonical.projectPath !== normalizedBase || canonicalFullPath !== normalizedExpected) && !allowSymlink) {
    throwJournalPathEscape(
      `canonical rollback target '${canonicalFullPath}' does not match expected destination '${expectedFullPath}'.`
    );
  }
}

function allocateAtomicTempFileName(targetPath) {
  const randSuffix = crypto.randomBytes(4).toString('hex');
  return `.${path.basename(targetPath)}.krusch-atomic-tmp-${Date.now()}-${randSuffix}`;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readFileModeIfExists(filePath, fsOps = fs) {
  try {
    if (typeof fsOps.statSync === 'function') {
      return fsOps.statSync(filePath).mode & 0o7777;
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      throw err;
    }
  }
  return null;
}

function applyFileMode(fd, tempPath, mode, fsOps = fs) {
  if (typeof mode !== 'number' || !Number.isFinite(mode)) return;
  const masked = mode & 0o7777;
  if (fd !== null && fd !== undefined && typeof fsOps.fchmodSync === 'function') {
    fsOps.fchmodSync(fd, masked);
  } else if (typeof fsOps.chmodSync === 'function') {
    fsOps.chmodSync(tempPath, masked);
  }
}

function deriveTaskAdvisoryLockKeys(taskId) {
  const digest = crypto.createHash('sha256').update(`krusch:apply:${String(taskId)}`).digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

async function withTaskApplyLock(taskId, fn, options = {}) {
  if (!taskId || options?._heldTaskLockId === taskId) {
    return await fn();
  }

  const prev = inProcessTaskLocks.get(taskId) || Promise.resolve();
  let releaseInProcess;
  const current = new Promise((resolve) => {
    releaseInProcess = resolve;
  });
  const tail = prev.then(() => current, () => current);
  inProcessTaskLocks.set(taskId, tail);

  await prev.catch(() => {});

  let lockClient = null;
  let pgLockHeld = false;
  const lockCtx = { taskId, client: null, txDepth: 0, broken: false };
  const shouldUsePgLock =
    !isEphemeralMode() &&
    !options?.queryFn &&
    !options?.withTransactionFn;
  const [lockKey1, lockKey2] = deriveTaskAdvisoryLockKeys(taskId);

  try {
    if (shouldUsePgLock) {
      try {
        lockClient = await pool.connect();
        await lockClient.query('SELECT pg_advisory_lock($1, $2)', [lockKey1, lockKey2]);
        pgLockHeld = true;
        lockCtx.client = lockClient;
      } catch (lockErr) {
        if (lockClient) {
          try { lockClient.release(); } catch (_) {}
          lockClient = null;
        }
        if (lockErr?.code !== '42883') {
          throw lockErr;
        }
      }
    }
    return await taskLockStorage.run(lockCtx, fn);
  } finally {
    if (pgLockHeld && lockClient && !lockCtx.broken) {
      try {
        await lockClient.query('SELECT pg_advisory_unlock($1, $2)', [lockKey1, lockKey2]);
      } catch (unlockErr) {
        lockCtx.broken = true;
        console.warn(`[KruschStateManager] Failed releasing advisory lock for task ${taskId}: ${unlockErr.message}`);
      }
    }
    if (lockClient) {
      try { lockClient.release(lockCtx.broken ? true : undefined); } catch (_) {}
    }
    releaseInProcess();
    if (inProcessTaskLocks.get(taskId) === tail) {
      inProcessTaskLocks.delete(taskId);
    }
  }
}

/**
 * Flush parent directory metadata after atomic rename or unlink so directory entries
 * survive power loss. Tolerates filesystems/OSes that reject directory fsync while
 * propagating genuine I/O or resource errors (EIO, ENOSPC, ENOMEM).
 */
export function fsyncDirectory(dirPath, fsOps = fs) {
  let fd;
  try {
    fd = fsOps.openSync(dirPath, 'r');
  } catch (openErr) {
    if (openErr && BENIGN_DIR_FSYNC_CODES.has(openErr.code)) {
      return;
    }
    throw openErr;
  }
  try {
    fsOps.fsyncSync(fd);
  } catch (fsyncErr) {
    if (fsyncErr && BENIGN_DIR_FSYNC_CODES.has(fsyncErr.code)) {
      return;
    }
    throw fsyncErr;
  } finally {
    try {
      fsOps.closeSync(fd);
    } catch (closeErr) {
      if (closeErr && closeErr.code !== 'EBADF') {
        console.warn(`[KruschStateManager] Failed to close directory fd for ${dirPath}: ${closeErr.message}`);
      }
    }
  }
}

/**
 * Read a UTF-8 file directly without `fs.existsSync` so transient OS errors
 * (EIO, EACCES, ENOMEM, EMFILE) propagate rather than masquerading as missing files.
 */
function readTextIfExists(filePath, fsOps = fs) {
  try {
    const content = fsOps.readFileSync(filePath, 'utf-8');
    return { exists: true, content };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, content: null };
    }
    throw err;
  }
}

/**
 * Unlink a file if present, ignoring strictly ENOENT and propagating EACCES/EIO/EBUSY.
 * Returns true when an existing directory entry was unlinked, false when already absent.
 */
function unlinkIfExists(filePath, fsOps = fs) {
  try {
    fsOps.unlinkSync(filePath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

/**
 * Write a complete UTF-8 buffer to fd, looping across partial POSIX write(2) calls
 * on near-ENOSPC filesystems so truncated blocks are never fsynced/renamed.
 */
function writeAllSync(fd, content, tempPath, fsOps = fs) {
  const payload = Buffer.isBuffer(content)
    ? content
    : content instanceof Uint8Array
      ? Buffer.from(content)
      : Buffer.from(String(content ?? ''), 'utf8');

  if (payload.length === 0) {
    fsOps.writeSync(fd, payload, 0, 0);
    return;
  }

  let offset = 0;
  while (offset < payload.length) {
    const written = fsOps.writeSync(fd, payload, offset, payload.length - offset);
    if (typeof written !== 'number') {
      return;
    }
    if (written <= 0) {
      const shortWriteErr = new Error(`Short write (0 bytes) to temporary file: ${tempPath}`);
      shortWriteErr.code = 'EIO';
      throw shortWriteErr;
    }
    offset += written;
  }
}

/**
 * Clean up orphaned temporary files owned by the harness for `fullPath`.
 * When `ownedTempNames` is provided (from durable journal entries), restricts cleanup strictly
 * to those exact recorded filenames (plus exact atomic rollback temp siblings).
 * Otherwise matches strictly the harness's timestamp+suffix temp grammar so unrelated files
 * like `.a.krusch-notes-tmp-backup` are never unlinked.
 */
export function cleanOrphanedTempFiles(fullPath, fsOps = fs, { throwOnIoError = false, ownedTempNames = null } = {}) {
  const targetDir = path.dirname(fullPath);
  const baseName = path.basename(fullPath);
  const escapedBase = escapeRegExp(baseName);
  const legacyOwnedPattern = new RegExp(`^\\.${escapedBase}\\.krusch-(?:tmp|atomic-tmp)-\\d+-[a-f0-9]+$`);

  const hasExplicitOwnership = ownedTempNames != null;
  const ownedSet = new Set();
  if (hasExplicitOwnership) {
    for (const rawName of ownedTempNames) {
      if (typeof rawName === 'string' && rawName.length > 0 && path.basename(rawName) === rawName && !rawName.includes('/') && !rawName.includes('\\')) {
        ownedSet.add(rawName);
      }
    }
  }

  try {
    const entries = fsOps.readdirSync(targetDir);
    for (const entry of entries) {
      const file = typeof entry === 'string' ? entry : entry?.name;
      if (!file) continue;
      const shouldDelete = hasExplicitOwnership
        ? ownedSet.has(file)
        : legacyOwnedPattern.test(file);
      if (shouldDelete) {
        try {
          fsOps.unlinkSync(path.join(targetDir, file));
        } catch (err) {
          if (err && err.code !== 'ENOENT') {
            if (throwOnIoError) throw err;
            console.warn(`[KruschStateManager] Failed to unlink orphaned temp file ${file}: ${err.message}`);
          }
        }
      }
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      if (throwOnIoError) throw err;
      console.warn(`[KruschStateManager] Failed to scan directory ${targetDir} for orphaned temp files: ${err.message}`);
    }
  }
}

/**
 * Write a file atomically using a temporary sibling file, full-buffer write loop, fsync,
 * permission preservation, atomic POSIX rename, and parent directory fsync.
 * Never leaks file descriptors or partial temp files.
 */
export function atomicWriteFile(targetPath, content, fsOps = fs, options = {}) {
  const targetDir = path.dirname(targetPath);
  fsOps.mkdirSync(targetDir, { recursive: true });
  const targetMode = (options && typeof options.mode === 'number')
    ? (options.mode & 0o7777)
    : readFileModeIfExists(targetPath, fsOps);
  const tempFileName = (typeof options?.tempFileName === 'string' &&
    options.tempFileName.length > 0 &&
    path.basename(options.tempFileName) === options.tempFileName &&
    !options.tempFileName.includes('/') &&
    !options.tempFileName.includes('\\'))
    ? options.tempFileName
    : allocateAtomicTempFileName(targetPath);
  const tempPath = path.resolve(targetDir, tempFileName);
  if (typeof options?.onTempCreated === 'function') {
    options.onTempCreated(tempFileName);
  }
  const fd = fsOps.openSync(tempPath, 'w');
  let beforeRenameFailed = false;
  try {
    let writeErr = null;
    try {
      writeAllSync(fd, content, tempPath, fsOps);
      applyFileMode(fd, tempPath, targetMode, fsOps);
      fsOps.fsyncSync(fd);
    } catch (err) {
      writeErr = err;
      throw err;
    } finally {
      try {
        fsOps.closeSync(fd);
      } catch (closeErr) {
        if (!writeErr) {
          throw closeErr;
        }
        console.warn(`[KruschStateManager] Failed to close fd for ${tempPath} after write/fsync error: ${closeErr.message}`);
      }
    }
    if (typeof options?.beforeRename === 'function') {
      try {
        options.beforeRename();
      } catch (beforeRenameErr) {
        beforeRenameFailed = true;
        throw beforeRenameErr;
      }
    }
    fsOps.renameSync(tempPath, targetPath);
  } catch (err) {
    let safeToUnlink = !beforeRenameFailed && err?.code !== 'JOURNAL_PATH_ESCAPE';
    if (safeToUnlink && typeof options?.beforeRename === 'function') {
      try {
        options.beforeRename();
      } catch (_) {
        safeToUnlink = false;
      }
    }
    if (safeToUnlink) {
      try {
        fsOps.unlinkSync(tempPath);
      } catch (unlinkErr) {
        if (unlinkErr && unlinkErr.code !== 'ENOENT') {
          console.warn(`[KruschStateManager] Failed to unlink partial atomic temp file ${tempPath}: ${unlinkErr.message}`);
        }
      }
    }
    throw err;
  }
  fsyncDirectory(targetDir, fsOps);
}

/**
 * Canonicalize project_path and file_path to guarantee consistent lease keys
 * regardless of path formatting (e.g. ./src/a.js vs src/a.js vs /abs/repo/src/a.js vs case-folding/symlinks).
 */
export function canonicalizePaths(projectPath, filePath) {
  let resolvedProject = projectPath ? path.resolve(projectPath) : process.cwd();
  if (fs.existsSync(resolvedProject)) {
    try {
      resolvedProject = fs.realpathSync.native(resolvedProject);
    } catch (_) {
      resolvedProject = fs.realpathSync(resolvedProject);
    }
  }

  let absoluteFilePath = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(resolvedProject, filePath);

  if (fs.existsSync(absoluteFilePath)) {
    try {
      absoluteFilePath = fs.realpathSync.native(absoluteFilePath);
    } catch (_) {
      absoluteFilePath = fs.realpathSync(absoluteFilePath);
    }
  } else {
    let probe = absoluteFilePath;
    const missingSegments = [];
    let symlinkHops = 0;
    const MAX_SYMLINK_HOPS = 40;
    while (!fs.existsSync(probe)) {
      const lstat = fs.lstatSync(probe, { throwIfNoEntry: false });
      if (lstat && lstat.isSymbolicLink()) {
        if (symlinkHops >= MAX_SYMLINK_HOPS) {
          throw new Error(`Invalid path: too many levels of symbolic links while resolving '${filePath}'`);
        }
        symlinkHops += 1;
        const linkTarget = fs.readlinkSync(probe);
        probe = path.resolve(path.dirname(probe), linkTarget);
        continue;
      }
      const parent = path.dirname(probe);
      if (parent === probe) break;
      missingSegments.unshift(path.basename(probe));
      probe = parent;
    }
    if (fs.existsSync(probe)) {
      let canonicalAncestor = probe;
      try {
        canonicalAncestor = fs.realpathSync.native(probe);
      } catch (realpathErr) {
        if (realpathErr && realpathErr.code !== 'ENOENT') {
          try {
            canonicalAncestor = fs.realpathSync(probe);
          } catch (fallbackErr) {
            if (fallbackErr && fallbackErr.code !== 'ENOENT') {
              console.warn(`[KruschStateManager] Failed to canonicalize ancestor directory ${probe}: ${fallbackErr.message}`);
            }
          }
        }
      }
      absoluteFilePath = missingSegments.length > 0
        ? path.join(canonicalAncestor, ...missingSegments)
        : canonicalAncestor;
    } else if (missingSegments.length > 0) {
      absoluteFilePath = path.join(probe, ...missingSegments);
    } else {
      absoluteFilePath = probe;
    }
  }

  let relativeFilePath = path.relative(resolvedProject, absoluteFilePath);
  if (isParentTraversal(relativeFilePath) || path.isAbsolute(relativeFilePath)) {
    throw new Error(`Invalid path: path '${filePath}' traverses outside project root '${resolvedProject}'`);
  }

  let normalizedFilePath = relativeFilePath.split(path.sep).join('/');
  // Strip leading ./ if present
  normalizedFilePath = normalizedFilePath.replace(/^(\.\/)+/, '');

  const canonicalProjectPath = resolvedProject.split(path.sep).join('/');
  return { projectPath: canonicalProjectPath, filePath: normalizedFilePath };
}

function parseJournalFiles(rawFiles) {
  if (Array.isArray(rawFiles)) return rawFiles;
  if (typeof rawFiles === 'string' && rawFiles.trim()) {
    try {
      const parsed = JSON.parse(rawFiles);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function sanitizePgString(str) {
  return typeof str === 'string' ? str.toWellFormed().replace(/\0/g, '') : str ?? null;
}

function sanitizePgValue(val) {
  if (typeof val === 'string') return val.toWellFormed().replace(/\0/g, '');
  if (val && typeof val === 'object' && typeof val.toJSON === 'function') {
    return sanitizePgValue(val.toJSON());
  }
  if (Array.isArray(val)) return val.map(sanitizePgValue);
  if (val && typeof val === 'object') {
    const out = Object.create(null);
    for (const [k, v] of Object.entries(val)) {
      const safeKey = k.toWellFormed().replace(/\0/g, '');
      if (Object.hasOwn(out, safeKey)) {
        throw new Error(`JSONB_KEY_COLLISION: Normalized key '${safeKey}' collides with an existing property.`);
      }
      out[safeKey] = sanitizePgValue(v);
    }
    return out;
  }
  return val;
}

function sanitizePgJsonb(val) {
  const serialized = JSON.stringify(sanitizePgValue(val ?? null));
  return serialized === undefined ? 'null' : serialized;
}

async function storeStagedBlobs(runQuery, { stagedContent, hash, originalContent, originalHash, hasClient }) {
  let savepointActive = false;
  try {
    if (hasClient) {
      await runQuery('SAVEPOINT krusch_blobs_sp');
      savepointActive = true;
    }
    await runQuery(
      `INSERT INTO krusch_blobs (sha256, content, byte_size, created_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (sha256) DO NOTHING`,
      [hash, stagedContent, Buffer.byteLength(stagedContent, 'utf-8')]
    );
    if (originalHash && originalContent !== null && originalContent !== undefined) {
      await runQuery(
        `INSERT INTO krusch_blobs (sha256, content, byte_size, created_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (sha256) DO NOTHING`,
        [originalHash, originalContent, Buffer.byteLength(originalContent, 'utf-8')]
      );
    }
    if (savepointActive) {
      await runQuery('RELEASE SAVEPOINT krusch_blobs_sp');
      savepointActive = false;
    }
  } catch (blobErr) {
    if (savepointActive) {
      try {
        await runQuery('ROLLBACK TO SAVEPOINT krusch_blobs_sp');
        await runQuery('RELEASE SAVEPOINT krusch_blobs_sp');
      } catch (_spErr) {
        // Ignore savepoint rollback failure if transaction is already aborted
      }
    }
    console.warn(`[KruschStateManager] Non-fatal blob deduplication store warning: ${blobErr.message}`);
  }
}

function validateBasePreimagesForRollback(items) {
  for (const item of items) {
    if (item.isRenamed && item.originalHash) {
      if (item.originalContent === null || item.originalContent === undefined) {
        throw new Error(
          `CORRUPT_BASE_PREIMAGE: missing original_content for recorded base SHA-256 (${item.originalHash}) on file '${item.diff.file_path}'`
        );
      }
      const preimageHash = crypto.createHash('sha256').update(item.originalContent).digest('hex');
      if (preimageHash !== item.originalHash) {
        throw new Error(
          `CORRUPT_BASE_PREIMAGE: stored original_content SHA-256 (${preimageHash}) does not match recorded base SHA-256 (${item.originalHash}) for file '${item.diff.file_path}'`
        );
      }
    }
  }
}

function reserveRollbackTempNamesForItems(items) {
  const reserved = new Map();
  for (const item of items) {
    if (!item.isRenamed || !(item.originalHash || item.existedAtStage)) continue;
    const tempFileName = allocateAtomicTempFileName(item.fullPath);
    item.reservedRollbackTempFileName = tempFileName;
    if (!item.rollbackTempNames) item.rollbackTempNames = [];
    item.rollbackTempNames.push(tempFileName);
    if (item.ownedTempNames instanceof Set) {
      item.ownedTempNames.add(tempFileName);
    }
    if (!reserved.has(item.diff.id)) {
      reserved.set(item.diff.id, []);
    }
    reserved.get(item.diff.id).push(tempFileName);
  }
  return reserved;
}

function rollbackRenamedDiskItems(items, fsOps, options = {}) {
  for (const item of items) {
    if (!item.isRenamed) continue;
    const destGuard = {
      canonicalBaseProject: item.canonicalProjectPath || item.diff?.project_path || null,
      relPath: item.relativeFilePath || item.diff?.file_path || null,
      expectedFullPath: item.fullPath,
      fsOps,
      allowSymlink: Boolean(item.journalEntry?.wasSymlink)
    };
    assertRollbackDestinationSafe(destGuard);
    const { exists: curExists, content: curContent } = readTextIfExists(item.fullPath, fsOps);
    const curHash = curExists
      ? crypto.createHash('sha256').update(curContent).digest('hex')
      : null;

    if (curHash !== item.stagedHash) {
      const alreadyOriginal = item.originalHash
        ? (curExists && curHash === item.originalHash)
        : (item.existedAtStage ? (curExists && curContent === '') : !curExists);
      if (alreadyOriginal) {
        continue;
      }
      const driftErr = new Error(
        `ROLLBACK_DRIFT_DETECTED: file '${item.diff.file_path}' changed externally during recovery rollback (expected ${item.stagedHash}, found ${curHash || 'absent'})`
      );
      driftErr.code = 'ROLLBACK_DRIFT_DETECTED';
      throw driftErr;
    }

    if (item.originalHash || item.existedAtStage) {
      const mode = typeof item.originalMode === 'number'
        ? item.originalMode
        : (typeof item.journalEntry?.originalMode === 'number' ? item.journalEntry.originalMode : undefined);
      const writeOpts = {
        ...(mode !== undefined ? { mode } : {}),
        ...(item.reservedRollbackTempFileName ? { tempFileName: item.reservedRollbackTempFileName } : {}),
        beforeRename: () => assertRollbackDestinationSafe(destGuard),
        onTempCreated: (tempFileName) => {
          if (!item.rollbackTempNames) item.rollbackTempNames = [];
          if (!item.rollbackTempNames.includes(tempFileName)) {
            item.rollbackTempNames.push(tempFileName);
          }
          if (item.ownedTempNames instanceof Set) {
            item.ownedTempNames.add(tempFileName);
          }
          if (typeof options?.onTempCreated === 'function') {
            options.onTempCreated(item, tempFileName);
          }
        }
      };
      assertRollbackDestinationSafe(destGuard);
      atomicWriteFile(item.fullPath, item.originalContent ?? '', fsOps, writeOpts);
    } else {
      assertRollbackDestinationSafe(destGuard);
      const unlinked = unlinkIfExists(item.fullPath, fsOps);
      if (unlinked) {
        fsyncDirectory(path.dirname(item.fullPath), fsOps);
      }
    }
  }
}

async function persistRollbackTempNamesToJournals(queryFn, taskId, journalRows, recordedByDiffId, { throwOnError = false } = {}) {
  if (!recordedByDiffId || recordedByDiffId.size === 0) return;
  const rows = Array.isArray(journalRows) ? journalRows : [];
  const matchedDiffIds = new Set();
  for (const jRow of rows) {
    const entries = parseJournalFiles(jRow.files);
    let mutated = false;
    const rowMatchedIds = [];
    const updatedEntries = entries.map((entry) => {
      if (!entry || entry.diffId === undefined || entry.diffId === null) return entry;
      const numericDiffId = Number(entry.diffId);
      const added = recordedByDiffId.get(numericDiffId);
      if (!added || added.length === 0) return entry;
      const existing = Array.isArray(entry.rollbackTempNames) ? entry.rollbackTempNames : [];
      const merged = Array.from(new Set([...existing, ...added]));
      mutated = true;
      rowMatchedIds.push(numericDiffId);
      return {
        ...entry,
        rollbackTempNames: merged,
        rollbackTempFileName: added[added.length - 1]
      };
    });
    if (mutated) {
      try {
        const updateRes = await queryFn(
          `UPDATE krusch_apply_journal SET files = $1 WHERE id = $2 AND task_id = $3`,
          [JSON.stringify(updatedEntries), jRow.id, taskId]
        );
        if (throwOnError && updateRes && typeof updateRes.rowCount === 'number' && updateRes.rowCount === 0) {
          const err = new Error(
            `ROLLBACK_JOURNAL_PERSIST_FAILED: journal row ${jRow.id} for task ${taskId} was not updated (rowCount=0)`
          );
          err.code = 'ROLLBACK_JOURNAL_PERSIST_FAILED';
          throw err;
        }
        jRow.files = updatedEntries;
        for (const id of rowMatchedIds) {
          matchedDiffIds.add(id);
        }
      } catch (err) {
        if (throwOnError) throw err;
        console.warn(`[KruschStateManager] Failed persisting rollback temp names to journal ${jRow.id}: ${err.message}`);
      }
    }
  }
  if (throwOnError && rows.length > 0) {
    const missingIds = [];
    for (const diffId of recordedByDiffId.keys()) {
      if (!matchedDiffIds.has(Number(diffId))) {
        missingIds.push(diffId);
      }
    }
    if (missingIds.length > 0) {
      const err = new Error(
        `ROLLBACK_JOURNAL_PERSIST_FAILED: incomplete durable journal coverage for diffId(s) [${missingIds.join(', ')}] on task ${taskId}`
      );
      err.code = 'ROLLBACK_JOURNAL_PERSIST_FAILED';
      throw err;
    }
  }
}

export class KruschStateManager {
  static canonicalizePaths = canonicalizePaths;

  /**
   * Create a new task in PostgreSQL with resolved verification_command.
   */
  static async createTask({ id, goal, projectPath, phase = 'INIT', currentModel = null, metadata = {}, verificationCommand = null }) {
    const taskId = id || `task_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const resolvedVerificationCmd = verificationCommand || KruschTestRunner.detectTestCommand(projectPath);
    const sql = `
      INSERT INTO krusch_tasks (id, goal, project_path, phase, current_model, metadata, verification_command, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
      RETURNING *;
    `;
    const res = await query(sql, [
      taskId,
      sanitizePgString(goal) || '',
      projectPath,
      phase,
      currentModel,
      sanitizePgJsonb(metadata || {}),
      sanitizePgString(resolvedVerificationCmd)
    ]);
    return res.rows[0];
  }

  /**
   * Update task state (e.g. phase, active model, metadata).
   */
  static async updateTask(taskId, { phase, currentModel, metadata }) {
    const updates = [];
    const values = [taskId];
    let paramIndex = 2;

    if (phase !== undefined) {
      updates.push(`phase = $${paramIndex++}`);
      values.push(phase);
    }
    if (currentModel !== undefined) {
      updates.push(`current_model = $${paramIndex++}`);
      values.push(currentModel);
    }
    if (metadata !== undefined) {
      updates.push(`metadata = metadata || $${paramIndex++}::jsonb`);
      values.push(sanitizePgJsonb(metadata));
    }
    updates.push(`updated_at = NOW()`);

    const sql = `
      UPDATE krusch_tasks
      SET ${updates.join(', ')}
      WHERE id = $1
      RETURNING *;
    `;
    return await withTransaction(async (client) => {
      if (phase === 'ABORTED') {
        const lockedRes = await client.query('SELECT * FROM krusch_tasks WHERE id = $1 FOR UPDATE', [taskId]);
        const lockedTask = lockedRes.rows[0];
        if (lockedTask && lockedTask.phase === 'ABORTED' && currentModel === undefined && metadata === undefined) {
          return lockedTask;
        }
      }
      const res = await client.query(sql, values);
      if (phase === 'COMMITTED') {
        await client.query(
          `UPDATE krusch_staged_diffs SET status = 'COMMITTED' WHERE task_id = $1 AND status = 'APPLIED'`,
          [taskId]
        );
      } else if (phase === 'ABORTED') {
        await client.query(
          `UPDATE krusch_staged_diffs SET status = 'REJECTED' WHERE task_id = $1 AND status IN ('PENDING', 'APPLYING')`,
          [taskId]
        );
      }
      return res.rows[0];
    });
  }

  /**
   * Fetch full task with turns, events, and staged diffs.
   */
  static async getTask(taskId) {
    const taskRes = await scopedQuery('SELECT * FROM krusch_tasks WHERE id = $1', [taskId]);
    if (taskRes.rows.length === 0) return null;

    const task = taskRes.rows[0];
    const turnsRes = await scopedQuery('SELECT * FROM krusch_turns WHERE task_id = $1 ORDER BY turn_number ASC', [taskId]);
    const eventsRes = await scopedQuery('SELECT * FROM krusch_events WHERE task_id = $1 ORDER BY id ASC', [taskId]);
    const diffsRes = await scopedQuery('SELECT * FROM krusch_staged_diffs WHERE task_id = $1 ORDER BY id ASC', [taskId]);
    const approvalsRes = await scopedQuery('SELECT * FROM krusch_approvals WHERE task_id = $1 ORDER BY id ASC', [taskId]);
    const verifRes = await scopedQuery('SELECT * FROM krusch_verification_runs WHERE task_id = $1 ORDER BY id DESC, created_at DESC', [taskId]);

    return {
      ...task,
      turns: turnsRes.rows,
      events: eventsRes.rows,
      stagedDiffs: diffsRes.rows,
      approvals: approvalsRes.rows,
      verifications: verifRes.rows,
    };
  }

  /**
   * Record an execution turn (model interaction).
   */
  static async recordTurn(taskId, { turnNumber, modelId, inputMessages, outputText, thoughtTrace, tokenUsage, latencyMs, routingStage }) {
    const sql = `
      INSERT INTO krusch_turns (
        task_id, turn_number, model_id, input_messages, output_text, thought_trace, token_usage, latency_ms, routing_stage, created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
      RETURNING *;
    `;
    const res = await query(sql, [
      taskId,
      turnNumber,
      modelId,
      sanitizePgJsonb(inputMessages || []),
      sanitizePgString(outputText) || null,
      sanitizePgString(thoughtTrace) || null,
      sanitizePgJsonb(tokenUsage || {}),
      latencyMs ?? null,
      routingStage || 'DIRECT'
    ]);
    return res.rows[0];
  }

  /**
   * Record a lifecycle or tool event.
   */
  static async recordEvent(taskId, turnId, eventType, payload) {
    const safePayloadJson = sanitizePgJsonb(payload || {});
    const sql = `
      INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
      VALUES ($1, $2, $3, $4, NOW())
      RETURNING *;
    `;
    const res = await query(sql, [taskId, turnId || null, eventType, safePayloadJson]);
    return res.rows[0];
  }

  /**
   * Stage a file diff into PostgreSQL before disk mutation.
   * Enforces single-writer file lease per (project_path, file_path) with lease TTL.
   */
  static async stageDiff(taskId, { filePath, originalContent, stagedContent, diffPatch, projectPath = null, client = null }) {
    if (!client) {
      let conflictEvent = null;
      try {
        return await withTransaction(async (txClient) =>
          KruschStateManager.stageDiff(taskId, {
            filePath,
            originalContent,
            stagedContent,
            diffPatch,
            projectPath,
            client: txClient
          })
        );
      } catch (err) {
        conflictEvent = err?.leaseConflictEvent || null;
        if (conflictEvent) {
          await KruschStateManager.recordEvent(conflictEvent.taskId, null, 'lease_conflict', conflictEvent.payload);
        }
        throw err;
      }
    }
    const runQuery = client.query.bind(client);
    const hash = crypto.createHash('sha256').update(stagedContent).digest('hex');
    const originalHash = (originalContent !== null && originalContent !== undefined)
      ? crypto.createHash('sha256').update(originalContent).digest('hex')
      : null;

    const externalClient = Boolean(client);
    const hasClient = true;
    const taskRes = await runQuery('SELECT project_path, phase FROM krusch_tasks WHERE id = $1 FOR UPDATE', [taskId]);
    const taskRow = taskRes.rows[0] || null;
    if (!taskRow && !externalClient) {
      throw new Error(`Task '${taskId}' not found.`);
    }
    if (taskRow && (taskRow.phase === 'COMMITTED' || taskRow.phase === 'ABORTED')) {
      throw new Error(
        `Cannot stage diff for task '${taskId}': task is in terminal phase '${taskRow.phase}'.`
      );
    }

    let targetProjectPath = taskRow?.project_path || projectPath || process.cwd();
    if (taskRow?.project_path && projectPath) {
      const canonicalTaskProject = canonicalizePaths(taskRow.project_path, '.').projectPath;
      const canonicalRequestedProject = canonicalizePaths(projectPath, '.').projectPath;
      if (canonicalTaskProject !== canonicalRequestedProject) {
        const mismatchErr = new Error(
          `PROJECT_PATH_MISMATCH: requested projectPath '${canonicalRequestedProject}' does not match task '${taskId}' project_path '${canonicalTaskProject}'.`
        );
        mismatchErr.code = 'PROJECT_PATH_MISMATCH';
        throw mismatchErr;
      }
      targetProjectPath = canonicalTaskProject;
    }

    // Canonicalize paths to ensure single-writer lease consistency
    const canonical = canonicalizePaths(targetProjectPath, filePath);
    targetProjectPath = canonical.projectPath;
    const canonicalFilePath = canonical.filePath;

    const ttlMinutes = parseInt(process.env.KRUSCH_LEASE_TTL_MINUTES || '15', 10);
    const ttlIntervalSql = `${ttlMinutes} minutes`;

    // Check for existing active diff lease on this file in this project (PENDING, APPLYING, or APPLIED)
    const existingRes = await runQuery(
      `SELECT id, task_id, status, lease_expires_at, sha256_hash, original_sha256, (lease_expires_at < NOW()) AS is_expired
       FROM krusch_staged_diffs
       WHERE project_path = $1 AND file_path = $2 AND status IN ('PENDING', 'APPLYING', 'APPLIED')
       FOR UPDATE`,
      [targetProjectPath, canonicalFilePath]
    );

    if (existingRes.rows.length > 0) {
      const existing = existingRes.rows[0];
      const isExpired = typeof existing.is_expired === 'boolean'
        ? existing.is_expired
        : Boolean(existing.lease_expires_at && new Date(existing.lease_expires_at) < new Date());

      if (existing.task_id === taskId) {
        if (existing.status !== 'PENDING') {
          const reason = existing.status === 'APPLIED'
            ? `has already been APPLIED by task '${taskId}'`
            : `is currently '${existing.status}' for task '${taskId}'`;
          throw new Error(
            `CONCURRENCY_LEASE_CONFLICT: File '${canonicalFilePath}' ${reason}. Staged modifications cannot overwrite ${existing.status.toLowerCase()} state without explicit rollback or abort.`
          );
        }
        // Same task updating its PENDING staged diff, refresh lease TTL
        const updateSql = `
          UPDATE krusch_staged_diffs
          SET original_content = $1, staged_content = $2, diff_patch = $3, sha256_hash = $4, original_sha256 = $5,
              lease_expires_at = NOW() + $6::interval, created_at = NOW()
          WHERE id = $7
          RETURNING *;
        `;
        const res = await runQuery(updateSql, [originalContent, stagedContent, diffPatch, hash, originalHash, ttlIntervalSql, existing.id]);
        await storeStagedBlobs(runQuery, { stagedContent, hash, originalContent, originalHash, hasClient });

        const contentChanged =
          (existing.sha256_hash !== undefined && existing.sha256_hash !== hash) ||
          (existing.original_sha256 !== undefined && (existing.original_sha256 ?? null) !== (originalHash ?? null));
        if (contentChanged) {
          // Transactional verification invalidation: MUST succeed or roll back the stageDiff UPDATE.
          const verifRes = await runQuery(
            `SELECT id FROM krusch_verification_runs WHERE task_id = $1 ORDER BY id DESC, created_at DESC LIMIT 1`,
            [taskId]
          );
          const latestVerifId = verifRes.rows?.[0]?.id ?? null;
          await runQuery(
            `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
             VALUES ($1, NULL, 'diff_restaged', $2, NOW())`,
            [
              taskId,
              sanitizePgJsonb({
                diffId: existing.id,
                filePath: canonicalFilePath,
                previousSha256: existing.sha256_hash || null,
                newSha256: hash,
                previousOriginalSha256: existing.original_sha256 ?? null,
                newOriginalSha256: originalHash ?? null,
                latestVerificationRunId: latestVerifId
              })
            ]
          );
        }
        return res.rows[0];
      } else if (isExpired) {
        if (existing.status === 'APPLYING') {
          const conflictErr = new Error(
            `CONCURRENCY_LEASE_CONFLICT: File '${canonicalFilePath}' has an expired APPLYING lease held by task '${existing.task_id}'. Run recoverInFlightApplies() before staging concurrent modifications.`
          );
          conflictErr.leaseConflictEvent = {
            taskId,
            payload: {
              filePath: canonicalFilePath,
              conflictTaskId: existing.task_id,
              status: existing.status,
              expiresAt: existing.lease_expires_at,
              requiresRecovery: true
            }
          };
          throw conflictErr;
        }
        // Lease has expired; break/prune the stale lease and claim for new task
        await runQuery(`UPDATE krusch_staged_diffs SET status = 'REJECTED' WHERE id = $1`, [existing.id]);
        await runQuery(
          `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
           VALUES ($1, NULL, 'lease_expired', $2, NOW())`,
          [
            existing.task_id,
            sanitizePgJsonb({
              filePath: canonicalFilePath,
              previousTaskId: existing.task_id,
              claimedByTaskId: taskId,
              reason: `Lease expired after ${ttlMinutes} minutes.`
            })
          ]
        );
      } else {
        // Different task holds an active, unexpired lease.
        // Attach event metadata so callers persist lease_conflict AFTER transaction rollback.
        const conflictErr = new Error(
          `CONCURRENCY_LEASE_CONFLICT: File '${canonicalFilePath}' is currently held under ${existing.status} lease by task '${existing.task_id}'. Cannot stage concurrent modification.`
        );
        conflictErr.leaseConflictEvent = {
          taskId,
          payload: {
            filePath: canonicalFilePath,
            conflictTaskId: existing.task_id,
            status: existing.status,
            expiresAt: existing.lease_expires_at
          }
        };
        throw conflictErr;
      }
    }

    const sql = `
      INSERT INTO krusch_staged_diffs (
        task_id, project_path, file_path, original_content, staged_content, diff_patch, status, sha256_hash, original_sha256, lease_expires_at, created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', $7, $8, NOW() + $9::interval, NOW())
      RETURNING *;
    `;
    let res;
    let insertSavepointActive = false;
    try {
      if (client) {
        await runQuery('SAVEPOINT krusch_stage_insert_sp');
        insertSavepointActive = true;
      }
      res = await runQuery(sql, [taskId, targetProjectPath, canonicalFilePath, originalContent, stagedContent, diffPatch, hash, originalHash, ttlIntervalSql]);
      if (insertSavepointActive) {
        await runQuery('RELEASE SAVEPOINT krusch_stage_insert_sp');
        insertSavepointActive = false;
      }
    } catch (insertErr) {
      if (insertSavepointActive) {
        try {
          await runQuery('ROLLBACK TO SAVEPOINT krusch_stage_insert_sp');
          await runQuery('RELEASE SAVEPOINT krusch_stage_insert_sp');
          insertSavepointActive = false;
        } catch (_spErr) {
          // Ignore savepoint rollback failure if transaction is already aborted
        }
      }
      if (insertErr?.code === '23505') {
        let winner = null;
        try {
          const winnerRes = await runQuery(
            `SELECT id, task_id, status, lease_expires_at FROM krusch_staged_diffs WHERE project_path = $1 AND file_path = $2 AND status IN ('PENDING', 'APPLYING', 'APPLIED') LIMIT 1`,
            [targetProjectPath, canonicalFilePath]
          );
          winner = winnerRes.rows[0] || null;
        } catch (_winnerErr) {
          // Proceed with generic conflict details if winner lookup fails
        }
        const constraint = String(insertErr.constraint || '');
        const isUnrelatedConstraint = constraint && !/lease|project_file_active|project_path|file_path/i.test(constraint);
        if (winner || !isUnrelatedConstraint) {
          const winnerTaskId = winner?.task_id || 'unknown';
          const winnerStatus = winner?.status || 'PENDING';
          const winnerExpiresAt = winner?.lease_expires_at || null;
          const conflictErr = new Error(
            `CONCURRENCY_LEASE_CONFLICT: File '${canonicalFilePath}' is currently held under ${winnerStatus} lease by task '${winnerTaskId}'. Cannot stage concurrent modification.`
          );
          conflictErr.leaseConflictEvent = {
            taskId,
            payload: {
              filePath: canonicalFilePath,
              conflictTaskId: winnerTaskId,
              status: winnerStatus,
              expiresAt: winnerExpiresAt,
              concurrentInsert: true
            }
          };
          throw conflictErr;
        }
      }
      throw insertErr;
    }

    // Store blobs into krusch_blobs for content-addressing & deduplication
    await storeStagedBlobs(runQuery, { stagedContent, hash, originalContent, originalHash, hasClient });

    return res.rows[0];
  }

  /**
   * Prune all active leases that have exceeded their TTL.
   */
  static async pruneExpiredLeases() {
    const res = await query(`
      UPDATE krusch_staged_diffs
      SET status = 'REJECTED'
      WHERE status IN ('PENDING', 'APPLIED')
        AND (
          lease_expires_at < NOW()
          OR (lease_expires_at IS NULL AND created_at < NOW() - INTERVAL '15 minutes')
        )
      RETURNING id, task_id, file_path, project_path, lease_expires_at;
    `);

    for (const row of res.rows) {
      await KruschStateManager.recordEvent(row.task_id, null, 'lease_expired', {
        diffId: row.id,
        filePath: row.file_path,
        expiredAt: row.lease_expires_at,
        reason: 'Lease TTL expired during pruning'
      });
    }

    return res.rows;
  }

  /**
   * Explicitly release/unlock a file lease held by a task.
   */
  static async releaseLease(taskId, filePath, projectPath = null) {
    let targetProject = projectPath || process.cwd();
    const canonical = canonicalizePaths(targetProject, filePath);

    const res = await query(`
      UPDATE krusch_staged_diffs
      SET status = 'REJECTED'
      WHERE project_path = $1 AND file_path = $2 AND task_id = $3 AND status IN ('PENDING', 'APPLYING', 'APPLIED')
      RETURNING id, task_id, file_path;
    `, [canonical.projectPath, canonical.filePath, taskId]);

    if (res.rows.length > 0) {
      await KruschStateManager.recordEvent(taskId, null, 'lease_unlocked_manual', {
        filePath: canonical.filePath,
        diffId: res.rows[0].id
      });
    }

    return res.rows[0] || null;
  }

  /**
   * List all currently active leases in the system.
   */
  static async listActiveLeases(projectPath = null) {
    let sql = `
      SELECT id, task_id, project_path, file_path, status, sha256_hash, created_at, lease_expires_at,
             (lease_expires_at < NOW()) as is_expired,
             ROUND(EXTRACT(EPOCH FROM (lease_expires_at - NOW()))) as seconds_remaining
      FROM krusch_staged_diffs
      WHERE status IN ('PENDING', 'APPLYING', 'APPLIED')
    `;
    const params = [];
    if (projectPath) {
      const canonical = canonicalizePaths(projectPath, '.');
      sql += ' AND project_path = $1';
      params.push(canonical.projectPath);
    }
    sql += ' ORDER BY created_at DESC;';
    const res = await query(sql, params);
    return res.rows;
  }

  /**
   * Startup Crash Recovery:
   * Inspects all staged diffs left in 'APPLYING' state across the system or project.
   * Evaluates batches grouped by task_id to enforce atomic multi-file apply semantics:
   * 1. Complete rename -> mark APPLIED, clean temp files
   * 2. No rename -> revert to PENDING, clean temp files, disk untouched
   * 3. Drift detected -> mark REJECTED, clean temp files, disk preserved without overwrite
   * 4. Partial batch crash -> roll back already renamed files to base content, unlink temp files,
   *    and revert all diffs in batch to PENDING.
   */
  static async recoverInFlightApplies(projectPath = null, options = {}) {
    const fsOps = options?.fsOps || fs;
    const queryFn = options?.queryFn || scopedQuery;
    const withTxFn = options?.withTransactionFn || scopedWithTransaction;
    const taskFilter = options?.taskId || null;

    const canonicalFilter = projectPath ? canonicalizePaths(projectPath, '.').projectPath : null;
    const rawResolved = projectPath ? path.resolve(projectPath).split(path.sep).join('/') : null;

    let journalSql = `SELECT * FROM krusch_apply_journal WHERE state = 'APPLYING'`;
    const journalParams = [];
    if (canonicalFilter) {
      if (rawResolved && rawResolved !== canonicalFilter) {
        journalParams.push(canonicalFilter, rawResolved);
        journalSql += ` AND project_path IN ($1, $2)`;
      } else {
        journalParams.push(canonicalFilter);
        journalSql += ` AND project_path = $1`;
      }
    }
    if (taskFilter) {
      journalParams.push(taskFilter);
      journalSql += ` AND task_id = $${journalParams.length}`;
    }
    journalSql += ' ORDER BY id ASC';
    const journalRes = await queryFn(journalSql, journalParams);

    let diffSql = `SELECT * FROM krusch_staged_diffs WHERE status = 'APPLYING'`;
    const diffParams = [];
    if (canonicalFilter) {
      diffParams.push(canonicalFilter);
      diffSql += ` AND project_path = $1`;
    }
    if (taskFilter) {
      diffParams.push(taskFilter);
      diffSql += ` AND task_id = $${diffParams.length}`;
    }
    diffSql += ' ORDER BY id ASC';
    const diffRes = await queryFn(diffSql, diffParams);

    const candidateTaskIds = new Set();
    for (const row of diffRes.rows) candidateTaskIds.add(row.task_id);
    for (const jRow of journalRes.rows) candidateTaskIds.add(jRow.task_id);

    if (candidateTaskIds.size === 0) return [];

    const recovered = [];

    for (const taskId of candidateTaskIds) {
      const taskRecovered = await withTaskApplyLock(taskId, async () => {
        // Re-read authoritative active journal and staged diff rows strictly inside the per-task lock
        const taskJournalRes = await queryFn(
          `SELECT * FROM krusch_apply_journal WHERE task_id = $1 AND state = 'APPLYING' ORDER BY id ASC`,
          [taskId]
        );
        const taskDiffRes = await queryFn(
          `SELECT * FROM krusch_staged_diffs WHERE task_id = $1 AND status = 'APPLYING' ORDER BY id ASC`,
          [taskId]
        );

        const batchDiffs = [...taskDiffRes.rows];
        const seenDiffIds = new Set(batchDiffs.map(d => d.id));
        const journalEntryByDiffId = new Map();
        const ownedTempNamesByDiffId = new Map();
        const missingDiffIds = new Set();
        const journalDiffIdsByRowId = new Map();
        const journalDiffIds = new Set();

        for (const journalRow of taskJournalRes.rows) {
          const entries = parseJournalFiles(journalRow.files);
          const rowDiffIds = [];
          for (const entry of entries) {
            if (entry && entry.diffId !== undefined && entry.diffId !== null) {
              const idNum = Number(entry.diffId);
              if (Number.isInteger(idNum)) {
                rowDiffIds.push(idNum);
                journalDiffIds.add(idNum);
                journalEntryByDiffId.set(idNum, entry);
                if (entry.tempFileName) {
                  if (!ownedTempNamesByDiffId.has(idNum)) {
                    ownedTempNamesByDiffId.set(idNum, new Set());
                  }
                  ownedTempNamesByDiffId.get(idNum).add(entry.tempFileName);
                }
                if (entry.rollbackTempFileName) {
                  if (!ownedTempNamesByDiffId.has(idNum)) {
                    ownedTempNamesByDiffId.set(idNum, new Set());
                  }
                  ownedTempNamesByDiffId.get(idNum).add(entry.rollbackTempFileName);
                }
                if (Array.isArray(entry.rollbackTempNames)) {
                  if (!ownedTempNamesByDiffId.has(idNum)) {
                    ownedTempNamesByDiffId.set(idNum, new Set());
                  }
                  for (const rbName of entry.rollbackTempNames) {
                    if (rbName) ownedTempNamesByDiffId.get(idNum).add(rbName);
                  }
                }
                if (!seenDiffIds.has(idNum)) {
                  missingDiffIds.add(idNum);
                }
              }
            }
          }
          journalDiffIdsByRowId.set(journalRow.id, rowDiffIds);
        }

        if (missingDiffIds.size > 0) {
          const extraRes = await queryFn(
            `SELECT * FROM krusch_staged_diffs WHERE id = ANY($1::int[]) AND task_id = $2 ORDER BY id ASC`,
            [Array.from(missingDiffIds), taskId]
          );
          for (const row of extraRes.rows) {
            if (!seenDiffIds.has(row.id) && ['PENDING', 'APPLYING', 'APPLIED'].includes(row.status)) {
              seenDiffIds.add(row.id);
              batchDiffs.push(row);
            }
          }
          batchDiffs.sort((a, b) => a.id - b.id);
        }

        // Close any orphaned active journal row for this task that has zero matching active staged diffs
        if (batchDiffs.length === 0) {
          for (const journalRow of taskJournalRes.rows) {
            await queryFn(
              `UPDATE krusch_apply_journal
               SET state = 'ROLLED_BACK', completed_at = NOW(), error_message = COALESCE(error_message, 'Orphaned apply journal with no matching staged diffs')
               WHERE id = $1 AND state = 'APPLYING'`,
              [journalRow.id]
            );
          }
          return [];
        }

        let inspected;
        try {
          inspected = batchDiffs.map(diff => {
            const journalEntry = journalEntryByDiffId.get(diff.id) || null;
            const stagedHash = journalEntry?.stagedHash ?? diff.sha256_hash;
            const originalHash = (journalEntry && 'originalHash' in journalEntry)
              ? journalEntry.originalHash
              : diff.original_sha256;
            const originalContent = (journalEntry && 'originalContent' in journalEntry)
              ? journalEntry.originalContent
              : diff.original_content;

            // Recanonicalize target paths strictly against authoritative diff.project_path
            const canonicalTarget = canonicalizePaths(diff.project_path, diff.file_path);
            const authoritativeFullPath = path.resolve(canonicalTarget.projectPath, canonicalTarget.filePath);
            const lexicalTargetPath = path.isAbsolute(diff.file_path)
              ? path.resolve(diff.file_path)
              : path.resolve(canonicalTarget.projectPath, diff.file_path);

            // Guard against target or any ancestor directory becoming a symlink after stage/apply
            assertNotUnexpectedSymlink(lexicalTargetPath, fsOps, Boolean(journalEntry?.wasSymlink));
            if (lexicalTargetPath.split(path.sep).join('/') !== authoritativeFullPath.split(path.sep).join('/') && !journalEntry?.wasSymlink) {
              throwJournalPathEscape(
                `target path '${lexicalTargetPath}' changed identity to '${authoritativeFullPath}'.`
              );
            }
            assertRollbackDestinationSafe({
              canonicalBaseProject: canonicalTarget.projectPath,
              relPath: canonicalTarget.filePath,
              expectedFullPath: authoritativeFullPath,
              fsOps,
              allowSymlink: Boolean(journalEntry?.wasSymlink)
            });

            if (journalEntry?.fullPath) {
              // Compare lexically/directly against the originally journaled fullPath without re-running realpathSync
              const journalFullPath = path.resolve(String(journalEntry.fullPath));
              const relJournal = path.relative(canonicalTarget.projectPath, journalFullPath);
              if (isParentTraversal(relJournal) || path.isAbsolute(relJournal)) {
                throwJournalPathEscape(
                  `journal fullPath '${journalEntry.fullPath}' traverses outside project root '${canonicalTarget.projectPath}'.`
                );
              }
              const normalizedJournalFullPath = journalFullPath.split(path.sep).join('/');
              const normalizedAuthoritative = authoritativeFullPath.split(path.sep).join('/');
              if (normalizedJournalFullPath !== normalizedAuthoritative) {
                const escErr = new Error(
                  `JOURNAL_PATH_ESCAPE: journal fullPath '${journalEntry.fullPath}' does not match authoritative diff path '${authoritativeFullPath}'.`
                );
                escErr.code = 'JOURNAL_PATH_ESCAPE';
                throw escErr;
              }
            }

            const existedAtStage = (journalEntry && 'diskExisted' in journalEntry)
              ? Boolean(journalEntry.diskExisted)
              : (originalContent === '');

            const { exists: diskExists, content: diskContent } = readTextIfExists(authoritativeFullPath, fsOps);
            const diskHash = diskExists
              ? crypto.createHash('sha256').update(diskContent).digest('hex')
              : null;

            const isRenamed = diskExists && diskHash === stagedHash;
            const isUntouched = originalHash
              ? (diskExists && diskHash === originalHash)
              : (existedAtStage ? (diskExists && diskContent === '') : !diskExists);
            const isDrift = !isRenamed && !isUntouched;
            const ownedTempNames = ownedTempNamesByDiffId.get(diff.id) || null;

            return {
              diff,
              journalEntry,
              stagedHash,
              originalHash,
              originalContent,
              existedAtStage,
              canonicalProjectPath: canonicalTarget.projectPath,
              relativeFilePath: canonicalTarget.filePath,
              fullPath: authoritativeFullPath,
              diskExists,
              diskHash,
              isRenamed,
              isUntouched,
              isDrift,
              ownedTempNames,
              originalMode: typeof journalEntry?.originalMode === 'number'
                ? journalEntry.originalMode
                : (diskExists ? readFileModeIfExists(authoritativeFullPath, fsOps) : null)
            };
          });

          // Clean orphaned temp files for all files in this batch (revalidating parent symlinks & propagating I/O errors)
          for (const item of inspected) {
            assertRollbackDestinationSafe({
              canonicalBaseProject: item.canonicalProjectPath || item.diff?.project_path || null,
              relPath: item.relativeFilePath || item.diff?.file_path || null,
              expectedFullPath: item.fullPath,
              fsOps,
              allowSymlink: Boolean(item.journalEntry?.wasSymlink)
            });
            cleanOrphanedTempFiles(item.fullPath, fsOps, {
              throwOnIoError: true,
              ownedTempNames: item.ownedTempNames
            });
          }
        } catch (inspectIoErr) {
          if (inspectIoErr?.code === 'JOURNAL_PATH_ESCAPE' || /traverses outside project root/i.test(inspectIoErr?.message || '')) {
            throw inspectIoErr;
          }
          try {
            await queryFn(
              `UPDATE krusch_apply_journal SET error_message = $1 WHERE task_id = $2 AND state = 'APPLYING'`,
              [`COMPOUND_RECOVERY_IO_ERROR: ${inspectIoErr.message}`, taskId]
            );
          } catch (dbErr) {
            console.error(`[KruschStateManager] Failed to update journal error_message during recovery inspection for task ${taskId}: ${dbErr.message}`);
          }
          try {
            await queryFn(
              `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
               VALUES ($1, NULL, 'recovery_deferred_io_error', $2, NOW())`,
              [taskId, JSON.stringify({ error: inspectIoErr.message, code: inspectIoErr.code || null, phase: 'inspect' })]
            );
          } catch (dbErr) {
            console.error(`[KruschStateManager] Failed to record recovery_deferred_io_error event for task ${taskId}: ${dbErr.message}`);
          }

          if (options?.strict === true) {
            throw inspectIoErr;
          }
          return [{
            taskId,
            outcome: 'RECOVERY_DEFERRED_IO_ERROR',
            error: inspectIoErr.message
          }];
        }

        const anyDrift = inspected.some(i => i.isDrift);
        const allRenamed = inspected.every(i => i.isRenamed);
        const allUntouched = inspected.every(i => i.isUntouched);

        if (anyDrift) {
          // Case 3: Drift detected on one or more files in the batch.
          // First roll back any verified renamed files so partial renames are never stranded,
          // while preserving drifted files untouched and marking them REJECTED.
          validateBasePreimagesForRollback(inspected);
          try {
            const reservedRollbackTemps = reserveRollbackTempNamesForItems(inspected);
            await persistRollbackTempNamesToJournals(
              queryFn,
              taskId,
              taskJournalRes.rows,
              reservedRollbackTemps,
              { throwOnError: true }
            );
            rollbackRenamedDiskItems(inspected, fsOps);
          } catch (ioErr) {
            if (ioErr?.code === 'JOURNAL_PATH_ESCAPE') {
              throw ioErr;
            }
            try {
              await queryFn(
                `UPDATE krusch_apply_journal SET error_message = $1 WHERE task_id = $2 AND state = 'APPLYING'`,
                [`COMPOUND_RECOVERY_IO_ERROR: ${ioErr.message}`, taskId]
              );
            } catch (dbErr) {
              console.error(`[KruschStateManager] Failed to update journal error_message during drift rollback for task ${taskId}: ${dbErr.message}`);
            }
            try {
              await queryFn(
                `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
                 VALUES ($1, NULL, 'recovery_deferred_io_error', $2, NOW())`,
                [taskId, JSON.stringify({ error: ioErr.message, code: ioErr.code || null, phase: 'drift_rollback' })]
              );
            } catch (dbErr) {
              console.error(`[KruschStateManager] Failed to record recovery_deferred_io_error event for task ${taskId}: ${dbErr.message}`);
            }

            if (options?.strict === true) {
              throw ioErr;
            }
            return [{
              taskId,
              outcome: 'RECOVERY_DEFERRED_IO_ERROR',
              error: ioErr.message
            }];
          }

          const batchRecovered = [];
          await withTxFn(async (client) => {
            for (const item of inspected) {
              if (item.isDrift) {
                await client.query(`UPDATE krusch_staged_diffs SET status = 'REJECTED' WHERE id = $1`, [item.diff.id]);
                await client.query(
                  `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
                   VALUES ($1, NULL, 'drift_detected', $2, NOW())`,
                  [taskId, JSON.stringify({
                    diffId: item.diff.id,
                    filePath: item.diff.file_path,
                    outcome: 'DRIFT_DETECTED_REJECTED',
                    diskHash: item.diskHash,
                    stagedHash: item.stagedHash,
                    originalHash: item.originalHash,
                    reason: 'Disk contents modified out-of-band during crash recovery'
                  })]
                );
                batchRecovered.push({ id: item.diff.id, filePath: item.diff.file_path, outcome: 'DRIFT_REJECTED' });
              } else {
                await client.query(`UPDATE krusch_staged_diffs SET status = 'PENDING' WHERE id = $1`, [item.diff.id]);
                if (item.isRenamed) {
                  await client.query(
                    `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
                     VALUES ($1, NULL, 'recovery_performed', $2, NOW())`,
                    [taskId, JSON.stringify({
                      diffId: item.diff.id,
                      filePath: item.diff.file_path,
                      outcome: 'BATCH_ROLLBACK_REVERTED_TO_PENDING',
                      wasRenamed: true,
                      reason: 'Peer file drifted during crash recovery; verified renamed file rolled back to base preimage'
                    })]
                  );
                }
                batchRecovered.push({ id: item.diff.id, filePath: item.diff.file_path, outcome: 'REVERTED_TO_PENDING' });
              }
            }
            await client.query(
              `UPDATE krusch_apply_journal
               SET state = 'FAILED', completed_at = NOW(), error_message = COALESCE(error_message, 'Working tree drift detected during crash recovery')
               WHERE task_id = $1 AND state = 'APPLYING'`,
              [taskId]
            );
          });
          return batchRecovered;
        } else if (allRenamed) {
          // Case 1: Complete rename across all files in the batch.
          // Lock rows FOR UPDATE and revalidate hashes + recomputed staged_content SHA-256 before promoting.
          const batchRecovered = [];
          let validationMismatch = null;
          await withTxFn(async (client) => {
            const ids = inspected.map(i => i.diff.id);
            const inspectedIdSet = new Set(ids);
            const requiredJournalIds = Array.from(journalDiffIds);
            const lockIds = Array.from(new Set([...ids, ...requiredJournalIds])).sort((a, b) => a - b);
            const lockedRes = await client.query(
              `SELECT id, status, sha256_hash, original_sha256, staged_content, file_path
               FROM krusch_staged_diffs
               WHERE id = ANY($1::int[]) AND task_id = $2
               ORDER BY id ASC
               FOR UPDATE`,
              [lockIds, taskId]
            );
            const lockedById = new Map((lockedRes.rows || []).map(r => [r.id, r]));

            for (const jDiffId of requiredJournalIds) {
              const locked = lockedById.get(jDiffId);
              if (!locked) {
                validationMismatch = `RECOVERY_JOURNAL_MEMBER_MISSING: journal diff ${jDiffId} is missing from krusch_staged_diffs before APPLIED promotion.`;
                break;
              }
              if (!['APPLYING', 'PENDING', 'APPLIED'].includes(locked.status)) {
                validationMismatch = `RECOVERY_JOURNAL_MEMBER_INELIGIBLE: journal diff ${jDiffId} ('${locked.file_path}') is '${locked.status}' (expected APPLYING, PENDING, or APPLIED).`;
                break;
              }
              if (!inspectedIdSet.has(jDiffId)) {
                validationMismatch = `RECOVERY_JOURNAL_MEMBER_MISSING: journal diff ${jDiffId} ('${locked.file_path}') was not included in inspected recovery set.`;
                break;
              }
            }

            if (!validationMismatch) {
              for (const item of inspected) {
                const locked = lockedById.get(item.diff.id);
                if (!locked) {
                  validationMismatch = `RECOVERY_ROW_MISSING: diff ${item.diff.id} ('${item.diff.file_path}') disappeared before APPLIED promotion.`;
                  break;
                }
                const allowedStatuses = item.journalEntry
                  ? ['APPLYING', 'PENDING', 'APPLIED']
                  : ['APPLYING'];
                if (!allowedStatuses.includes(locked.status)) {
                  validationMismatch = `RECOVERY_STATUS_MISMATCH: diff ${item.diff.id} ('${item.diff.file_path}') is '${locked.status}' (expected ${allowedStatuses.join(' or ')}).`;
                  break;
                }
                const recomputedStagedHash = crypto.createHash('sha256').update(locked.staged_content ?? '').digest('hex');
                if (recomputedStagedHash !== item.stagedHash) {
                  validationMismatch = `RECOVERY_HASH_MISMATCH: recomputed staged_content SHA-256 (${recomputedStagedHash}) does not match journal/expected stagedHash (${item.stagedHash}) for diff ${item.diff.id} ('${item.diff.file_path}').`;
                  break;
                }
                if (locked.sha256_hash !== item.stagedHash) {
                  validationMismatch = `RECOVERY_HASH_MISMATCH: DB sha256_hash (${locked.sha256_hash}) does not match journal/expected stagedHash (${item.stagedHash}) for diff ${item.diff.id} ('${item.diff.file_path}').`;
                  break;
                }
                if ((locked.original_sha256 ?? null) !== (item.originalHash ?? null)) {
                  validationMismatch = `RECOVERY_BASE_HASH_MISMATCH: DB original_sha256 (${locked.original_sha256 ?? 'null'}) does not match journal/expected originalHash (${item.originalHash ?? 'null'}) for diff ${item.diff.id} ('${item.diff.file_path}').`;
                  break;
                }
              }
            }

            if (validationMismatch) {
              await client.query(
                `UPDATE krusch_apply_journal SET error_message = $1 WHERE task_id = $2 AND state = 'APPLYING'`,
                [validationMismatch, taskId]
              );
              await client.query(
                `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
                 VALUES ($1, NULL, 'recovery_deferred_integrity_error', $2, NOW())`,
                [taskId, sanitizePgJsonb({ error: validationMismatch, diffIds: lockIds })]
              );
              return;
            }

            for (const item of inspected) {
              const locked = lockedById.get(item.diff.id);
              if (locked.status !== 'APPLIED') {
                await client.query(
                  `UPDATE krusch_staged_diffs SET status = 'APPLIED', applied_at = NOW() WHERE id = $1 AND task_id = $2 AND status IN ('APPLYING', 'PENDING')`,
                  [item.diff.id, taskId]
                );
              }
              await client.query(
                `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
                 VALUES ($1, NULL, 'recovery_performed', $2, NOW())`,
                [taskId, JSON.stringify({
                  diffId: item.diff.id,
                  filePath: item.diff.file_path,
                  outcome: 'MARKED_APPLIED',
                  reason: 'Live disk file matched staged content SHA-256'
                })]
              );
              batchRecovered.push({ id: item.diff.id, filePath: item.diff.file_path, outcome: 'APPLIED' });
            }
            await client.query(
              `UPDATE krusch_apply_journal SET state = 'APPLIED', completed_at = NOW(), error_message = NULL WHERE task_id = $1 AND state = 'APPLYING'`,
              [taskId]
            );
          });

          if (validationMismatch) {
            if (options?.strict === true) {
              const err = new Error(validationMismatch);
              err.code = 'RECOVERY_INTEGRITY_MISMATCH';
              throw err;
            }
            return [{
              taskId,
              outcome: 'RECOVERY_DEFERRED_INTEGRITY_ERROR',
              error: validationMismatch
            }];
          }
          return batchRecovered;
        } else if (allUntouched) {
          // Case 2: No rename occurred across all files in the batch
          const batchRecovered = [];
          await withTxFn(async (client) => {
            for (const item of inspected) {
              await client.query(`UPDATE krusch_staged_diffs SET status = 'PENDING' WHERE id = $1`, [item.diff.id]);
              await client.query(
                `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
                 VALUES ($1, NULL, 'recovery_performed', $2, NOW())`,
                [taskId, JSON.stringify({
                  diffId: item.diff.id,
                  filePath: item.diff.file_path,
                  outcome: 'REVERTED_TO_PENDING',
                  reason: 'Live disk file matched original base SHA-256; reverted to PENDING'
                })]
              );
              batchRecovered.push({ id: item.diff.id, filePath: item.diff.file_path, outcome: 'REVERTED_TO_PENDING' });
            }
            await client.query(
              `UPDATE krusch_apply_journal SET state = 'ROLLED_BACK', completed_at = NOW(), error_message = NULL WHERE task_id = $1 AND state = 'APPLYING'`,
              [taskId]
            );
          });
          return batchRecovered;
        } else {
          // Case 4: Partial batch crash! Some files were renamed, others were not.
          // 1. First validate ALL base preimage hashes BEFORE mutating disk.
          validateBasePreimagesForRollback(inspected);

          // 2. Persist reserved rollback temp filenames BEFORE creating temp files, then perform disk rollbacks.
          try {
            const reservedRollbackTemps = reserveRollbackTempNamesForItems(inspected);
            await persistRollbackTempNamesToJournals(
              queryFn,
              taskId,
              taskJournalRes.rows,
              reservedRollbackTemps,
              { throwOnError: true }
            );
            rollbackRenamedDiskItems(inspected, fsOps);
          } catch (ioErr) {
            if (ioErr?.code === 'JOURNAL_PATH_ESCAPE') {
              throw ioErr;
            }
            // 3. Compound I/O fault during disk rollback: preserve APPLYING state so next recovery heals remaining files!
            try {
              await queryFn(
                `UPDATE krusch_apply_journal SET error_message = $1 WHERE task_id = $2 AND state = 'APPLYING'`,
                [`COMPOUND_RECOVERY_IO_ERROR: ${ioErr.message}`, taskId]
              );
            } catch (dbErr) {
              console.error(`[KruschStateManager] Failed to update journal error_message during recovery for task ${taskId}: ${dbErr.message}`);
            }
            try {
              await queryFn(
                `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
                 VALUES ($1, NULL, 'recovery_deferred_io_error', $2, NOW())`,
                [taskId, JSON.stringify({ error: ioErr.message, code: ioErr.code || null, phase: 'rollback' })]
              );
            } catch (dbErr) {
              console.error(`[KruschStateManager] Failed to record recovery_deferred_io_error event for task ${taskId}: ${dbErr.message}`);
            }

            if (options?.strict === true) {
              throw ioErr;
            }
            return [{
              taskId,
              outcome: 'RECOVERY_DEFERRED_IO_ERROR',
              error: ioErr.message
            }];
          }

          // 4. Commit PENDING status + ROLLED_BACK journal atomically after all disk rollbacks succeed.
          const batchRecovered = [];
          await withTxFn(async (client) => {
            for (const item of inspected) {
              await client.query(`UPDATE krusch_staged_diffs SET status = 'PENDING' WHERE id = $1`, [item.diff.id]);
              await client.query(
                `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
                 VALUES ($1, NULL, 'recovery_performed', $2, NOW())`,
                [taskId, JSON.stringify({
                  diffId: item.diff.id,
                  filePath: item.diff.file_path,
                  outcome: 'BATCH_ROLLBACK_REVERTED_TO_PENDING',
                  wasRenamed: item.isRenamed,
                  reason: 'Partial batch apply detected on crash recovery; atomically rolled back renamed files to base content'
                })]
              );
              batchRecovered.push({
                id: item.diff.id,
                filePath: item.diff.file_path,
                outcome: 'BATCH_ROLLBACK_REVERTED_TO_PENDING'
              });
            }
            await client.query(
              `UPDATE krusch_apply_journal SET state = 'ROLLED_BACK', completed_at = NOW(), error_message = NULL WHERE task_id = $1 AND state = 'APPLYING'`,
              [taskId]
            );
          });
          return batchRecovered;
        }
      }, options);

      if (taskRecovered && taskRecovered.length > 0) {
        recovered.push(...taskRecovered);
      }
    }

    return recovered;
  }

  /**
   * Apply multiple staged diffs as a single atomic unit (all files or none).
   * Enforces verification requirements, pre-commit drift checks, journaled APPLYING state,
   * tempfile fsync, parent directory fsync, and compound-fault-safe rollback.
   */
  static async applyDiffBatch(taskId, diffIds = null, projectPath = null, options = {}) {
    return await withTaskApplyLock(taskId, async () => {
      const fsOps = options?.fsOps || fs;
      const queryFn = options?.queryFn || scopedQuery;
      const withTxFn = options?.withTransactionFn || scopedWithTransaction;

      const task = await KruschStateManager.getTask(taskId);
      if (!task) throw new Error(`Task '${taskId}' not found.`);

      if (task.phase !== 'APPROVAL_GATE') {
        throw new Error(`Cannot apply staged diffs: Task '${taskId}' is in '${task.phase}' phase (must be APPROVAL_GATE).`);
      }

      const latestVerif = await KruschStateManager.getLatestVerificationRun(taskId);
      if (!latestVerif || !latestVerif.passed || latestVerif.exit_code !== 0) {
        throw new Error(`Refusing to apply diffs: Ground-truth verification is failing (Exit code: ${latestVerif?.exit_code ?? 'none'}).`);
      }

      const canonicalTaskProject = canonicalizePaths(task.project_path || process.cwd(), '.').projectPath;
      if (projectPath) {
        const canonicalRequestedProject = canonicalizePaths(projectPath, '.').projectPath;
        if (canonicalRequestedProject !== canonicalTaskProject) {
          const mismatchErr = new Error(
            `PROJECT_PATH_MISMATCH: requested projectPath '${canonicalRequestedProject}' does not match task '${taskId}' project_path '${canonicalTaskProject}'.`
          );
          mismatchErr.code = 'PROJECT_PATH_MISMATCH';
          throw mismatchErr;
        }
      }
      const canonicalBaseProject = canonicalTaskProject;

      // Pre-flight compound-recovery check: reconcile any residual APPLYING rows or journal entries for this task
      let promotedInPreFlight = [];
      const inFlightRes = await queryFn(
        `SELECT id FROM krusch_staged_diffs WHERE task_id = $1 AND status = 'APPLYING' ORDER BY id ASC`,
        [taskId]
      );
      const inFlightJournalRes = await queryFn(
        `SELECT id, files FROM krusch_apply_journal WHERE task_id = $1 AND state = 'APPLYING' ORDER BY id ASC`,
        [taskId]
      );
      if (inFlightRes.rows.length > 0 || inFlightJournalRes.rows.length > 0) {
        const inFlightIds = new Set(inFlightRes.rows.map(r => r.id));
        for (const jRow of inFlightJournalRes.rows) {
          for (const entry of parseJournalFiles(jRow.files)) {
            if (entry && entry.diffId !== undefined && entry.diffId !== null) {
              const idNum = Number(entry.diffId);
              if (Number.isInteger(idNum)) {
                inFlightIds.add(idNum);
              }
            }
          }
        }
        const rec = await KruschStateManager.recoverInFlightApplies(canonicalBaseProject, {
          ...options,
          strict: true,
          taskId,
          _heldTaskLockId: taskId
        });
        promotedInPreFlight = rec.filter(
          r => r.outcome === 'APPLIED' && inFlightIds.has(r.id) && (!diffIds || diffIds.includes(r.id))
        );
      }

      // Refuse apply if any requested or active diff is REJECTED (scoped to task_id)
      if (diffIds && diffIds.length > 0) {
        const explicitRows = await queryFn(
          `SELECT id, status, file_path FROM krusch_staged_diffs WHERE id = ANY($1::int[]) AND task_id = $2`,
          [diffIds, taskId]
        );
        const rejected = explicitRows.rows.find(r => r.status === 'REJECTED');
        if (rejected) {
          throw new Error(`Refusing to apply diff ${rejected.id} for '${rejected.file_path}': staged diff has been REJECTED (e.g. working tree drift detected). It must be re-staged and re-verified.`);
        }
      } else {
        const rejectedRows = await queryFn(
          `SELECT id, status, file_path FROM krusch_staged_diffs WHERE task_id = $1 AND status = 'REJECTED'`,
          [taskId]
        );
        if (rejectedRows.rows.length > 0) {
          throw new Error(`Refusing to apply diffs: Task '${taskId}' has ${rejectedRows.rows.length} REJECTED staged diff(s) (e.g. '${rejectedRows.rows[0].file_path}'). Modifications must be re-staged and re-verified before applying.`);
        }
      }

      const pendingRes = await queryFn(
        `SELECT * FROM krusch_staged_diffs WHERE task_id = $1 AND status = 'PENDING' ORDER BY id ASC`,
        [taskId]
      );
      const pendingDiffs = pendingRes.rows;
      const targets = diffIds
        ? pendingDiffs.filter(d => diffIds.includes(d.id))
        : pendingDiffs;

      if (targets.length === 0) {
        if (promotedInPreFlight.length > 0) {
          return {
            status: 'APPLIED',
            appliedCount: promotedInPreFlight.length,
            diffs: promotedInPreFlight.map(r => ({ id: r.id, filePath: r.filePath }))
          };
        }
        return { status: 'NOOP', appliedCount: 0, message: 'No pending staged diffs to apply.' };
      }

      // Verification freshness check:
      // 1. If latestVerif recorded a non-empty file_manifest, verify every target diff matches it.
      const manifestEntries = Array.isArray(latestVerif.file_manifest)
        ? latestVerif.file_manifest
        : (typeof latestVerif.file_manifest === 'string'
          ? (() => { try { const p = JSON.parse(latestVerif.file_manifest); return Array.isArray(p) ? p : []; } catch { return []; } })()
          : []);
      if (manifestEntries.length > 0) {
        const manifestMap = new Map();
        for (const entry of manifestEntries) {
          const entryPath = entry?.path || entry?.filePath || entry?.file_path;
          const entrySha = entry?.sha256 || entry?.sha256_hash;
          if (entryPath && entrySha) {
            manifestMap.set(entryPath, entrySha);
          }
        }
        if (manifestMap.size > 0) {
          for (const diff of targets) {
            const expectedSha = manifestMap.get(diff.file_path);
            if (!expectedSha || expectedSha !== diff.sha256_hash) {
              const staleErr = new Error(
                `VERIFICATION_STALE: staged diff ${diff.id} for '${diff.file_path}' (hash ${diff.sha256_hash}) does not match verification run #${latestVerif.id} manifest.`
              );
              staleErr.code = 'VERIFICATION_STALE';
              throw staleErr;
            }
          }
        }
      }

      // 2. Reject if any target diff was re-staged with modified bytes after latestVerif (works even with no manifest).
      const targetIdSet = new Set(targets.map(d => d.id));
      const restageRes = await queryFn(
        `SELECT payload FROM krusch_events WHERE task_id = $1 AND event_type = 'diff_restaged' ORDER BY id DESC`,
        [taskId]
      );
      for (const ev of (restageRes.rows || [])) {
        const payload = typeof ev.payload === 'string'
          ? (() => { try { return JSON.parse(ev.payload); } catch { return null; } })()
          : ev.payload;
        if (!payload) continue;
        const evDiffId = Number(payload.diffId);
        if (!targetIdSet.has(evDiffId)) continue;
        const verifAtRestage = payload.latestVerificationRunId;
        if (verifAtRestage !== null && verifAtRestage !== undefined && Number(latestVerif.id) <= Number(verifAtRestage)) {
          const staleErr = new Error(
            `VERIFICATION_STALE: staged diff ${evDiffId} for '${payload.filePath}' was modified after verification run #${latestVerif.id}. Re-run verification before applying.`
          );
          staleErr.code = 'VERIFICATION_STALE';
          throw staleErr;
        }
      }

      // Step 1: Pre-Commit integrity & drift detection across ALL target files before mutating disk
      const verifiedTargets = [];
      for (const diff of targets) {
        if (diff.project_path) {
          const canonicalDiffProject = canonicalizePaths(diff.project_path, '.').projectPath;
          if (canonicalDiffProject !== canonicalBaseProject) {
            const mismatchErr = new Error(
              `PROJECT_PATH_MISMATCH: diff ${diff.id} project_path '${canonicalDiffProject}' does not match task '${taskId}' project_path '${canonicalBaseProject}'.`
            );
            mismatchErr.code = 'PROJECT_PATH_MISMATCH';
            throw mismatchErr;
          }
        }

        const computedStagedHash = crypto.createHash('sha256').update(diff.staged_content ?? '').digest('hex');
        if (diff.sha256_hash && computedStagedHash !== diff.sha256_hash) {
          const corruptErr = new Error(
            `CORRUPT_STAGED_CONTENT: staged_content SHA-256 (${computedStagedHash}) does not match stored sha256_hash (${diff.sha256_hash}) for file '${diff.file_path}'.`
          );
          corruptErr.code = 'CORRUPT_STAGED_CONTENT';
          throw corruptErr;
        }

        const canonical = canonicalizePaths(canonicalBaseProject, diff.file_path);
        const fullPath = path.resolve(canonical.projectPath, canonical.filePath);
        const targetDir = path.dirname(fullPath);

        const { exists: diskExists, content: diskContent } = readTextIfExists(fullPath, fsOps);
        const originalMode = diskExists ? readFileModeIfExists(fullPath, fsOps) : null;
        const diskHash = diskExists
          ? crypto.createHash('sha256').update(diskContent).digest('hex')
          : null;

        const expectedHash = diff.original_sha256 || null;
        if (diskHash !== expectedHash) {
          await queryFn(
            `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
             VALUES ($1, NULL, 'drift_detected', $2, NOW())`,
            [taskId, JSON.stringify({
              diffId: diff.id,
              filePath: diff.file_path,
              expectedHash,
              currentDiskHash: diskHash
            })]
          );
          const driftErr = new Error(
            `Refusing to apply staged diff to disk: working tree file '${diff.file_path}' was modified after diff was staged. Expected base hash: ${expectedHash || 'none'}, current disk hash: ${diskHash || 'none'}. Staged diff must be rebased and re-verified.`
          );
          driftErr.code = 'WORKING_TREE_DRIFT_DETECTED';
          throw driftErr;
        }

        verifiedTargets.push({
          diff,
          canonicalProjectPath: canonical.projectPath,
          relativeFilePath: canonical.filePath,
          fullPath,
          targetDir,
          stagedHash: computedStagedHash,
          originalContent: diskContent,
          originalMode,
          diskExisted: diskExists
        });
      }

      // Step 2: Write temporary sibling files and fsync to storage media (closing fd & unlinking all temp files on error)
      const preparedFiles = [];
      try {
        for (const item of verifiedTargets) {
          fsOps.mkdirSync(item.targetDir, { recursive: true });
          const randSuffix = crypto.randomBytes(4).toString('hex');
          const tempFileName = `.${path.basename(item.fullPath)}.krusch-tmp-${Date.now()}-${randSuffix}`;
          const tempPath = path.resolve(item.targetDir, tempFileName);
          const fd = fsOps.openSync(tempPath, 'w');
          try {
            let writeErr = null;
            try {
              writeAllSync(fd, item.diff.staged_content, tempPath, fsOps);
              applyFileMode(fd, tempPath, item.originalMode, fsOps);
              fsOps.fsyncSync(fd);
            } catch (err) {
              writeErr = err;
              throw err;
            } finally {
              try {
                fsOps.closeSync(fd);
              } catch (closeErr) {
                if (!writeErr) {
                  throw closeErr;
                }
                console.warn(`[KruschStateManager] Failed to close temp fd for ${tempPath}: ${closeErr.message}`);
              }
            }
          } catch (tempErr) {
            try {
              fsOps.unlinkSync(tempPath);
            } catch (unlinkErr) {
              if (unlinkErr && unlinkErr.code !== 'ENOENT') {
                console.warn(`[KruschStateManager] Failed to unlink failed temp file ${tempPath}: ${unlinkErr.message}`);
              }
            }
            throw tempErr;
          }

          preparedFiles.push({
            diff: item.diff,
            canonicalProjectPath: item.canonicalProjectPath,
            relativeFilePath: item.relativeFilePath,
            tempPath,
            tempFileName,
            fullPath: item.fullPath,
            stagedHash: item.stagedHash,
            originalContent: item.originalContent,
            originalMode: item.originalMode,
            diskExisted: item.diskExisted
          });
        }
      } catch (prepErr) {
        for (const prep of preparedFiles) {
          try {
            fsOps.unlinkSync(prep.tempPath);
          } catch (unlinkErr) {
            if (unlinkErr && unlinkErr.code !== 'ENOENT') {
              console.warn(`[KruschStateManager] Failed to unlink prepared temp file ${prep.tempPath}: ${unlinkErr.message}`);
            }
          }
        }
        throw prepErr;
      }

      const targetIds = targets.map(d => d.id);
      const expectedById = new Map(verifiedTargets.map(v => [v.diff.id, v]));

      // Step 3: Write durable Two-Phase Commit Apply Journal in PostgreSQL atomically with APPLYING status intent
      const journalPayload = preparedFiles.map(f => ({
        diffId: f.diff.id,
        filePath: f.diff.file_path,
        stagedHash: f.stagedHash,
        originalHash: f.diff.original_sha256,
        originalContent: f.originalContent ?? null,
        originalMode: f.originalMode,
        diskExisted: Boolean(f.diskExisted),
        fullPath: f.fullPath,
        tempFileName: f.tempFileName,
        wasSymlink: false
      }));

      const withJournalTxFn = options?.withJournalTransactionFn || scopedWithTransaction;
      let journalId;
      try {
        await withJournalTxFn(async (client) => {
          // Lock selected rows FOR UPDATE and revalidate status and hashes before recording journal intent
          const lockedRes = await client.query(
            `SELECT id, status, original_sha256, sha256_hash, project_path
             FROM krusch_staged_diffs
             WHERE id = ANY($1::int[]) AND task_id = $2
             ORDER BY id ASC
             FOR UPDATE`,
            [targetIds, taskId]
          );
          if (lockedRes.rows.length !== targetIds.length) {
            throw new Error(`CONCURRENCY_LEASE_CONFLICT: One or more staged diffs changed or were removed before apply journal commit for task '${taskId}'.`);
          }
          for (const row of lockedRes.rows) {
            const expected = expectedById.get(row.id);
            if (!expected) {
              throw new Error(`CONCURRENCY_LEASE_CONFLICT: Unexpected diff ${row.id} locked during apply for task '${taskId}'.`);
            }
            if (row.status !== 'PENDING') {
              throw new Error(`CONCURRENCY_LEASE_CONFLICT: Diff ${row.id} is '${row.status}' (expected 'PENDING') before apply journal commit.`);
            }
            if ((row.original_sha256 ?? null) !== (expected.diff.original_sha256 ?? null)) {
              throw new Error(`CONCURRENCY_LEASE_CONFLICT: Diff ${row.id} original_sha256 changed before apply journal commit.`);
            }
            if ((row.sha256_hash ?? null) !== (expected.diff.sha256_hash ?? null)) {
              throw new Error(`CONCURRENCY_LEASE_CONFLICT: Diff ${row.id} sha256_hash changed before apply journal commit.`);
            }
            if (row.project_path) {
              const rowCanonical = canonicalizePaths(row.project_path, '.').projectPath;
              if (rowCanonical !== canonicalBaseProject) {
                throw new Error(`PROJECT_PATH_MISMATCH: Diff ${row.id} project_path changed before apply journal commit.`);
              }
            }
          }

          const journalRes = await client.query(`
            INSERT INTO krusch_apply_journal (task_id, project_path, state, files, created_at)
            VALUES ($1, $2, 'APPLYING', $3, NOW())
            RETURNING id;
          `, [taskId, canonicalBaseProject, JSON.stringify(journalPayload)]);
          journalId = journalRes.rows[0]?.id;

          // Journal APPLYING intent on staged diffs
          const markApplyingRes = await client.query(
            `UPDATE krusch_staged_diffs SET status = 'APPLYING' WHERE id = ANY($1::int[]) AND task_id = $2 AND status = 'PENDING'`,
            [targetIds, taskId]
          );
          if (typeof markApplyingRes.rowCount === 'number' && markApplyingRes.rowCount !== targetIds.length) {
            throw new Error(`CONCURRENCY_LEASE_CONFLICT: Expected to transition ${targetIds.length} PENDING diffs to APPLYING, updated ${markApplyingRes.rowCount}.`);
          }
          for (const diff of targets) {
            await client.query(
              `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
               VALUES ($1, NULL, 'apply_started', $2, NOW())`,
              [taskId, JSON.stringify({
                diffId: diff.id,
                filePath: diff.file_path,
                journalId
              })]
            );
          }
        });
      } catch (journalErr) {
        for (const prep of preparedFiles) {
          try {
            fsOps.unlinkSync(prep.tempPath);
          } catch (unlinkErr) {
            if (unlinkErr && unlinkErr.code !== 'ENOENT') {
              console.warn(`[KruschStateManager] Failed to unlink temp file ${prep.tempPath} after journal error: ${unlinkErr.message}`);
            }
          }
        }
        throw journalErr;
      }

      // Test hook for deterministic mid-apply crash testing before any rename (strictly test-only)
      const allowHooks = process.env.NODE_ENV === 'test' ||
        process.env.KRUSCH_ENABLE_TEST_HOOKS === '1' ||
        process.env.KRUSCH_ENABLE_TEST_HOOKS === 'true' ||
        process.env.npm_lifecycle_event === 'test';
      if (allowHooks && process.env.KRUSCH_TEST_HOOK_PAUSE_BEFORE_RENAME) {
        if (process.send) {
          process.send({ readyForKill: true });
        }
        if (process.env.KRUSCH_TEST_HOOK_MARKER_FILE) {
          try {
            fsOps.writeFileSync(process.env.KRUSCH_TEST_HOOK_MARKER_FILE, 'ready', 'utf-8');
          } catch (hookErr) {
            console.warn(`[KruschStateManager] Test hook marker write failed: ${hookErr.message}`);
          }
        }
        // Pause and await SIGKILL from parent test runner
        await new Promise(resolve => setTimeout(resolve, 30000));
      }

      // Step 4: Atomic POSIX Rename for all files with compound-fault-safe rollback on failure
      const renamedSoFar = [];
      try {
        for (const item of preparedFiles) {
          fsOps.renameSync(item.tempPath, item.fullPath);
          item.tempPath = null;
          renamedSoFar.push(item);
          fsyncDirectory(path.dirname(item.fullPath), fsOps);
          await queryFn(
            `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
             VALUES ($1, NULL, 'apply_fsync', $2, NOW())`,
            [taskId, JSON.stringify({
              diffId: item.diff.id,
              filePath: item.diff.file_path,
              journalId
            })]
          );

          // Test hook for deterministic mid-apply crash testing
          if (allowHooks && process.env.KRUSCH_TEST_HOOK_PAUSE_AFTER_FIRST_RENAME && renamedSoFar.length === 1) {
            if (process.send) {
              process.send({ readyForKill: true });
            }
            if (process.env.KRUSCH_TEST_HOOK_MARKER_FILE) {
              try {
                fsOps.writeFileSync(process.env.KRUSCH_TEST_HOOK_MARKER_FILE, 'ready', 'utf-8');
              } catch (hookErr) {
                console.warn(`[KruschStateManager] Test hook marker write failed: ${hookErr.message}`);
              }
            }
            if (process.env.KRUSCH_TEST_HOOK_SIMULATE_SIGKILL_IN_PROCESS === '1') {
              return { abortedMidBatch: true, signal: 'SIGKILL' };
            }
            // Pause and await SIGKILL from parent test runner
            await new Promise(resolve => setTimeout(resolve, 30000));
          }
        }
      } catch (renameErr) {
        const rollbackErrors = [];
        const reservedRollbackTemps = new Map();
        const reservedByDiffId = new Map();
        for (const item of renamedSoFar) {
          if (item.diskExisted) {
            const rbTempFileName = allocateAtomicTempFileName(item.fullPath);
            reservedByDiffId.set(item.diff.id, rbTempFileName);
            if (!reservedRollbackTemps.has(item.diff.id)) {
              reservedRollbackTemps.set(item.diff.id, []);
            }
            reservedRollbackTemps.get(item.diff.id).push(rbTempFileName);
          }
        }
        let rollbackJournalPersistFailed = false;
        if (journalId && reservedRollbackTemps.size > 0) {
          try {
            await persistRollbackTempNamesToJournals(
              queryFn,
              taskId,
              [{ id: journalId, files: journalPayload }],
              reservedRollbackTemps,
              { throwOnError: true }
            );
          } catch (persistErr) {
            rollbackJournalPersistFailed = true;
            rollbackErrors.push({
              filePath: renamedSoFar.find(i => i.diskExisted)?.diff.file_path || 'journal',
              error: `ROLLBACK_JOURNAL_PERSIST_FAILED: ${persistErr.message}`,
              code: persistErr.code || 'ROLLBACK_JOURNAL_PERSIST_FAILED'
            });
          }
        }

        if (!rollbackJournalPersistFailed) {
          for (const item of renamedSoFar) {
            try {
              const destGuard = {
                canonicalBaseProject: item.canonicalProjectPath || canonicalBaseProject,
                relPath: item.relativeFilePath || item.diff.file_path,
                expectedFullPath: item.fullPath,
                fsOps,
                allowSymlink: false
              };
              assertRollbackDestinationSafe(destGuard);
              // Verify current disk hash matches stagedHash before restoring preimage or unlinking
              const { exists: curExists, content: curContent } = readTextIfExists(item.fullPath, fsOps);
              const curHash = curExists
                ? crypto.createHash('sha256').update(curContent).digest('hex')
                : null;
              if (curHash !== item.stagedHash) {
                const alreadyOriginal = item.diskExisted
                  ? (curExists && curHash === (item.diff.original_sha256 || null))
                  : !curExists;
                if (alreadyOriginal) {
                  continue;
                }
                rollbackErrors.push({
                  filePath: item.diff.file_path,
                  error: `ROLLBACK_DRIFT_DETECTED: disk file changed externally during rollback (expected ${item.stagedHash}, found ${curHash || 'absent'})`,
                  code: 'ROLLBACK_DRIFT_DETECTED'
                });
                continue;
              }

              if (item.diskExisted) {
                assertRollbackDestinationSafe(destGuard);
                const rbTempFileName = reservedByDiffId.get(item.diff.id);
                atomicWriteFile(
                  item.fullPath,
                  item.originalContent ?? '',
                  fsOps,
                  {
                    ...(typeof item.originalMode === 'number' ? { mode: item.originalMode } : {}),
                    ...(rbTempFileName ? { tempFileName: rbTempFileName } : {}),
                    beforeRename: () => assertRollbackDestinationSafe(destGuard)
                  }
                );
              } else {
                assertRollbackDestinationSafe(destGuard);
                const unlinked = unlinkIfExists(item.fullPath, fsOps);
                if (unlinked) {
                  fsyncDirectory(path.dirname(item.fullPath), fsOps);
                }
              }
            } catch (rbErr) {
              rollbackErrors.push({
                filePath: item.diff.file_path,
                error: rbErr.message,
                code: rbErr.code || null
              });
            }
          }
        }

        // Clean up remaining temp files (revalidating parent symlinks before unlinking)
        for (const item of preparedFiles) {
          if (item.tempPath) {
            let guardOk = false;
            try {
              assertRollbackDestinationSafe({
                canonicalBaseProject: item.canonicalProjectPath || canonicalBaseProject,
                relPath: item.relativeFilePath || item.diff.file_path,
                expectedFullPath: item.fullPath,
                fsOps,
                allowSymlink: false
              });
              guardOk = true;
            } catch (guardErr) {
              if (guardErr?.code !== 'ENOENT') {
                rollbackErrors.push({
                  filePath: item.diff.file_path,
                  error: guardErr.message,
                  code: guardErr.code || null
                });
              }
            }
            if (guardOk) {
              try {
                fsOps.unlinkSync(item.tempPath);
              } catch (cleanupErr) {
                if (cleanupErr?.code !== 'ENOENT') {
                  console.warn(`[KruschStateManager] Failed to unlink temp file ${item.tempPath} after apply failure: ${cleanupErr.message}`);
                }
              }
            }
            item.tempPath = null;
          }
        }

        if (rollbackErrors.length > 0) {
          // Case 4B: Compound failure during rollback!
          // Preserve APPLYING status in both krusch_staged_diffs and krusch_apply_journal so recovery heals torn disk state.
          const rollbackSummary = rollbackErrors.map(e => `${e.filePath}:${e.error}`).join(', ');
          const compoundMessage = `COMPOUND_ROLLBACK_FAILED: primary=${renameErr.message}; rollback=${rollbackSummary}`;
          if (journalId) {
            try {
              await queryFn(
                `UPDATE krusch_apply_journal SET error_message = $1 WHERE id = $2`,
                [compoundMessage, journalId]
              );
            } catch (dbErr) {
              console.error(`[KruschStateManager] Failed to update journal ${journalId} after compound rollback error: ${dbErr.message}`);
            }
          }
          try {
            await queryFn(
              `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
               VALUES ($1, NULL, 'apply_rollback_failed', $2, NOW())`,
              [taskId, JSON.stringify({
                primaryError: renameErr.message,
                rollbackErrors,
                targetIds,
                journalId
              })]
            );
          } catch (dbErr) {
            console.error(`[KruschStateManager] Failed to record apply_rollback_failed event for task ${taskId}: ${dbErr.message}`);
          }

          const compoundErr = new Error(compoundMessage);
          compoundErr.code = 'COMPOUND_ROLLBACK_FAILED';
          compoundErr.rollbackErrors = rollbackErrors;
          throw compoundErr;
        }

        // Case 4A: Clean single-fault rollback
        await withTxFn(async (client) => {
          if (journalId) {
            await client.query(
              `UPDATE krusch_apply_journal
               SET state = 'ROLLED_BACK', completed_at = NOW(), error_message = $1
               WHERE id = $2`,
              [renameErr.message, journalId]
            );
          }
          await client.query(
            `UPDATE krusch_staged_diffs SET status = 'PENDING' WHERE id = ANY($1::int[]) AND task_id = $2`,
            [targetIds, taskId]
          );
          await client.query(
            `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
             VALUES ($1, NULL, 'apply_failed', $2, NOW())`,
            [taskId, JSON.stringify({
              error: renameErr.message,
              targetIds,
              journalId
            })]
          );
        });

        throw new Error(`MULTI_FILE_APPLY_FAILED: ${renameErr.message}`);
      }

      // Step 5: Atomically mark all rows as APPLIED in PostgreSQL and complete journal
      await withTxFn(async (client) => {
        const lockApplyingRes = await client.query(
          `SELECT id, status, sha256_hash
           FROM krusch_staged_diffs
           WHERE id = ANY($1::int[]) AND task_id = $2
           ORDER BY id ASC
           FOR UPDATE`,
          [targetIds, taskId]
        );
        if (lockApplyingRes.rows.length !== targetIds.length) {
          throw new Error(`CONCURRENCY_LEASE_CONFLICT: One or more staged diffs disappeared before APPLIED commit for task '${taskId}'.`);
        }
        for (const row of lockApplyingRes.rows) {
          const expected = expectedById.get(row.id);
          if (row.status !== 'APPLYING' || (expected && row.sha256_hash !== expected.stagedHash)) {
            throw new Error(`CONCURRENCY_LEASE_CONFLICT: Diff ${row.id} changed state (${row.status}) or hash before APPLIED commit.`);
          }
        }

        const markAppliedRes = await client.query(
          `UPDATE krusch_staged_diffs SET status = 'APPLIED', applied_at = NOW() WHERE id = ANY($1::int[]) AND task_id = $2 AND status = 'APPLYING'`,
          [targetIds, taskId]
        );
        if (typeof markAppliedRes.rowCount === 'number' && markAppliedRes.rowCount !== targetIds.length) {
          throw new Error(`CONCURRENCY_LEASE_CONFLICT: Expected to mark ${targetIds.length} APPLYING diffs as APPLIED, updated ${markAppliedRes.rowCount}.`);
        }
        if (journalId) {
          await client.query(
            `UPDATE krusch_apply_journal
             SET state = 'APPLIED', completed_at = NOW(), error_message = NULL
             WHERE id = $1`,
            [journalId]
          );
        }
        for (const diff of targets) {
          await client.query(
            `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
             VALUES ($1, NULL, 'apply_completed', $2, NOW())`,
            [taskId, JSON.stringify({
              diffId: diff.id,
              filePath: diff.file_path,
              journalId
            })]
          );
        }
      });

      return {
        status: 'APPLIED',
        appliedCount: targets.length,
        journalId,
        diffs: targets.map(d => ({ id: d.id, filePath: d.file_path }))
      };
    }, options);
  }

  /**
   * Explain the current task status, legal next transitions, and reasons for any blocked transitions.
   */
  static async explainTaskStatus(taskId) {
    const task = await KruschStateManager.getTask(taskId);
    if (!task) return null;

    const latestVerif = task.verifications[0] || null;
    const diffs = task.stagedDiffs;
    const pendingDiffs = diffs.filter(d => d.status === 'PENDING');
    const appliedDiffs = diffs.filter(d => d.status === 'APPLIED');
    const applyingDiffs = diffs.filter(d => d.status === 'APPLYING');

    const transitions = [
      { from: 'INIT', to: 'PLAN', reason: 'Context assembly and initial specialist selection.' },
      { from: 'INIT', to: 'ABORTED', reason: 'Explicit termination.' },
      { from: 'PLAN', to: 'IMPLEMENT', reason: 'Model emits staged file modifications.' },
      {
        from: 'PLAN',
        to: 'COMMITTED',
        invariant: diffs.length > 0 ? 'INV_NO_SHORTCUT_COMMITS' : null,
        reason: diffs.length > 0
          ? `BLOCKED: Cannot shortcut from PLAN to COMMITTED while staged diffs exist. Staged modifications must proceed through IMPLEMENT -> VERIFY -> APPROVAL_GATE.`
          : 'ALLOWED: Read-only task with zero staged diffs.'
      },
      { from: 'PLAN', to: 'ABORTED', reason: 'Explicit termination or turn budget exceeded.' },
      { from: 'IMPLEMENT', to: 'VERIFY', reason: 'Ground-truth test or verification command executed.' },
      { from: 'IMPLEMENT', to: 'ABORTED', reason: 'Explicit termination or loop detected.' },
      {
        from: 'VERIFY',
        to: 'APPROVAL_GATE',
        invariant: (!latestVerif || !latestVerif.passed || latestVerif.exit_code !== 0) ? 'INV_VERIFY_PASSED' : null,
        reason: !latestVerif
          ? 'BLOCKED: Cannot transition from VERIFY to APPROVAL_GATE without running at least one verification test'
          : (!latestVerif.passed || latestVerif.exit_code !== 0)
            ? `BLOCKED: Cannot transition to APPROVAL_GATE while ground-truth verification is failing (Exit Code: ${latestVerif.exit_code})`
            : `ALLOWED: Ground-truth tests passed (Run #${latestVerif.id}, Exit code: 0).`
      },
      { from: 'VERIFY', to: 'IMPLEMENT', reason: 'Test failed; model revising staged implementation.' },
      { from: 'VERIFY', to: 'ABORTED', reason: 'Verification budget exceeded or critical failure.' },
      {
        from: 'APPROVAL_GATE',
        to: 'COMMITTED',
        invariant: (pendingDiffs.length > 0 || applyingDiffs.length > 0)
          ? 'INV_NO_INCOMPLETE_COMMITS'
          : diffs.some(d => d.status === 'REJECTED')
            ? 'INV_NO_REJECTED_DIFFS'
            : null,
        reason: (pendingDiffs.length > 0 || applyingDiffs.length > 0)
          ? `BLOCKED: Cannot transition from APPROVAL_GATE to COMMITTED while unapplied staged diffs remain PENDING`
          : diffs.some(d => d.status === 'REJECTED')
            ? `BLOCKED: Cannot transition from APPROVAL_GATE to COMMITTED while staged diffs remain REJECTED`
            : 'ALLOWED: All staged diffs are applied to physical disk.'
      },
      { from: 'APPROVAL_GATE', to: 'IMPLEMENT', reason: 'User requested modifications.' },
      { from: 'APPROVAL_GATE', to: 'ABORTED', reason: 'User or policy rejected staged diffs.' }
    ];

    const currentTransitions = transitions.filter(t => t.from === task.phase);

    return {
      taskId: task.id,
      goal: task.goal,
      phase: task.phase,
      verificationCommand: task.verification_command || null,
      isTerminal: task.phase === 'COMMITTED' || task.phase === 'ABORTED',
      currentModel: task.current_model,
      latestVerification: latestVerif ? {
        id: latestVerif.id,
        command: latestVerif.command,
        passed: latestVerif.passed,
        exitCode: latestVerif.exit_code,
        failureModule: latestVerif.failure_module,
        durationMs: latestVerif.duration_ms
      } : null,
      diffSummary: {
        total: diffs.length,
        pending: pendingDiffs.length,
        applying: applyingDiffs.length,
        applied: appliedDiffs.length,
        committed: diffs.filter(d => d.status === 'COMMITTED').length,
        rejected: diffs.filter(d => d.status === 'REJECTED').length
      },
      possibleTransitions: currentTransitions
    };
  }

  /**
   * Format the output of explainTaskStatus as a deterministic human-readable string.
   */
  static formatExplainOutput(exp) {
    if (!exp) return 'Task not found.';
    const lines = [];
    lines.push(`📋 EXPLAIN DIAGNOSTIC: Task ${exp.taskId}`);
    lines.push(`Current Phase: ${exp.phase}${exp.isTerminal ? ' (Terminal)' : ''}`);
    lines.push(`Active Model:  ${exp.currentModel || 'none'}`);
    if (exp.verificationCommand) {
      lines.push(`Test Command:  ${exp.verificationCommand}`);
    }
    lines.push('');
    lines.push('Next Transition Feasibility:');
    for (const t of exp.possibleTransitions) {
      const isBlocked = t.reason.startsWith('BLOCKED');
      const icon = isBlocked ? '✗ BLOCKED' : '✓ ALLOWED';
      const invTag = t.invariant ? ` [${t.invariant}]` : '';
      lines.push(`  ${icon}${invTag} ${t.from} ➔ ${t.to}`);
      lines.push(`    ${t.reason}`);
    }
    return lines.join('\n');
  }

  /**
   * Get all pending staged diffs for a task.
   */
  static async getPendingDiffs(taskId) {
    const sql = `SELECT * FROM krusch_staged_diffs WHERE task_id = $1 AND status = 'PENDING' ORDER BY id ASC`;
    const res = await query(sql, [taskId]);
    return res.rows;
  }

  /**
   * Get all staged diffs for a task regardless of status.
   */
  static async getStagedDiffs(taskId) {
    const sql = `SELECT * FROM krusch_staged_diffs WHERE task_id = $1 ORDER BY id ASC`;
    const res = await query(sql, [taskId]);
    return res.rows;
  }

  /**
   * Get all active (PENDING, APPLYING, or APPLIED) staged diffs for a task.
   */
  static async getActiveDiffs(taskId) {
    const sql = `SELECT * FROM krusch_staged_diffs WHERE task_id = $1 AND status IN ('PENDING', 'APPLYING', 'APPLIED') ORDER BY id ASC`;
    const res = await query(sql, [taskId]);
    return res.rows;
  }

  /**
   * Update status of a staged diff (e.g. APPLIED, REJECTED).

   */
  static async updateDiffStatus(diffId, status) {
    const sql = `
      UPDATE krusch_staged_diffs
      SET status = $1::varchar(32), applied_at = (CASE WHEN $1::text = 'APPLIED' THEN NOW() ELSE NULL END)
      WHERE id = $2
      RETURNING *;
    `;
    const res = await query(sql, [status, diffId]);
    return res.rows[0];
  }

  /**
   * Request human-in-the-loop or policy approval.
   */
  static async requestApproval(taskId, { actionType, targetResource, requestedByModel, status = 'PENDING', decisionReason = null }) {
    const sql = `
      INSERT INTO krusch_approvals (task_id, action_type, target_resource, status, requested_by_model, decision_reason, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, NOW())
      RETURNING *;
    `;
    const res = await query(sql, [taskId, actionType, targetResource, status, requestedByModel, decisionReason]);
    return res.rows[0];
  }

  /**
   * Decide on an approval request.
   */
  static async decideApproval(approvalId, status, decisionReason) {
    const sql = `
      UPDATE krusch_approvals
      SET status = $1, decision_reason = $2, decided_at = NOW()
      WHERE id = $3
      RETURNING *;
    `;
    const res = await query(sql, [status, decisionReason, approvalId]);
    return res.rows[0];
  }

  /**
   * Record ground-truth test/verification execution.
   * Locks the parent task row with SELECT ... FOR UPDATE inside a transaction
   * to serialize concurrent runners and prevent race conditions with phase transitions.
   */
  static async recordVerificationRun(taskId, {
    command,
    exitCode,
    stdout,
    stderr,
    passed,
    failureModule = null,
    extractedErrors = [],
    sandboxType = 'process',
    sandboxConfig = {},
    envSnapshot = {},
    fileManifest = [],
    replayToken = null
  }, client = null) {
    const insertSql = `
      INSERT INTO krusch_verification_runs (
        task_id, command, exit_code, stdout, stderr, passed, failure_module, extracted_errors,
        sandbox_type, sandbox_config, env_snapshot, file_manifest, replay_token, created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
      RETURNING *;
    `;
    const params = [
      taskId,
      sanitizePgString(command) || '',
      exitCode,
      sanitizePgString(stdout) ?? '',
      sanitizePgString(stderr) ?? '',
      passed,
      sanitizePgString(failureModule),
      sanitizePgJsonb(extractedErrors || []),
      sandboxType || 'process',
      sanitizePgJsonb(sandboxConfig || {}),
      sanitizePgJsonb(envSnapshot || {}),
      sanitizePgJsonb(fileManifest || []),
      replayToken || null
    ];

    if (client) {
      // Lock parent task row to serialize concurrent verification runners
      await client.query('SELECT id FROM krusch_tasks WHERE id = $1 FOR UPDATE', [taskId]);
      const res = await client.query(insertSql, params);
      return res.rows[0];
    } else {
      return await withTransaction(async (txClient) => {
        await txClient.query('SELECT id FROM krusch_tasks WHERE id = $1 FOR UPDATE', [taskId]);
        const res = await txClient.query(insertSql, params);
        return res.rows[0];
      });
    }
  }

  /**
   * Get the authoritative latest verification run for a task.
   */
  static async getLatestVerificationRun(taskId, client = null) {
    const sql = `
      SELECT * FROM krusch_verification_runs
      WHERE task_id = $1
      ORDER BY id DESC, created_at DESC
      LIMIT 1;
    `;
    const res = client ? await client.query(sql, [taskId]) : await scopedQuery(sql, [taskId]);
    return res.rows[0] || null;
  }

  /**
   * Check if a task has any unapplied (PENDING) staged diffs.
   */
  static async hasUnappliedStagedDiffs(taskId, client = null) {
    const sql = `
      SELECT 1 FROM krusch_staged_diffs
      WHERE task_id = $1 AND status = 'PENDING'
      LIMIT 1;
    `;
    const res = client ? await client.query(sql, [taskId]) : await query(sql, [taskId]);
    return res.rows.length > 0;
  }

  /**
   * Check if a task has any staged diffs at all (regardless of status).
   */
  static async hasAnyStagedDiffs(taskId, client = null) {
    const sql = `
      SELECT 1 FROM krusch_staged_diffs
      WHERE task_id = $1
      LIMIT 1;
    `;
    const res = client ? await client.query(sql, [taskId]) : await query(sql, [taskId]);
    return res.rows.length > 0;
  }

  /**
   * Atomically record verification run and transition task phase under a single unbroken task row lock.
   */
  static async recordVerificationAndTransition(taskId, verifData, targetPhase = null, metadata = {}) {
    return await withTransaction(async (client) => {
      // 1. Lock task row in PostgreSQL (FOR UPDATE)
      const taskRes = await client.query('SELECT * FROM krusch_tasks WHERE id = $1 FOR UPDATE', [taskId]);
      if (taskRes.rows.length === 0) {
        throw new Error(`Task '${taskId}' not found for verification run.`);
      }

      // 2. Insert verification run under the row lock (persisting migration-011 columns)
      const insertSql = `
        INSERT INTO krusch_verification_runs (
          task_id, command, exit_code, stdout, stderr, passed, failure_module, extracted_errors,
          sandbox_type, sandbox_config, env_snapshot, file_manifest, replay_token, created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
        RETURNING *;
      `;
      const runRes = await client.query(insertSql, [
        taskId,
        sanitizePgString(verifData.command) || '',
        verifData.exitCode,
        sanitizePgString(verifData.stdout) ?? '',
        sanitizePgString(verifData.stderr) ?? '',
        verifData.passed,
        sanitizePgString(verifData.failureModule) || null,
        sanitizePgJsonb(verifData.extractedErrors || []),
        verifData.sandboxType || 'process',
        sanitizePgJsonb(verifData.sandboxConfig || {}),
        sanitizePgJsonb(verifData.envSnapshot || {}),
        sanitizePgJsonb(verifData.fileManifest || []),
        verifData.replayToken || null
      ]);

      let transitionResult = null;
      if (targetPhase) {
        transitionResult = await KruschStateManager._executeTransitionInsideTransaction(
          client,
          taskRes.rows[0],
          targetPhase,
          [],
          null,
          metadata
        );
      }

      return {
        verificationRun: runRes.rows[0],
        transition: transitionResult
      };
    });
  }

  /**
   * Helper to perform phase transition logic inside an already-open transaction with row locked.
   * @private
   */
  static async _executeTransitionInsideTransaction(client, task, targetPhase, allowedSourcePhases = [], guardValidator = null, metadata = {}) {
    const currentPhase = task.phase;

    // Idempotent terminal abort: ABORTED -> ABORTED succeeds cleanly under the FOR UPDATE row lock
    if (currentPhase === 'ABORTED' && targetPhase === 'ABORTED') {
      return {
        from: 'ABORTED',
        to: 'ABORTED',
        idempotent: true,
        task
      };
    }

    // Validate allowed transitions from the authoritative DB phase
    if (allowedSourcePhases.length > 0 && !allowedSourcePhases.includes(currentPhase)) {
      throw new Error(
        `Invalid FSM transition: cannot transition from ${currentPhase} to ${targetPhase}. Valid target states from ${currentPhase}: [${allowedSourcePhases.join(', ')}]`
      );
    }

    // Execute transactional guard validator
    if (guardValidator) {
      await guardValidator({ task, client, targetPhase });
    }

    // Update phase and metadata in PostgreSQL
    const updatedMetadata = {
      ...(task.metadata || {}),
      ...metadata,
      lastTransition: {
        from: currentPhase,
        to: targetPhase,
        timestamp: new Date().toISOString()
      }
    };

    const updateSql = `
      UPDATE krusch_tasks
      SET phase = $1, metadata = $2, updated_at = NOW()
      WHERE id = $3
      RETURNING *;
    `;
    const updateRes = await client.query(updateSql, [targetPhase, sanitizePgJsonb(updatedMetadata), task.id]);

    // Update staged diffs status upon terminal transitions
    if (targetPhase === 'COMMITTED') {
      await client.query(
        `UPDATE krusch_staged_diffs SET status = 'COMMITTED' WHERE task_id = $1 AND status = 'APPLIED'`,
        [task.id]
      );
    } else if (targetPhase === 'ABORTED') {
      await client.query(
        `UPDATE krusch_staged_diffs SET status = 'REJECTED' WHERE task_id = $1 AND status IN ('PENDING', 'APPLYING')`,
        [task.id]
      );
    }

    // Log transition event in krusch_events
    await client.query(`
      INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
      VALUES ($1, NULL, 'fsm_phase_transition', $2, NOW())
    `, [task.id, sanitizePgJsonb({ from: currentPhase, to: targetPhase, metadata })]);

    return {
      from: currentPhase,
      to: targetPhase,
      task: updateRes.rows[0]
    };
  }

  /**
   * Atomically transition a task's FSM phase inside PostgreSQL using row-level locking.
   * Prevents multi-process drift and guarantees invariant validation before write.
   */
  static async atomicTransitionPhase(taskId, targetPhase, allowedSourcePhases = [], guardValidator = null, metadata = {}) {
    return await withTransaction(async (client) => {
      // 1. Lock task row in PostgreSQL (FOR UPDATE)
      const taskRes = await client.query('SELECT * FROM krusch_tasks WHERE id = $1 FOR UPDATE', [taskId]);
      if (taskRes.rows.length === 0) {
        throw new Error(`Task '${taskId}' not found for atomic transition.`);
      }

      return await KruschStateManager._executeTransitionInsideTransaction(
        client,
        taskRes.rows[0],
        targetPhase,
        allowedSourcePhases,
        guardValidator,
        metadata
      );
    });
  }

  /**
   * Operator Action: Abort a task explicitly, release all held leases, and record event.
   */
  static async abortTask(taskId, reason = 'Aborted by operator') {
    const initialRes = await query('SELECT id, phase, project_path FROM krusch_tasks WHERE id = $1', [taskId]);
    const initialTask = initialRes.rows[0];
    if (!initialTask) throw new Error(`Task '${taskId}' not found.`);
    if (initialTask.phase === 'COMMITTED') {
      throw new Error(`Cannot abort task '${taskId}': task is already COMMITTED.`);
    }

    // Reconcile any active APPLYING diffs or journal entries before aborting so partial renames are never stranded
    const activeApplyingDiffs = await query(
      `SELECT id FROM krusch_staged_diffs WHERE task_id = $1 AND status = 'APPLYING' LIMIT 1`,
      [taskId]
    );
    const activeApplyingJournal = await query(
      `SELECT id FROM krusch_apply_journal WHERE task_id = $1 AND state = 'APPLYING' LIMIT 1`,
      [taskId]
    );
    if (activeApplyingDiffs.rows.length > 0 || activeApplyingJournal.rows.length > 0) {
      await KruschStateManager.recoverInFlightApplies(initialTask.project_path, {
        taskId,
        strict: true
      });
    }

    await withTransaction(async (client) => {
      const lockedRes = await client.query('SELECT * FROM krusch_tasks WHERE id = $1 FOR UPDATE', [taskId]);
      if (lockedRes.rows.length === 0) {
        throw new Error(`Task '${taskId}' not found.`);
      }
      const task = lockedRes.rows[0];
      if (task.phase === 'COMMITTED') {
        throw new Error(`Cannot abort task '${taskId}': task is already COMMITTED.`);
      }

      const stillApplyingDiffs = await client.query(
        `SELECT id FROM krusch_staged_diffs WHERE task_id = $1 AND status = 'APPLYING' LIMIT 1`,
        [taskId]
      );
      const stillApplyingJournal = await client.query(
        `SELECT id FROM krusch_apply_journal WHERE task_id = $1 AND state = 'APPLYING' LIMIT 1`,
        [taskId]
      );
      if (stillApplyingDiffs.rows.length > 0 || stillApplyingJournal.rows.length > 0) {
        const err = new Error(
          `CANNOT_ABORT_IN_FLIGHT_APPLY: task '${taskId}' still has active APPLYING diffs or journal rows. Recovery must complete before aborting.`
        );
        err.code = 'CANNOT_ABORT_IN_FLIGHT_APPLY';
        throw err;
      }

      // Release leases on pending diffs
      await client.query(
        `UPDATE krusch_staged_diffs SET status = 'REJECTED' WHERE task_id = $1 AND status = 'PENDING'`,
        [taskId]
      );

      // Transition task to ABORTED
      await client.query(
        `UPDATE krusch_tasks SET phase = 'ABORTED', metadata = metadata || $1::jsonb, updated_at = NOW() WHERE id = $2`,
        [sanitizePgJsonb({ abortReason: reason, abortedBy: 'operator', abortedAt: new Date().toISOString() }), taskId]
      );

      await client.query(
        `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [taskId, null, 'operator_abort', sanitizePgJsonb({ previousPhase: task.phase, reason })]
      );
    });

    return { taskId, status: 'ABORTED', reason };
  }

  /**
   * Operator Action: Retry a non-terminal task from a designated phase (PLAN, IMPLEMENT, or VERIFY).
   */
  static async retryTask(taskId, fromPhase = 'VERIFY', reason = 'Retried by operator') {
    const validPhases = ['PLAN', 'IMPLEMENT', 'VERIFY'];
    if (!validPhases.includes(fromPhase)) {
      throw new Error(`Invalid retry phase '${fromPhase}'. Allowed phases: ${validPhases.join(', ')}`);
    }

    await withTransaction(async (client) => {
      const lockedRes = await client.query('SELECT * FROM krusch_tasks WHERE id = $1 FOR UPDATE', [taskId]);
      if (lockedRes.rows.length === 0) {
        throw new Error(`Task '${taskId}' not found.`);
      }
      const task = lockedRes.rows[0];

      if (task.phase === 'COMMITTED') {
        const err = new Error(`TERMINAL_STATE_IMMUTABLE: Cannot retry task '${taskId}': task is already COMMITTED to physical disk.`);
        err.code = 'TERMINAL_STATE_IMMUTABLE';
        throw err;
      }
      if (task.phase === 'ABORTED') {
        const err = new Error(
          `TERMINAL_STATE_IMMUTABLE: Cannot retry terminal ABORTED task '${taskId}'. Create a new linked task instead.`
        );
        err.code = 'TERMINAL_STATE_IMMUTABLE';
        throw err;
      }

      if (task.phase !== fromPhase) {
        const edgeRes = await client.query(
          `SELECT 1 FROM krusch_phase_edges WHERE from_phase = $1 AND to_phase = $2`,
          [task.phase, fromPhase]
        );
        if (edgeRes.rows.length === 0) {
          const err = new Error(
            `Invalid retry transition: cannot move task '${taskId}' from '${task.phase}' to '${fromPhase}' (no outgoing phase edge).`
          );
          err.code = 'INVALID_RETRY_TRANSITION';
          throw err;
        }
      }

      // Reset phase revisits and verifyFailureRevisits and transition under the row lock
      await client.query(
        `UPDATE krusch_tasks
         SET phase = $1,
             phase_revisits = 0,
             metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{verifyFailureRevisits}', '0'::jsonb, true) || $2::jsonb,
             updated_at = NOW()
         WHERE id = $3`,
        [fromPhase, sanitizePgJsonb({ retryReason: reason, retriedBy: 'operator', retriedAt: new Date().toISOString() }), taskId]
      );

      await client.query(
        `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [taskId, null, 'operator_retry', sanitizePgJsonb({ previousPhase: task.phase, newPhase: fromPhase, reason })]
      );
    });

    return { taskId, status: fromPhase, reason };
  }

  /**
   * Operator Action: Explicitly reject one or all PENDING staged diffs for a task.
   */
  static async rejectStagedDiff(taskId, diffId = null, reason = 'Rejected by operator') {
    await withTransaction(async (client) => {
      const lockedRes = await client.query('SELECT id, phase FROM krusch_tasks WHERE id = $1 FOR UPDATE', [taskId]);
      if (lockedRes.rows.length === 0) {
        throw new Error(`Task '${taskId}' not found.`);
      }

      if (diffId) {
        const updRes = await client.query(
          `UPDATE krusch_staged_diffs SET status = 'REJECTED' WHERE id = $1 AND task_id = $2 AND status = 'PENDING' RETURNING id`,
          [diffId, taskId]
        );
        if (updRes.rows.length === 0) {
          const existingRes = await client.query(
            `SELECT id, status FROM krusch_staged_diffs WHERE id = $1 AND task_id = $2`,
            [diffId, taskId]
          );
          if (existingRes.rows.length === 0) {
            throw new Error(`Staged diff '${diffId}' not found for task '${taskId}'.`);
          }
          const err = new Error(
            `Cannot reject diff ${diffId} for task '${taskId}': status is '${existingRes.rows[0].status}' (only PENDING diffs can be rejected).`
          );
          err.code = 'INVALID_DIFF_STATUS_FOR_REJECT';
          throw err;
        }
      } else {
        await client.query(
          `UPDATE krusch_staged_diffs SET status = 'REJECTED' WHERE task_id = $1 AND status = 'PENDING'`,
          [taskId]
        );
      }

      await client.query(
        `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [taskId, null, 'operator_reject_diff', sanitizePgJsonb({ diffId, reason })]
      );
    });

    return { taskId, diffId, status: 'REJECTED', reason };
  }
}

