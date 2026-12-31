import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { KruschStateManager, canonicalizePaths } from '../brain/state-manager.js';
import { withTransaction } from '../brain/pool.js';
import { KruschContextClient } from '../brain/context-client.js';
import { KruschCascadeRouter } from '../router/cascade.js';
import { ModelRegistry } from '../models/registry.js';
import { KruschTools } from '../tools/index.js';
import { KruschTrajectoryGuard } from './trajectory-guard.js';
import { KruschFailureClassifier, RSI_ACTION_TYPES } from './modular-rsi.js';
import { KruschApprovalPolicy } from '../approvals/policy.js';
import { evaluateTruncationGuard, evaluateVerifyOnStop } from '../approvals/policy-floor.js';
import { KruschFSM, HARNESS_PHASES } from './fsm.js';
import { CONTEXT_MODES, ModelDrivenContextManager, sliceWellFormedUtf16 } from './context-manager.js';
import {
  VERIFICATION_FEEDBACK_MODES,
  formatFirstMismatchFeedback,
  formatOutputOnlyFeedback
} from '../verify/assertion-feedback.js';
import { KruschVerificationContract } from '../verify/contract.js';

function getPhaseObjective(phase, verificationCommand) {
  switch (phase) {
    case HARNESS_PHASES.PLAN:
      return `[ACTIVE HARNESS PHASE: PLAN]
Phase Objective: Read-only repository discovery and mapping.
- Inspect relevant files with 'read_file', explore directories with 'list_dir', and locate symbols with 'search_symbols'.
- Propose a concrete implementation plan, then call 'finish_plan' when ready to proceed.
- Invariant Rule: Tools 'edit_file' and 'stage_diff' are strictly withheld in PLAN. Do not attempt disk mutations.`;
    case HARNESS_PHASES.IMPLEMENT:
      return `[ACTIVE HARNESS PHASE: IMPLEMENT]
Phase Objective: Code modification and staging.
- Stage targeted file edits into PostgreSQL ACID substrate using 'edit_file' (preferred for existing files) or 'stage_diff' (for new/small files).
- Call 'request_verification' when all necessary files are staged to proceed to testing.
- Invariant Rule: All staged diffs are stored in PostgreSQL; disk writes remain strictly blocked until verification passes.`;
    case HARNESS_PHASES.VERIFY:
      return `[ACTIVE HARNESS PHASE: VERIFY]
Phase Objective: Ground-truth verification.
- Execute the verification command using 'run_command'${verificationCommand ? ` (Target: "${verificationCommand}")` : ''}.
- Invariant Rule: No new diffs can be staged in VERIFY. Validated pass (exit code 0) is required to unlock APPROVAL_GATE.`;
    case HARNESS_PHASES.APPROVAL_GATE:
      return `[ACTIVE HARNESS PHASE: APPROVAL_GATE]
Phase Objective: Human-in-the-loop inspection and disk commit.
- Verification tests have passed. Apply staged diffs to the working tree using 'apply_staged_diff'.
- Invariant Rule: No new modifications may be staged.`;
    default:
      return `[ACTIVE HARNESS PHASE: ${phase}]`;
  }
}

/**
 * Compact older tool outputs and bulky stage_diff payloads in conversation history
 * so multi-turn debugging stays within 16K local model context windows.
 */
export function compactTurnMessages(messages, keepRecentMessages = 6, maxOldChars = 1200) {
  const cutoff = Math.max(1, messages.length - keepRecentMessages);
  return messages.map((msg, idx) => {
    if (idx === 0 || idx >= cutoff) {
      return msg;
    }
    if (msg.role === 'tool' && typeof msg.content === 'string' && msg.content.length > maxOldChars) {
      const head = sliceWellFormedUtf16(msg.content, maxOldChars);
      const compactedContent = `${head}\n...[compacted ${msg.content.length - head.length} chars from earlier turn]`;
      if (compactedContent.length < msg.content.length) {
        return {
          ...msg,
          content: compactedContent
        };
      }
      return msg;
    }
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      const compactedCalls = msg.tool_calls.map(tc => {
        if (tc.function?.name === 'stage_diff' && typeof tc.function?.arguments === 'string' && tc.function.arguments.length > maxOldChars) {
          try {
            const parsed = JSON.parse(tc.function.arguments);
            if (typeof parsed.content === 'string' && parsed.content.length > 600) {
              const head = sliceWellFormedUtf16(parsed.content, 400);
              parsed.content = `${head}\n...[compacted ${parsed.content.length - head.length} chars of staged file content]`;
              return {
                ...tc,
                function: { ...tc.function, arguments: JSON.stringify(parsed) }
              };
            }
          } catch (_err) {
            // Preserve original arguments if JSON parsing fails
          }
        }
        return tc;
      });
      return { ...msg, tool_calls: compactedCalls };
    }
    return msg;
  });
}

export const RESUMABLE_CHECKPOINT_PHASES = Object.freeze([
  HARNESS_PHASES.PLAN,
  HARNESS_PHASES.IMPLEMENT,
  HARNESS_PHASES.VERIFY
]);

const PROTECTED_EVAL_SEGMENT_RE = /(?:^|[\\/])\.hidden_tests(?:[\\/]|$)/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const EXECUTED_SANDBOX_TYPES = new Set(['bwrap', 'process_jail', 'node_permission', 'process']);

function isParentEscape(relPath) {
  return relPath === '..' || relPath.startsWith(`..${path.sep}`) || relPath.split(/[\\/]/).includes('..');
}

function toFiniteNonNegativeNumber(val, fallback = 0) {
  if (
    (typeof val !== 'number' && typeof val !== 'string') ||
    (typeof val === 'string' && val.trim() === '')
  ) {
    return fallback;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return num;
}

function sha256Utf8(content) {
  return crypto.createHash('sha256').update(String(content), 'utf8').digest('hex');
}

function resolveCanonicalProjectPath(projectPath) {
  const resolved = path.resolve(projectPath || process.cwd());
  try {
    return fs.realpathSync(resolved);
  } catch (_err) {
    return resolved;
  }
}

function areAllDiffsApplied(allDiffs = []) {
  if (!Array.isArray(allDiffs) || allDiffs.length === 0) return false;
  let appliedCount = 0;
  for (const d of allDiffs) {
    const status = String(d?.status || '').toUpperCase();
    if (status === 'PENDING' || status === 'APPLYING' || status === 'REJECTED') {
      return false;
    }
    if (status === 'APPLIED') {
      appliedCount++;
    }
  }
  return appliedCount > 0;
}

function reconstructMessagesFromTurns(priorTurns = [], goal, fallbackPhase = null) {
  if (!Array.isArray(priorTurns) || priorTurns.length === 0) {
    return [{ role: 'user', content: `Execute the following engineering goal: ${goal}` }];
  }
  const lastTurn = priorTurns[priorTurns.length - 1];
  const rawInput = Array.isArray(lastTurn?.input_messages) ? lastTurn.input_messages : [];
  const recovered = rawInput.filter((m) => m && typeof m === 'object' && m.role !== 'system');
  const lastOutput = typeof lastTurn?.output_text === 'string' ? lastTurn.output_text.trim() : '';
  if (lastOutput) {
    const tail = recovered[recovered.length - 1];
    if (!tail || tail.role !== 'assistant' || tail.content !== lastOutput) {
      recovered.push({ role: 'assistant', content: lastOutput });
    }
  }
  return sanitizeSpliceMessages(recovered, goal, '', fallbackPhase);
}

/**
 * Anti-Goodhart verified-progress vs. wasted-attempts balanced scorer (NetHack+ pattern, arXiv:2612.06161).
 * Strictly anchors progress on executable oracle/test verification (never file-touch or line-churn counts),
 * so unverified mutations always score 0.0 on balMin and balGeometric.
 */
export function computeVerifiedProgressBal(input = {}) {
  const safeInput = input && typeof input === 'object' ? input : {};
  const criteriaTotal = Math.trunc(toFiniteNonNegativeNumber(safeInput.criteriaTotal, 0));
  const criteriaPassed = Math.min(
    criteriaTotal,
    Math.trunc(toFiniteNonNegativeNumber(safeInput.criteriaPassed, 0))
  );
  const strictPassed = safeInput.strictPassed === true;
  const smokePassed = safeInput.smokePassed === true;

  let verifiedDepth = 0;
  if (criteriaTotal > 0) {
    verifiedDepth = Math.min(1, criteriaPassed / criteriaTotal);
  } else if (strictPassed) {
    verifiedDepth = 1;
  } else if (smokePassed) {
    verifiedDepth = 0.5;
  }

  const attemptsUsed = Math.max(1, Math.trunc(toFiniteNonNegativeNumber(safeInput.attemptsUsed, 1)));
  const wastedToolSteps = toFiniteNonNegativeNumber(safeInput.wastedToolSteps, 0);
  const minActionBound = toFiniteNonNegativeNumber(safeInput.minActionBound, 0);
  const wastedStepPenalty =
    minActionBound > 0 ? wastedToolSteps / minActionBound : wastedToolSteps * 0.25;
  const rawEfficiency = 1 / (1 + (attemptsUsed - 1) * 0.5 + wastedStepPenalty);
  const attemptEfficiency = verifiedDepth > 0 ? Number(rawEfficiency.toFixed(6)) : 0;
  const roundedDepth = Number(verifiedDepth.toFixed(6));
  const balMin = Number(Math.min(roundedDepth, attemptEfficiency).toFixed(6));
  const balGeometric = Number(Math.sqrt(roundedDepth * attemptEfficiency).toFixed(6));

  return {
    verifiedDepth: roundedDepth,
    attemptEfficiency,
    balMin,
    balGeometric,
    attemptsUsed,
    wastedToolSteps
  };
}

/**
 * Prime-Agent-Explore (PAE) deterministic checkpoint selector (arXiv:2612.06161).
 * Ranks saved phase-boundary checkpoints by verified progress first, then prefers clean
 * PLAN -> IMPLEMENT discovery checkpoints when subsequent VERIFY attempts failed, tie-breaking
 * by lowest failed tool steps and earliest turn number.
 */
export function selectBestPhaseCheckpoint(checkpoints = []) {
  if (!Array.isArray(checkpoints) || checkpoints.length === 0) {
    return null;
  }

  const valid = [];
  for (let idx = 0; idx < checkpoints.length; idx++) {
    const cp = checkpoints[idx];
    if (!cp || typeof cp !== 'object' || Array.isArray(cp)) continue;
    if (!RESUMABLE_CHECKPOINT_PHASES.includes(cp.toPhase)) continue;

    let supersededByFailedVerify = false;
    if (cp.toPhase === HARNESS_PHASES.VERIFY) {
      for (let j = idx + 1; j < checkpoints.length; j++) {
        const later = checkpoints[j];
        if (!later || typeof later !== 'object') continue;
        if (cp.sourceTaskId && later.sourceTaskId && later.sourceTaskId !== cp.sourceTaskId) continue;
        if (
          later.fromPhase === HARNESS_PHASES.VERIFY &&
          later.toPhase === HARNESS_PHASES.IMPLEMENT &&
          later.verifySnapshot?.latestPassed === false
        ) {
          supersededByFailedVerify = true;
          break;
        }
        if (later.toPhase === HARNESS_PHASES.VERIFY || later.verifySnapshot?.latestPassed === true) {
          break;
        }
      }
    }

    const explicitProgress = supersededByFailedVerify
      ? 0
      : typeof cp.verifiedProgress === 'number' && Number.isFinite(cp.verifiedProgress)
        ? Math.max(0, Math.min(1, cp.verifiedProgress))
        : cp.verifySnapshot?.latestPassed === true
          ? 1
          : 0;
    const isCleanDiscoveryBoundary =
      cp.fromPhase === HARNESS_PHASES.PLAN &&
      cp.toPhase === HARNESS_PHASES.IMPLEMENT &&
      toFiniteNonNegativeNumber(cp.verifySnapshot?.verifyFailures, 0) === 0;
    const phaseRank = isCleanDiscoveryBoundary
      ? 3
      : !supersededByFailedVerify && cp.toPhase === HARNESS_PHASES.VERIFY && cp.verifySnapshot?.latestPassed === true
        ? 4
        : cp.toPhase === HARNESS_PHASES.IMPLEMENT
          ? 2
          : !supersededByFailedVerify && cp.toPhase === HARNESS_PHASES.VERIFY
            ? 1
            : 0;

    valid.push({
      cp,
      explicitProgress,
      phaseRank,
      failedToolSteps: toFiniteNonNegativeNumber(cp.failedToolSteps, 0),
      turnNumber: toFiniteNonNegativeNumber(cp.turnNumber, Number.MAX_SAFE_INTEGER),
      idx
    });
  }

  if (valid.length === 0) {
    return null;
  }

  valid.sort((a, b) => {
    if (b.explicitProgress !== a.explicitProgress) return b.explicitProgress - a.explicitProgress;
    if (b.phaseRank !== a.phaseRank) return b.phaseRank - a.phaseRank;
    if (a.failedToolSteps !== b.failedToolSteps) return a.failedToolSteps - b.failedToolSteps;
    if (a.turnNumber !== b.turnNumber) return a.turnNumber - b.turnNumber;
    return a.idx - b.idx;
  });

  return valid[0].cp;
}

function validateCheckpointStagedDiffs(projectPath, rawSnapshots, verifyOriginals = true) {
  if (rawSnapshots === undefined || rawSnapshots === null) {
    return [];
  }
  if (!Array.isArray(rawSnapshots)) {
    throw new Error('INVALID_CHECKPOINT_SNAPSHOT: stagedDiffsSnapshot must be an array.');
  }
  const canonicalRoot = fs.realpathSync(projectPath);
  const validated = [];
  for (const snap of rawSnapshots) {
    if (!snap || typeof snap !== 'object') {
      throw new Error('INVALID_CHECKPOINT_SNAPSHOT: staged diff entry must be an object.');
    }
    const rawFilePath = typeof snap.filePath === 'string' ? snap.filePath.trim() : '';
    if (!rawFilePath || typeof snap.stagedContent !== 'string') {
      throw new Error('INVALID_CHECKPOINT_SNAPSHOT: filePath and stagedContent are required strings.');
    }
    if (PROTECTED_EVAL_SEGMENT_RE.test(rawFilePath)) {
      throw new Error(`INVALID_CHECKPOINT_SNAPSHOT: Protected evaluation path '${rawFilePath}' cannot be staged.`);
    }
    let canonical;
    try {
      canonical = canonicalizePaths(canonicalRoot, rawFilePath);
    } catch (canonErr) {
      if (canonErr && /traverses outside project root|symbolic links/i.test(String(canonErr.message || ''))) {
        throw new Error(
          `INVALID_CHECKPOINT_SNAPSHOT: Resolved path '${rawFilePath}' traverses a symbolic link or protected directory (${canonErr.message}).`
        );
      }
      throw canonErr;
    }
    const fullDiskPath = path.resolve(canonical.projectPath, canonical.filePath);
    const relFromRoot = path.relative(canonical.projectPath, fullDiskPath);
    if (
      !relFromRoot ||
      relFromRoot === '.' ||
      isParentEscape(relFromRoot) ||
      path.isAbsolute(relFromRoot) ||
      PROTECTED_EVAL_SEGMENT_RE.test(relFromRoot)
    ) {
      throw new Error(
        `INVALID_CHECKPOINT_SNAPSHOT: Path '${rawFilePath}' escapes workspace root or targets a protected directory.`
      );
    }

    // Resolve deepest present path entry via lstatSync so dangling symlinks and intermediate dir symlinks are blocked
    let probe = fullDiskPath;
    let probeLstat = null;
    while (true) {
      try {
        probeLstat = fs.lstatSync(probe);
        break;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }
    if (probeLstat && probeLstat.isSymbolicLink()) {
      throw new Error(
        `INVALID_CHECKPOINT_SNAPSHOT: Resolved path '${rawFilePath}' traverses a symbolic link or protected directory.`
      );
    }
    if (probe === fullDiskPath && probeLstat && !probeLstat.isFile()) {
      throw new Error(
        `INVALID_CHECKPOINT_SNAPSHOT: Target '${rawFilePath}' exists on disk and is not a regular file.`
      );
    }
    const realExisting = fs.realpathSync(probe);
    const realTarget = path.join(realExisting, path.relative(probe, fullDiskPath));
    const realRelFromRoot = path.relative(canonical.projectPath, realTarget);
    if (
      realTarget !== fullDiskPath ||
      isParentEscape(realRelFromRoot) ||
      path.isAbsolute(realRelFromRoot) ||
      PROTECTED_EVAL_SEGMENT_RE.test(realRelFromRoot)
    ) {
      throw new Error(
        `INVALID_CHECKPOINT_SNAPSHOT: Resolved path '${rawFilePath}' traverses a symbolic link or protected directory.`
      );
    }

    let normalizedOrigSha = null;
    if (snap.originalSha256 !== null && snap.originalSha256 !== undefined && snap.originalSha256 !== '') {
      if (typeof snap.originalSha256 !== 'string' || !SHA256_HEX_RE.test(snap.originalSha256.trim())) {
        throw new Error(`INVALID_CHECKPOINT_SNAPSHOT: originalSha256 for '${canonical.filePath}' must be a 64-char hex string.`);
      }
      normalizedOrigSha = snap.originalSha256.trim().toLowerCase();
    }
    if (typeof snap.originalContent === 'string' && normalizedOrigSha !== null) {
      if (sha256Utf8(snap.originalContent) !== normalizedOrigSha) {
        throw new Error(
          `INVALID_CHECKPOINT_SNAPSHOT: originalContent SHA-256 mismatch against originalSha256 for '${canonical.filePath}'.`
        );
      }
    }

    if (snap.sha256Hash !== null && snap.sha256Hash !== undefined && snap.sha256Hash !== '') {
      if (typeof snap.sha256Hash !== 'string' || !SHA256_HEX_RE.test(snap.sha256Hash.trim())) {
        throw new Error(`INVALID_CHECKPOINT_SNAPSHOT: sha256Hash for '${canonical.filePath}' must be a 64-char hex string.`);
      }
      const expectedStagedSha = snap.sha256Hash.trim().toLowerCase();
      const actualStagedSha = sha256Utf8(snap.stagedContent);
      if (actualStagedSha !== expectedStagedSha) {
        throw new Error(
          `INVALID_CHECKPOINT_SNAPSHOT: stagedContent SHA-256 mismatch against sha256Hash for '${canonical.filePath}' (expected ${expectedStagedSha.slice(0, 12)}, got ${actualStagedSha.slice(0, 12)}).`
        );
      }
    }

    let resolvedOriginalContent =
      typeof snap.originalContent === 'string' ? snap.originalContent : null;

    if (verifyOriginals) {
      let lstat = null;
      try {
        lstat = fs.lstatSync(fullDiskPath);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      if (lstat && lstat.isSymbolicLink()) {
        throw new Error(`CHECKPOINT_WORKSPACE_DRIFT: Target '${canonical.filePath}' is a symbolic link.`);
      }
      const expectedSha =
        normalizedOrigSha ||
        (resolvedOriginalContent !== null ? sha256Utf8(resolvedOriginalContent) : null);
      if (expectedSha !== null) {
        if (!lstat || !lstat.isFile()) {
          throw new Error(
            `CHECKPOINT_WORKSPACE_DRIFT: Expected existing file '${canonical.filePath}' matching originalSha256, but file is missing.`
          );
        }
        const diskContent = fs.readFileSync(fullDiskPath, 'utf8');
        const diskSha = sha256Utf8(diskContent);
        if (diskSha !== expectedSha) {
          throw new Error(
            `CHECKPOINT_WORKSPACE_DRIFT: Disk SHA-256 mismatch on '${canonical.filePath}' (expected ${expectedSha.slice(0, 12)}, got ${diskSha.slice(0, 12)}).`
          );
        }
        if (resolvedOriginalContent === null) {
          resolvedOriginalContent = diskContent;
        }
      } else if (lstat) {
        throw new Error(
          `CHECKPOINT_WORKSPACE_DRIFT: Expected newly created file '${canonical.filePath}' to be absent on disk before restore.`
        );
      }
    } else if (
      normalizedOrigSha === null &&
      resolvedOriginalContent === '' &&
      !Object.hasOwn(snap, 'originalSha256')
    ) {
      let lstat = null;
      try {
        lstat = fs.lstatSync(fullDiskPath);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      if (!lstat) {
        resolvedOriginalContent = null;
      }
    }

    validated.push({
      filePath: canonical.filePath,
      originalContent: resolvedOriginalContent,
      stagedContent: snap.stagedContent,
      diffPatch: typeof snap.diffPatch === 'string' ? snap.diffPatch : null
    });
  }
  return validated;
}

function sanitizeSpliceMessages(seedMessages, goal, optionPrompt = '', fallbackPhase = null) {
  const valid = [];
  if (Array.isArray(seedMessages)) {
    for (const raw of seedMessages) {
      if (!raw || typeof raw !== 'object') continue;
      if (raw.role !== 'user' && raw.role !== 'assistant' && raw.role !== 'tool') continue;
      valid.push(JSON.parse(JSON.stringify(raw)));
    }
  }
  // Forward pass: drop any orphan interior/leading tool turns or assistant tool_calls lacking 1:1 tool responses
  const cleaned = [];
  for (let i = 0; i < valid.length; i++) {
    const msg = valid[i];
    if (msg.role === 'tool') continue;
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const expectedIds = msg.tool_calls.map((tc) => String(tc?.id || ''));
      const toolGroup = [];
      let j = i + 1;
      while (j < valid.length && valid[j].role === 'tool') {
        toolGroup.push(valid[j]);
        j++;
      }
      const respondedIds = new Set(toolGroup.map((m) => (m.tool_call_id ? String(m.tool_call_id) : '')));
      const allMatched =
        expectedIds.every(Boolean) &&
        new Set(expectedIds).size === expectedIds.length &&
        toolGroup.length === expectedIds.length &&
        toolGroup.every((m) => m.tool_call_id && expectedIds.includes(String(m.tool_call_id))) &&
        expectedIds.every((id) => respondedIds.has(id));
      if (allMatched) {
        cleaned.push(msg, ...toolGroup);
      }
      i = j - 1;
      continue;
    }
    cleaned.push(msg);
  }
  const coalesced = [];
  for (const m of cleaned) {
    const prev = coalesced[coalesced.length - 1];
    const mHasTools = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
    const prevHasTools = prev && Array.isArray(prev.tool_calls) && prev.tool_calls.length > 0;
    if (
      prev &&
      prev.role === m.role &&
      (m.role === 'user' || m.role === 'assistant') &&
      !mHasTools &&
      !prevHasTools
    ) {
      prev.content = `${prev.content || ''}\n\n${m.content || ''}`.trim();
    } else {
      coalesced.push(m);
    }
  }
  valid.splice(0, valid.length, ...coalesced);
  if (valid.length === 0 || valid[0].role !== 'user') {
    valid.unshift({ role: 'user', content: `Execute the following engineering goal: ${goal}` });
  }
  const trimmedOption = typeof optionPrompt === 'string' ? optionPrompt.trim() : '';
  if (trimmedOption) {
    const last = valid[valid.length - 1];
    if (last.role === 'user') {
      last.content = `${last.content || ''}\n\n${trimmedOption}`.trim();
    } else {
      valid.push({ role: 'user', content: trimmedOption });
    }
  } else if (valid[valid.length - 1].role === 'assistant') {
    valid.push({
      role: 'user',
      content: fallbackPhase
        ? `Continue execution in phase ${fallbackPhase}.`
        : `Continue execution toward goal: ${goal}`
    });
  }
  return valid;
}

export class KruschStateMachine {
  static RESUMABLE_CHECKPOINT_PHASES = RESUMABLE_CHECKPOINT_PHASES;
  static computeVerifiedProgressBal = computeVerifiedProgressBal;
  static selectBestPhaseCheckpoint = selectBestPhaseCheckpoint;

  constructor(options = {}) {
    this.options = options;
    this.router = new KruschCascadeRouter(options);
    this.registry = new ModelRegistry(options);
    this.guard = new KruschTrajectoryGuard(options);
    this.policy = new KruschApprovalPolicy(options);
    this.costGuard = options.costGuard || null;
  }

  /**
   * Run a goal through the complete invariant coding harness lifecycle.
   */
  async runTask({
    taskId = null,
    goal,
    projectPath = process.cwd(),
    maxTurns = 10,
    modelOverride = null,
    verificationCommand = null,
    autoApprove = undefined,
    contextMode = undefined,
    contextTokenBudget = undefined,
    verificationFeedbackMode = undefined,
    captureTrajectory = false,
    spliceContinuation = null,
    capturePhaseCheckpoints = false,
    checkpointResume = null,
    costGuard = undefined
  }) {
    if (spliceContinuation && checkpointResume) {
      throw new Error('INVALID_CONTINUATION_CONFIG: Cannot combine spliceContinuation and checkpointResume in the same runTask call.');
    }

    // 0. Startup Crash Recovery & Lease Maintenance MUST run before workspace drift validation
    const recovered = await KruschStateManager.recoverInFlightApplies(projectPath);
    if (recovered.length > 0) {
      console.log(`[krusch] Recovered ${recovered.length} in-flight diff apply operation(s) from prior session.`);
    }
    const pruned = await KruschStateManager.pruneExpiredLeases();
    if (pruned.length > 0) {
      console.log(`[krusch] Pruned ${pruned.length} expired file concurrency lease(s).`);
    }

    let resumeCheckpoint = null;
    let validatedCheckpointDiffs = [];
    if (checkpointResume !== null && checkpointResume !== undefined) {
      if (typeof checkpointResume !== 'object' || Array.isArray(checkpointResume)) {
        throw new Error('INVALID_CHECKPOINT_RESUME: checkpointResume must be an object.');
      }
      const rawCp = checkpointResume.checkpoint;
      if (!rawCp || typeof rawCp !== 'object' || Array.isArray(rawCp)) {
        throw new Error('INVALID_CHECKPOINT_RESUME: checkpointResume.checkpoint must be a non-null object.');
      }
      if (!RESUMABLE_CHECKPOINT_PHASES.includes(rawCp.toPhase)) {
        throw new Error(
          `INVALID_CHECKPOINT_PHASE: Checkpoint target phase '${String(rawCp.toPhase)}' is not resumable. Allowed: [${RESUMABLE_CHECKPOINT_PHASES.join(', ')}].`
        );
      }
      const verifyOriginals = checkpointResume.verifyWorkspaceMatchesOriginals !== false;
      validatedCheckpointDiffs = validateCheckpointStagedDiffs(
        projectPath,
        rawCp.stagedDiffsSnapshot,
        verifyOriginals
      );
      if (rawCp.toPhase === HARNESS_PHASES.VERIFY && validatedCheckpointDiffs.length === 0) {
        throw new Error('INVALID_CHECKPOINT_SNAPSHOT: VERIFY checkpoint requires at least one staged diff.');
      }
      resumeCheckpoint = rawCp;
    }

    const pinnedModel = modelOverride || this.options.pinnedModel || null;
    const shouldAutoApprove = autoApprove !== undefined ? Boolean(autoApprove) : Boolean(this.policy.autoApprove);

    // 1. Initialize Task in PostgreSQL Cognitive Substrate BEFORE mutating parent task leases
    const requestedCanonicalPath = resolveCanonicalProjectPath(projectPath);
    let task;
    let isResumedTask = false;
    if (taskId) {
      task = await KruschStateManager.getTask(taskId);
      if (!task) {
        task = await KruschStateManager.createTask({
          id: taskId,
          goal,
          projectPath: requestedCanonicalPath,
          phase: HARNESS_PHASES.INIT,
          verificationCommand,
          metadata: {
            initiatedBy: 'krusch-harness',
            pinnedModel,
            createdAt: new Date().toISOString()
          }
        });
      } else {
        isResumedTask = true;
        if (task.project_path) {
          const taskCanonicalPath = resolveCanonicalProjectPath(task.project_path);
          if (taskCanonicalPath !== requestedCanonicalPath) {
            throw new Error(
              `TASK_PROJECT_MISMATCH: Task '${task.id}' belongs to workspace '${task.project_path}' (${taskCanonicalPath}), cannot resume against '${projectPath}' (${requestedCanonicalPath}).`
            );
          }
        }
        if (task.phase === HARNESS_PHASES.COMMITTED || task.phase === HARNESS_PHASES.ABORTED) {
          throw new Error(`INVALID_TASK_STATE: Task '${task.id}' is already in terminal phase '${task.phase}'.`);
        }
        if ((checkpointResume || spliceContinuation) && task.phase && task.phase !== HARNESS_PHASES.INIT) {
          throw new Error(
            `INVALID_TASK_STATE: Continuation resume requires INIT task phase, got '${task.phase}'.`
          );
        }
      }
    } else {
      task = await KruschStateManager.createTask({
        goal,
        projectPath: requestedCanonicalPath,
        phase: HARNESS_PHASES.INIT,
        verificationCommand,
        metadata: {
          initiatedBy: 'krusch-harness',
          pinnedModel,
          createdAt: new Date().toISOString()
        }
      });
    }
    const effectiveProjectPath = requestedCanonicalPath;

    const supersededParentEntries = [];
    if (spliceContinuation && typeof spliceContinuation.parentTaskId === 'string' && spliceContinuation.parentTaskId.trim()) {
      const parentId = spliceContinuation.parentTaskId.trim();
      if (parentId !== task.id) {
        supersededParentEntries.push({
          parentId,
          reason: 'Superseded by SPLICE bounded-option continuation'
        });
      }
    }
    if (resumeCheckpoint) {
      const parentIds = new Set();
      if (typeof resumeCheckpoint.sourceTaskId === 'string' && resumeCheckpoint.sourceTaskId.trim()) {
        parentIds.add(resumeCheckpoint.sourceTaskId.trim());
      }
      if (typeof checkpointResume.parentTaskId === 'string' && checkpointResume.parentTaskId.trim()) {
        parentIds.add(checkpointResume.parentTaskId.trim());
      }
      for (const pid of parentIds) {
        if (pid === task.id) continue;
        if (!supersededParentEntries.some((entry) => entry.parentId === pid)) {
          supersededParentEntries.push({
            parentId: pid,
            reason: 'Superseded by NetHack+ phase-boundary checkpoint resume'
          });
        }
      }
    }

    const initialContract = KruschVerificationContract.loadContract(projectPath);
    const effectiveVerifyCmd =
      (typeof initialContract?.command === 'string' && initialContract.command.trim()) ||
      (typeof verificationCommand === 'string' && verificationCommand.trim()) ||
      (typeof task.verification_command === 'string' && task.verification_command.trim()) ||
      null;

    const fsm = new KruschFSM(task.id, task.phase || HARNESS_PHASES.INIT);
    console.log(`[krusch] Initialized task ${task.id} in PostgreSQL (Phase: ${fsm.currentPhase})`);

    let taskAbortedAndReleased = false;
    const abortTaskAndReleaseLeases = async (reason) => {
      if (taskAbortedAndReleased) return;
      const safeReason = String(reason || 'Task aborted');
      if (fsm.currentPhase !== HARNESS_PHASES.ABORTED) {
        let alreadyAborted = false;
        try {
          await KruschStateManager.rejectStagedDiff(task.id, null, safeReason);
        } catch (rejectErr) {
          const msg = String(rejectErr?.message || '');
          if (/INVALID_TASK_STATE|already.*ABORTED|terminal phase.*ABORTED/i.test(msg)) {
            alreadyAborted = true;
            fsm.currentPhase = HARNESS_PHASES.ABORTED;
          } else {
            throw rejectErr;
          }
        }
        if (!alreadyAborted) {
          try {
            await fsm.transitionTo(HARNESS_PHASES.ABORTED, { reason: safeReason });
          } catch (transErr) {
            const tMsg = String(transErr?.message || '');
            if (/INVALID_TASK_STATE|cannot transition from ABORTED to ABORTED|already.*ABORTED|terminal phase.*ABORTED/i.test(tMsg)) {
              fsm.currentPhase = HARNESS_PHASES.ABORTED;
            } else {
              throw transErr;
            }
          }
        }
      }
      taskAbortedAndReleased = true;
    };

    const resolvedContextMode =
      contextMode
      || this.options.contextMode
      || (process.env.KRUSCH_CONTEXT_MODE === CONTEXT_MODES.MODEL_DRIVEN
        ? CONTEXT_MODES.MODEL_DRIVEN
        : CONTEXT_MODES.SLIDING_WINDOW);
    const isModelDrivenContext = resolvedContextMode === CONTEXT_MODES.MODEL_DRIVEN;
    const resolvedTokenBudget =
      [contextTokenBudget, this.options.contextTokenBudget, process.env.KRUSCH_CONTEXT_TOKEN_BUDGET]
        .map((v) => Math.trunc(toFiniteNonNegativeNumber(v, 0)))
        .find((n) => n > 0) || 16384;
    const contextManager = isModelDrivenContext
      ? new ModelDrivenContextManager({
          tokenBudget: resolvedTokenBudget,
          minKeepRecentBlocks: this.options.minKeepRecentBlocks,
          hardFallbackRatio: this.options.hardFallbackRatio
        })
      : null;

    const rawFeedbackMode =
      verificationFeedbackMode
      || this.options.verificationFeedbackMode
      || process.env.KRUSCH_VERIFY_FEEDBACK_MODE
      || VERIFICATION_FEEDBACK_MODES.RAW_OUTPUT;
    const resolvedFeedbackMode = Object.values(VERIFICATION_FEEDBACK_MODES).includes(rawFeedbackMode)
      ? rawFeedbackMode
      : VERIFICATION_FEEDBACK_MODES.RAW_OUTPUT;
    const verificationFeedbackMetrics = {
      mode: resolvedFeedbackMode,
      verifyRuns: 0,
      verifyFailures: 0,
      firstMismatchFormattedCount: 0,
      suppressedCascadeErrors: 0
    };

    const policy = new KruschApprovalPolicy({ autoApprove: shouldAutoApprove });
    const tools = new KruschTools(task.id, effectiveProjectPath, {
      policy,
      verificationCommand: effectiveVerifyCmd,
      enableModelContextControl: isModelDrivenContext
    });

    try {
      // 2. Assemble Grounded Context from AST & Memory
      const context = await KruschContextClient.assembleContext(projectPath, goal);
      const contextPromptBlock = KruschContextClient.formatContextPrompt(context);

      // Transition INIT -> PLAN (and optional SPLICE / NetHack+ checkpoint fast-forward)
      if (fsm.currentPhase === HARNESS_PHASES.INIT) {
        await fsm.transitionTo(HARNESS_PHASES.PLAN);
      }
      const needsAtomicTransfer =
        supersededParentEntries.length > 0 ||
        (resumeCheckpoint &&
          (resumeCheckpoint.toPhase === HARNESS_PHASES.IMPLEMENT ||
            resumeCheckpoint.toPhase === HARNESS_PHASES.VERIFY) &&
          validatedCheckpointDiffs.length > 0);
      if (needsAtomicTransfer) {
        const pendingConflictEvents = [];
        try {
          await withTransaction(async (client) => {
            for (const entry of supersededParentEntries) {
              await client.query(
                `UPDATE krusch_staged_diffs SET status = 'REJECTED' WHERE task_id = $1 AND status = 'PENDING'`,
                [entry.parentId]
              );
              const parentExists = await client.query(
                `SELECT id FROM krusch_tasks WHERE id = $1`,
                [entry.parentId]
              );
              if (parentExists.rows.length > 0) {
                await client.query(
                  `INSERT INTO krusch_events (task_id, turn_id, event_type, payload, created_at)
                   VALUES ($1, NULL, 'operator_reject_diff', $2, NOW())`,
                  [entry.parentId, JSON.stringify({ diffId: null, reason: entry.reason })]
                );
              }
            }
            if (
              resumeCheckpoint &&
              (resumeCheckpoint.toPhase === HARNESS_PHASES.IMPLEMENT ||
                resumeCheckpoint.toPhase === HARNESS_PHASES.VERIFY)
            ) {
              for (const snap of validatedCheckpointDiffs) {
                await KruschStateManager.stageDiff(task.id, {
                  filePath: snap.filePath,
                  originalContent: snap.originalContent,
                  stagedContent: snap.stagedContent,
                  diffPatch: snap.diffPatch,
                  projectPath,
                  client
                });
              }
            }
          });
        } catch (err) {
          if (err?.leaseConflictEvent) {
            pendingConflictEvents.push(err.leaseConflictEvent);
          }
          for (const ev of pendingConflictEvents) {
            await KruschStateManager.recordEvent(ev.taskId, null, 'lease_conflict', ev.payload);
          }
          throw err;
        }
      }
      if (spliceContinuation && spliceContinuation.startPhase === HARNESS_PHASES.IMPLEMENT && fsm.currentPhase === HARNESS_PHASES.PLAN) {
        await fsm.transitionTo(HARNESS_PHASES.IMPLEMENT);
      } else if (resumeCheckpoint) {
        if (resumeCheckpoint.toPhase === HARNESS_PHASES.IMPLEMENT || resumeCheckpoint.toPhase === HARNESS_PHASES.VERIFY) {
          if (fsm.currentPhase === HARNESS_PHASES.PLAN) {
            await fsm.transitionTo(HARNESS_PHASES.IMPLEMENT);
          }
          if (resumeCheckpoint.toPhase === HARNESS_PHASES.VERIFY && validatedCheckpointDiffs.length > 0 && fsm.currentPhase === HARNESS_PHASES.IMPLEMENT) {
            await fsm.transitionTo(HARNESS_PHASES.VERIFY);
          }
        }
      }

    // 3. Select Initial Model via Cascade Router
    let route = this.router.route(goal, {
      pinnedModel,
      priorFailureCount: 0
    });

    console.log(`[krusch] Routing: selected [${route.modelId}] via [${route.stage}] (Est: ${route.costEstimate}, Latency: ${route.latencyMs}ms)`);
    await KruschStateManager.updateTask(task.id, { currentModel: route.modelId });

    // Record routing event in PostgreSQL
    await KruschStateManager.recordEvent(task.id, null, 'routing_decision', {
      stage: route.stage,
      modelId: route.modelId,
      latencyMs: route.latencyMs,
      costEstimate: route.costEstimate,
      ruleId: route.ruleId,
      rationale: route.rationale
    });

    const activeCostGuard = costGuard !== undefined ? costGuard : this.costGuard;
    const persistedMeta = task.metadata && typeof task.metadata === 'object' ? task.metadata : {};
    const priorTurns = isResumedTask && !spliceContinuation && !resumeCheckpoint && Array.isArray(task.turns)
      ? task.turns
      : [];
    const priorMaxTurnNumber = priorTurns.reduce(
      (max, t) => Math.max(max, Math.trunc(toFiniteNonNegativeNumber(t?.turn_number, 0))),
      0
    );
    const hasPersistedLastMessages =
      Array.isArray(persistedMeta.lastCompletedMessages) &&
      persistedMeta.lastCompletedMessages.length > 0;
    const messages = spliceContinuation
      ? sanitizeSpliceMessages(spliceContinuation.seedMessages, goal, spliceContinuation.optionPrompt, fsm.currentPhase)
      : resumeCheckpoint
        ? sanitizeSpliceMessages(
            resumeCheckpoint.messagesSnapshot,
            goal,
            checkpointResume.explorationDirective || '',
            fsm.currentPhase
          )
        : isResumedTask && hasPersistedLastMessages
          ? sanitizeSpliceMessages(persistedMeta.lastCompletedMessages, goal, '', fsm.currentPhase)
          : priorTurns.length > 0
            ? reconstructMessagesFromTurns(priorTurns, goal, fsm.currentPhase)
            : [{ role: 'user', content: `Execute the following engineering goal: ${goal}` }];

    const turnHistory = [];
    const trajectoryTrace = [];
    const phaseCheckpoints = [];
    let failedToolStepsTotal = resumeCheckpoint
      ? toFiniteNonNegativeNumber(resumeCheckpoint.failedToolSteps, 0)
      : 0;
    let consecutiveTestFailures = 0;
    let latestTestPassed = false;
    let latestFailureClass = null;
    let remediationCount = 0;
    const MAX_REMEDIATIONS = 3;
    const hasSuccessfulReadEvent = Array.isArray(task.events) && task.events.some((ev) => {
      const t = ev?.event_type || ev?.type;
      if (t !== 'tool_read_file' && t !== 'tool_list_dir' && t !== 'tool_search_symbols') return false;
      const res = ev?.payload?.result;
      return Boolean(res && !res.error && res.ok !== false);
    });
    let hasReadInPlan = Boolean(
      spliceContinuation ||
      (resumeCheckpoint && (resumeCheckpoint.hasReadInPlan || fsm.currentPhase !== HARNESS_PHASES.PLAN)) ||
      (isResumedTask && (
        fsm.currentPhase !== HARNESS_PHASES.PLAN ||
        persistedMeta.hasReadInPlan === true ||
        hasSuccessfulReadEvent
      ))
    );
    let verifyFailureRevisits = isResumedTask && !spliceContinuation && !resumeCheckpoint
      ? Math.trunc(
          persistedMeta.verifyFailureRevisits !== undefined
            ? toFiniteNonNegativeNumber(persistedMeta.verifyFailureRevisits, 0)
            : toFiniteNonNegativeNumber(task.phase_revisits, 0)
        )
      : 0;
    let verifyStopRetries = 0;
    const maxPhaseRevisits =
      Number.isInteger(this.options.maxPhaseRevisits) && this.options.maxPhaseRevisits >= 0
        ? this.options.maxPhaseRevisits
        : 3;

    const persistTurnState = async () => {
      await KruschStateManager.updateTask(task.id, {
        metadata: {
          hasReadInPlan,
          lastCompletedMessages: compactTurnMessages(messages)
        }
      });
    };

    const buildRunTaskResult = async (status, reason = undefined) => {
      const allDiffs = await KruschStateManager.getStagedDiffs(task.id);
      return {
        status,
        ...(reason !== undefined ? { reason } : {}),
        taskId: task.id,
        turnsExecuted: turnHistory.length,
        stagedDiffsCount: allDiffs.length,
        finalModel: route.modelId,
        contextMetrics: contextManager
          ? contextManager.getMetrics()
          : {
              contextMode: CONTEXT_MODES.SLIDING_WINDOW,
              modelCompactions: 0,
              emergencyFallbacks: 0,
              tokensSavedEst: 0
            },
        verificationFeedbackMetrics,
        ...(captureTrajectory ? { trajectoryTrace } : {}),
        ...(capturePhaseCheckpoints ? { phaseCheckpoints } : {})
      };
    };

    if (fsm.currentPhase === HARNESS_PHASES.APPROVAL_GATE) {
      const initialPendingDiffs = await KruschStateManager.getPendingDiffs(task.id);
      const initialAllDiffs = await KruschStateManager.getStagedDiffs(task.id);
      if (
        initialPendingDiffs.length === 0 &&
        areAllDiffsApplied(initialAllDiffs) &&
        fsm.canTransitionTo(HARNESS_PHASES.COMMITTED)
      ) {
        await fsm.transitionTo(HARNESS_PHASES.COMMITTED);
        console.log(`[krusch:fsm] All staged diffs already APPLIED on APPROVAL_GATE entry. Transitioned APPROVAL_GATE -> COMMITTED.`);
        return buildRunTaskResult(HARNESS_PHASES.COMMITTED);
      }
    }

    const startTurnNum = priorMaxTurnNumber + 1;
    for (let stepIdx = 0; stepIdx < maxTurns; stepIdx++) {
      const turnNum = startTurnNum + stepIdx;
      const phaseBeforeTurn = fsm.currentPhase;
      console.log(`[krusch] ─── Turn ${turnNum}/${startTurnNum + maxTurns - 1} [Phase: ${fsm.currentPhase} | Model: ${route.modelId}] ───`);

      // Trajectory health check
      const trajectoryStatus = this.guard.evaluateTrajectory(turnHistory);
      if (!trajectoryStatus.healthy) {
        console.warn(`[krusch] Trajectory Guard triggered: ${trajectoryStatus.reason}`);
        if (
          trajectoryStatus.action === 'ESCALATE_TO_FRONTIER' &&
          route.stage !== 'FRONTIER_ESCALATION' &&
          !pinnedModel
        ) {
          route = this.router.route(goal, {
            pinnedModel,
            priorFailureCount: 2,
            requireFrontier: true,
            forceEscalate: true
          });
          console.log(`[krusch] Escalating turn to frontier model: ${route.modelId}`);
          await KruschStateManager.updateTask(task.id, { currentModel: route.modelId });
          await KruschStateManager.recordEvent(task.id, null, 'routing_decision', {
            stage: route.stage,
            modelId: route.modelId,
            latencyMs: route.latencyMs,
            costEstimate: route.costEstimate,
            ruleId: route.ruleId,
            rationale: route.rationale
          });
        } else {
          await abortTaskAndReleaseLeases(trajectoryStatus.reason);
          return buildRunTaskResult(HARNESS_PHASES.ABORTED, trajectoryStatus.reason);
        }
      }

      const traceEntry = captureTrajectory
        ? {
            turnNumber: turnNum,
            phase: fsm.currentPhase,
            messagesSnapshotBefore: JSON.parse(JSON.stringify(messages)),
            toolCalls: [],
            error: null
          }
        : null;
      if (traceEntry) {
        trajectoryTrace.push(traceEntry);
      }

      // 1. Determine active phase and phase-scoped tool definitions
      const activeToolDefs = tools.getDefinitions(fsm.currentPhase);
      const turnContract =
        fsm.currentPhase === HARNESS_PHASES.VERIFY
          ? KruschVerificationContract.loadContract(effectiveProjectPath)
          : null;
      const turnAuthoritativeVerifyCmd =
        (typeof turnContract?.command === 'string' && turnContract.command.trim()) ||
        effectiveVerifyCmd ||
        null;
      const phaseDirective = getPhaseObjective(fsm.currentPhase, turnAuthoritativeVerifyCmd);

      // Refresh system prompt on each turn with current phase objective and context block
      const baseSystemPrompt = `You are an engineering coding agent running within the Krusch harness.
Your goal: "${goal}"

${phaseDirective}

${contextPromptBlock}

Operating Workflow Rules:
1. Phase-Scoped Tool Discipline: Each turn operates within an explicit FSM phase with designated tools.
2. In PLAN phase: Inspect and read relevant files before modifying (use token-bounded 'read_file', 'list_dir', and 'search_symbols'). Call 'finish_plan' when ready to proceed.
3. In IMPLEMENT phase: Use 'edit_file' (preferred for existing files) or 'stage_diff' to propose modifications into PostgreSQL ACID storage. Call 'request_verification' when staging is complete.
4. In VERIFY phase: Use 'run_command' to run existing tests or verify syntax.
5. In APPROVAL_GATE phase: Apply staged diffs to disk via 'apply_staged_diff' once verified.`;

      const contextStaticBlock = contextManager
        ? `\n\n${contextManager.getStaticSystemInstruction()}`
        : '';
      const dynamicSystemPrompt = `${baseSystemPrompt}${contextStaticBlock}`;

      // System message is always at index 0 and updated with active phase directive; compact older turns
      let compactedHistory;
      if (contextManager) {
        const prep = contextManager.prepareTurnMessages(messages, compactTurnMessages, dynamicSystemPrompt.length);
        compactedHistory = prep.messages;
        if (prep.emergencyFallbackTriggered) {
          console.warn(`[krusch:context] Emergency sliding-window fallback triggered (${prep.estimatedTokensBefore} -> ${prep.estimatedTokensAfter} est. tokens).`);
        }
      } else {
        compactedHistory = compactTurnMessages(messages);
      }
      const turnMessages = [
        { role: 'system', content: dynamicSystemPrompt },
        ...compactedHistory
      ];

      // Optional pre-turn cost guard evaluation
      const isMockExecution = Boolean(this.options.useMock);
      const costEvalModelId = isMockExecution ? 'mock/deterministic' : route.modelId;
      const configuredMaxTokens =
        Number.isInteger(this.options.maxTokens) && this.options.maxTokens > 0
          ? this.options.maxTokens
          : null;
      const hasCostGuard = Boolean(activeCostGuard && typeof activeCostGuard.evaluatePreTurn === 'function');
      const turnMaxTokens = hasCostGuard ? (configuredMaxTokens ?? 2048) : configuredMaxTokens;
      let costReservationId = null;
      let dispatchModelId = route.modelId;
      let costRecordModelId = costEvalModelId;
      if (hasCostGuard) {
        const estimatedPromptTokens = Math.max(
          1,
          Math.ceil(JSON.stringify(turnMessages).length / 4)
        );
        const turnMode = fsm.currentPhase === HARNESS_PHASES.PLAN ? 'read_only' : 'write';
        const preTurn = activeCostGuard.evaluatePreTurn({
          taskId: task.id,
          modelId: costEvalModelId,
          promptTokens: estimatedPromptTokens,
          projectedCompletionTokens: turnMaxTokens,
          turnMode
        });
        if (!preTurn?.ok || preTurn?.data?.allowed === false) {
          const haltReason =
            preTurn?.data?.reason ||
            preTurn?.summary ||
            `Cost guard halted execution (${preTurn?.data?.status || 'BUDGET_EXCEEDED'}).`;
          console.warn(`[krusch:cost-guard] ${haltReason}`);
          await KruschStateManager.recordEvent(
            task.id,
            null,
            'cost_guard_halt',
            preTurn?.data || { reason: haltReason }
          );
          await abortTaskAndReleaseLeases(haltReason);
          return buildRunTaskResult(HARNESS_PHASES.ABORTED, haltReason);
        }
        costReservationId = preTurn?.data?.reservationId ?? null;
        if (preTurn?.data?.effectiveModel && preTurn.data.effectiveModel !== costEvalModelId) {
          costRecordModelId = preTurn.data.effectiveModel;
          if (!isMockExecution) {
            dispatchModelId = preTurn.data.effectiveModel;
          }
        }
      }

      // Execute Model Turn with phase-scoped tools
      let turnResult;
      try {
        const adapter = this.registry.getAdapter(dispatchModelId);
        turnResult = await adapter.execute({
          modelId: dispatchModelId,
          messages: turnMessages,
          tools: activeToolDefs,
          verificationCommand: turnAuthoritativeVerifyCmd,
          ...(turnMaxTokens !== null ? { maxTokens: turnMaxTokens } : {})
        });
      } catch (execErr) {
        if (activeCostGuard && typeof activeCostGuard.releaseReservation === 'function') {
          try {
            activeCostGuard.releaseReservation(task.id, costReservationId);
          } catch (_releaseErr) {}
        }
        const errMsg = execErr?.message || String(execErr);
        await abortTaskAndReleaseLeases(`Model execution error: ${errMsg}`);
        if (traceEntry) {
          traceEntry.error = errMsg;
          if (execErr && typeof execErr === 'object') {
            execErr.trajectoryTrace = trajectoryTrace;
          }
        }
        if (capturePhaseCheckpoints && execErr && typeof execErr === 'object') {
          execErr.phaseCheckpoints = phaseCheckpoints;
        }
        throw execErr;
      }

      if (activeCostGuard && typeof activeCostGuard.recordTurnSpend === 'function') {
        const usage = turnResult?.usage || {};
        const promptTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
        const completionTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
        const cachedPromptTokens = Number(usage.cached_tokens ?? 0) || 0;
        try {
          activeCostGuard.recordTurnSpend({
            taskId: task.id,
            modelId: costRecordModelId,
            promptTokens,
            completionTokens,
            cachedPromptTokens,
            reservationId: costReservationId
          });
        } catch (_recordErr) {
          if (typeof activeCostGuard.releaseReservation === 'function') {
            try {
              activeCostGuard.releaseReservation(task.id, costReservationId);
            } catch (_ignore) {}
          }
        }
      }

      // Record Turn in PostgreSQL
      const recordedTurn = await KruschStateManager.recordTurn(task.id, {
        turnNumber: turnNum,
        modelId: dispatchModelId,
        inputMessages: turnMessages,
        outputText: turnResult.text,
        tokenUsage: turnResult.usage,
        latencyMs:
          typeof turnResult.latencyMs === 'number' && Number.isFinite(turnResult.latencyMs)
            ? Math.max(0, Math.round(turnResult.latencyMs))
            : null,
        routingStage: route.stage
      });

      turnHistory.push({
        turnNumber: turnNum,
        outputText: turnResult.text,
        toolCalls: turnResult.toolCalls,
        toolError: false
      });

      // Truncation-Poisoning Guard (INV-HE-03): never execute half-truncated or malformed tool calls
      const truncationCheck = evaluateTruncationGuard(turnResult);
      if (truncationCheck.poisoned) {
        console.warn(`[krusch:guard] Truncation-Poisoning Guard blocked tool execution: ${truncationCheck.reason}`);
        await KruschStateManager.recordEvent(task.id, recordedTurn.id, 'truncation_poisoning_blocked', truncationCheck);
        messages.push({
          role: 'assistant',
          content: turnResult.text || '[truncated tool output omitted]'
        });
        messages.push({
          role: 'user',
          content: truncationCheck.recoveryPrompt
        });
        await persistTurnState();
        continue;
      }

      // Add assistant response to context
      const assistantMessage = {
        role: 'assistant',
        content: turnResult.text || ''
      };
      if (turnResult.toolCalls.length > 0) {
        assistantMessage.tool_calls = turnResult.toolCalls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.args ?? {}) }
        }));
      }
      messages.push(assistantMessage);

      let planFinishedSignal = false;
      let verificationRequested = false;
      let stagedInThisTurn = false;
      let stagingAttemptFailedInThisTurn = false;
      let appliedInThisTurn = false;
      let inspectedInThisTurn = false;
      let compactedInThisTurn = false;
      let turnHadToolError = false;
      const deferredCompactions = [];
      const verifyRunsThisTurn = [];
      let lastNonDeferredToolMsgIdx = -1;

      // Execute Tool Invocations
      for (const toolCall of turnResult.toolCalls) {
        if (toolCall.name === 'compact_context') {
          compactedInThisTurn = true;
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: JSON.stringify({ compacted: false, deferred: true })
          });
          deferredCompactions.push(toolCall);
          continue;
        }

        console.log(`[krusch] Executing tool [${toolCall.name}]:`, JSON.stringify(toolCall.args));
        const result = await tools.executeTool(toolCall.name, toolCall.args, { phase: fsm.currentPhase });
        const toolStepFailed = Boolean(result?.error || result?.ok === false || result?.passed === false);
        if (toolStepFailed) {
          failedToolStepsTotal += 1;
          turnHadToolError = true;
          if (toolCall.name === 'stage_diff' || toolCall.name === 'edit_file') {
            stagingAttemptFailedInThisTurn = true;
          }
        } else {
          if (toolCall.name === 'read_file' || toolCall.name === 'list_dir' || toolCall.name === 'search_symbols') {
            inspectedInThisTurn = true;
            if (fsm.currentPhase === HARNESS_PHASES.PLAN && !hasReadInPlan) {
              hasReadInPlan = true;
              await KruschStateManager.updateTask(task.id, {
                metadata: { hasReadInPlan: true }
              });
            }
          }
          if (toolCall.name === 'finish_plan') {
            planFinishedSignal = true;
          }
          if (toolCall.name === 'stage_diff' || toolCall.name === 'edit_file') {
            stagedInThisTurn = true;
          }
          if (toolCall.name === 'request_verification') {
            verificationRequested = true;
          }
          if (toolCall.name === 'apply_staged_diff' && result?.status === 'APPLIED') {
            appliedInThisTurn = true;
          }
        }
        if (traceEntry) {
          traceEntry.toolCalls.push({
            name: toolCall.name,
            args: toolCall.args,
            hasError: Boolean(result?.error || result?.ok === false),
            passed: typeof result?.passed === 'boolean' ? result.passed : undefined,
            exitCode: Number.isInteger(result?.exitCode) ? result.exitCode : null,
            errorSummary: sliceWellFormedUtf16(String(result?.error || result?.stderr || result?.stdout || ''), 600)
          });
        }

        // Record event in PostgreSQL
        await KruschStateManager.recordEvent(task.id, recordedTurn.id, `tool_${toolCall.name}`, {
          args: toolCall.args,
          result
        });

        // Test failure analysis via KruschFailureClassifier
        if (toolCall.name === 'run_command') {
          const hasExecutedSandbox =
            typeof result?.sandboxType === 'string' &&
            EXECUTED_SANDBOX_TYPES.has(result.sandboxType);
          const isPolicyOrBlocked =
            result?.status === 'APPROVAL_REQUIRED' ||
            result?.status === 'BLOCKED' ||
            result?.sandboxType === 'rejected' ||
            (result?.exitCode === 126 && !hasExecutedSandbox) ||
            (Boolean(result?.error) && !Number.isInteger(result?.exitCode));
          if (isPolicyOrBlocked) {
            console.warn(`[krusch:guard] run_command did not execute verification (status: ${result?.status || result?.error || 'BLOCKED'}). Remaining in ${fsm.currentPhase}.`);
            const blockedPayload =
              result && typeof result === 'object' && !result.status && (result.sandboxType === 'rejected' || (result.exitCode === 126 && !hasExecutedSandbox))
                ? { ...result, status: 'BLOCKED' }
                : result;
            messages.push({
              role: 'tool',
              tool_call_id: toolCall.id,
              content: JSON.stringify(blockedPayload)
            });
            lastNonDeferredToolMsgIdx = messages.length - 1;
            continue;
          }

          const executedCmd = String(result?.command ?? toolCall.args?.command ?? '').trim();
          const cmdPassed = Boolean(result?.passed && !result?.error && result?.exitCode === 0);
          verifyRunsThisTurn.push({
            command: executedCmd,
            passed: cmdPassed,
            exitCode: Number.isInteger(result?.exitCode) ? result.exitCode : (cmdPassed ? 0 : 1)
          });

          verificationFeedbackMetrics.verifyRuns++;
          const isAuthOrUnconstrained =
            !turnAuthoritativeVerifyCmd || executedCmd === turnAuthoritativeVerifyCmd;
          if (!cmdPassed) {
            latestTestPassed = false;
            verificationFeedbackMetrics.verifyFailures++;
            consecutiveTestFailures++;
            const failureAttribution = KruschFailureClassifier.attributeFailure(result);
            latestFailureClass = failureAttribution.module;
            console.warn(`[krusch:classifier] Verification Failure attributed to [${failureAttribution.module}]: ${failureAttribution.diagnosis}`);

            let toolFailureOutput = [result.stdout, result.stderr, result.error]
              .filter((part) => typeof part === 'string' && part.length > 0)
              .join('\n');
            let remediationPayload = null;
            if (remediationCount < MAX_REMEDIATIONS) {
              remediationCount++;
              remediationPayload = {
                module: failureAttribution.module,
                actionType: failureAttribution.actionType,
                diagnosis: failureAttribution.diagnosis,
                remediation: failureAttribution.remediation
              };

              if (failureAttribution.actionType === RSI_ACTION_TYPES.REFETCH_SYMBOLS && failureAttribution.missingSymbol) {
                const matchedSymbols = await KruschContextClient.searchCodeSymbols(failureAttribution.missingSymbol, 5, { projectPath: effectiveProjectPath });
                remediationPayload.matchedSymbols = matchedSymbols;
              }
            }

            if (resolvedFeedbackMode === VERIFICATION_FEEDBACK_MODES.FIRST_MISMATCH) {
              const activeStagedDiffs = await KruschStateManager.getPendingDiffs(task.id);
              const mismatchFeedback = formatFirstMismatchFeedback(result, {
                projectPath,
                stagedDiffs: activeStagedDiffs
              });
              toolFailureOutput = mismatchFeedback.formattedOutput;
              if (mismatchFeedback.hasStructuredMismatch) {
                verificationFeedbackMetrics.firstMismatchFormattedCount++;
                verificationFeedbackMetrics.suppressedCascadeErrors += mismatchFeedback.suppressedCascadeCount;
                if (
                  remediationPayload &&
                  (failureAttribution.actionType === RSI_ACTION_TYPES.FORMAT_ASSERTION_DIFF || mismatchFeedback.firstMismatch)
                ) {
                  remediationPayload.firstMismatch = mismatchFeedback.firstMismatch;
                  remediationPayload.suppressedCascadeCount = mismatchFeedback.suppressedCascadeCount;
                }
              }
            } else if (resolvedFeedbackMode === VERIFICATION_FEEDBACK_MODES.OUTPUT_ONLY) {
              toolFailureOutput = formatOutputOnlyFeedback(result);
              remediationPayload = null;
            }

            // Escalate model if multiple consecutive verification failures occur
            if (consecutiveTestFailures >= 2 && route.stage !== 'FRONTIER_ESCALATION') {
              route = this.router.route(goal, {
                pinnedModel,
                priorFailureCount: consecutiveTestFailures,
                failureClass: latestFailureClass,
                requireFrontier: true,
                forceEscalate: true
              });
              console.log(`[krusch] Escalating to [${route.modelId}] due to repeated verification failures.`);
              await KruschStateManager.updateTask(task.id, { currentModel: route.modelId });
              await KruschStateManager.recordEvent(task.id, recordedTurn.id, 'routing_decision', {
                stage: route.stage,
                modelId: route.modelId,
                latencyMs: route.latencyMs,
                costEstimate: route.costEstimate,
                ruleId: route.ruleId,
                rationale: route.rationale
              });
            }

            messages.push({
              role: 'tool',
              tool_call_id: toolCall.id,
              content: JSON.stringify({
                output: toolFailureOutput,
                exit_code: result.exitCode,
                passed: false,
                diagnostic:
                  resolvedFeedbackMode === VERIFICATION_FEEDBACK_MODES.OUTPUT_ONLY
                    ? 'Verification suite failed.'
                    : failureAttribution.diagnosis,
                remediation: remediationPayload
              })
            });
            lastNonDeferredToolMsgIdx = messages.length - 1;
            continue;
          } else if (
            isAuthOrUnconstrained &&
            (turnAuthoritativeVerifyCmd !== null || !verifyRunsThisTurn.some((r) => !r.passed))
          ) {
            latestTestPassed = true;
            consecutiveTestFailures = 0;
            latestFailureClass = null;
            console.log(`[krusch:verify] Verification passed with exit code 0.`);
          } else {
            console.log(`[krusch:verify] Command exited 0 (awaiting clean authoritative verification).`);
          }
        }

        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify(result)
        });
        lastNonDeferredToolMsgIdx = messages.length - 1;
      }

      // Execute deferred compact_context calls after all sibling tool outputs for this turn are attached
      const deferredCallIds = new Set(deferredCompactions.map((dc) => dc.id));
      for (const dc of deferredCompactions) {
        const compactResult = contextManager
          ? contextManager.applyCompaction(messages, dc.args, { inFlightAssistantTail: false })
          : {
              compacted: false,
              error: 'MODEL_CONTEXT_DISABLED',
              reason: 'Model-driven context compaction is not enabled.'
            };
        if (compactResult?.error || compactResult?.ok === false) {
          turnHadToolError = true;
          failedToolStepsTotal += 1;
        }
        console.log(`[krusch:context] Model invoked compact_context:`, JSON.stringify(compactResult));
        await KruschStateManager.recordEvent(task.id, recordedTurn.id, 'tool_compact_context', {
          args: dc.args,
          result: compactResult
        });
        const slotIdx = messages.findLastIndex((m) => m.role === 'tool' && m.tool_call_id === dc.id);
        if (slotIdx !== -1) {
          messages[slotIdx] = {
            role: 'tool',
            tool_call_id: dc.id,
            content: JSON.stringify(compactResult)
          };
        }
      }

      // Finalize turn error flag AFTER deferred compact_context executions settle
      if (turnHistory.length > 0) {
        turnHistory[turnHistory.length - 1].toolError = turnHadToolError;
      }

      if (contextManager && lastNonDeferredToolMsgIdx >= 0) {
        const targetHintIdx = messages.findLastIndex(
          (m) => m.role === 'tool' && !deferredCallIds.has(m.tool_call_id)
        );
        if (targetHintIdx >= 0) {
          const tailHint = contextManager.formatTailContextHint(messages, dynamicSystemPrompt.length);
          if (tailHint) {
            messages[targetHintIdx].content = `${messages[targetHintIdx].content}\n\n${tailHint}`;
          }
        }
      }

      // ─── Post-Turn State-Evidence Evaluation ───
      const pendingDiffs = await KruschStateManager.getPendingDiffs(task.id);
      const latestRun = await KruschStateManager.getLatestVerificationRun(task.id);
      let pushedUserReply = false;

      if (fsm.currentPhase === HARNESS_PHASES.PLAN) {
        if (planFinishedSignal) {
          await fsm.transitionTo(HARNESS_PHASES.IMPLEMENT);
          console.log(`[krusch:fsm] Planning completed via finish_plan. Transitioned PLAN -> IMPLEMENT.`);
        } else if (turnResult.toolCalls.length === 0) {
          if (hasReadInPlan) {
            await fsm.transitionTo(HARNESS_PHASES.IMPLEMENT);
            console.log(`[krusch:fsm] Planning concluded with implementation formulation. Transitioned PLAN -> IMPLEMENT.`);
          } else if (pendingDiffs.length === 0 && fsm.canTransitionTo(HARNESS_PHASES.COMMITTED)) {
            await persistTurnState();
            await fsm.transitionTo(HARNESS_PHASES.COMMITTED);
            console.log(`[krusch:fsm] Read-only task completed in PLAN phase. Transitioned to COMMITTED.`);
            break;
          }
        } else {
          console.log(`[krusch:fsm] Exploration continues in PLAN phase.`);
        }
      } else if (fsm.currentPhase === HARNESS_PHASES.IMPLEMENT) {
        if (verificationRequested && !stagingAttemptFailedInThisTurn) {
          if (pendingDiffs.length > 0) {
            await fsm.transitionTo(HARNESS_PHASES.VERIFY);
            console.log(`[krusch:fsm] Verification explicitly requested with ${pendingDiffs.length} staged diff(s). Transitioned IMPLEMENT -> VERIFY.`);
          } else {
            console.warn(`[krusch:fsm] Verification requested but no pending diffs staged. Remaining in IMPLEMENT.`);
          }
        } else if (verificationRequested && stagingAttemptFailedInThisTurn) {
          console.warn(`[krusch:fsm] Verification requested, but a staging attempt failed in this turn. Remaining in IMPLEMENT.`);
        } else if (!stagedInThisTurn && !stagingAttemptFailedInThisTurn && !compactedInThisTurn && !inspectedInThisTurn && pendingDiffs.length > 0) {
          await fsm.transitionTo(HARNESS_PHASES.VERIFY);
          console.log(`[krusch:fsm] Staging completed (${pendingDiffs.length} pending diffs). Transitioned IMPLEMENT -> VERIFY.`);
        } else if (stagedInThisTurn || stagingAttemptFailedInThisTurn || compactedInThisTurn || inspectedInThisTurn) {
          console.log(`[krusch:fsm] Active work staged/attempted/inspected/compacted this turn. Remaining in IMPLEMENT.`);
        }
      } else if (fsm.currentPhase === HARNESS_PHASES.VERIFY) {
        const authoritativeVerifyCmd = turnAuthoritativeVerifyCmd;
        const ranCommandThisTurn = verifyRunsThisTurn.length > 0;
        const matchingAuthRuns = authoritativeVerifyCmd
          ? verifyRunsThisTurn.filter((r) => r.command === authoritativeVerifyCmd)
          : verifyRunsThisTurn;
        const latestMatchingAuthRun =
          matchingAuthRuns.length > 0 ? matchingAuthRuns[matchingAuthRuns.length - 1] : null;
        const anyFailedRunThisTurn = verifyRunsThisTurn.some((r) => !r.passed);
        const authoritativeSuitePassedThisTurn = Boolean(
          ranCommandThisTurn &&
          latestMatchingAuthRun &&
          latestMatchingAuthRun.passed &&
          latestMatchingAuthRun.exitCode === 0 &&
          (authoritativeVerifyCmd !== null || !anyFailedRunThisTurn) &&
          latestRun &&
          latestRun.passed &&
          latestRun.exit_code === 0
        );

        if (authoritativeSuitePassedThisTurn) {
          await persistTurnState();
          await fsm.transitionTo(HARNESS_PHASES.APPROVAL_GATE);
          console.log(`[krusch:fsm] Ground-truth verification PASSED. Transitioned VERIFY -> APPROVAL_GATE.`);

          if (shouldAutoApprove) {
            const batchResult = await KruschStateManager.applyDiffBatch(task.id, null, effectiveProjectPath);
            await fsm.transitionTo(HARNESS_PHASES.COMMITTED);
            console.log(`[krusch:fsm] Auto-applied ${batchResult.appliedCount} staged diff(s) to physical disk. Task COMMITTED.`);
          }
          break;
        } else if (ranCommandThisTurn && !anyFailedRunThisTurn && authoritativeVerifyCmd && !latestMatchingAuthRun) {
          const lastExploratoryCmd = verifyRunsThisTurn[verifyRunsThisTurn.length - 1].command;
          console.warn(
            `[krusch:guard] Exploratory command "${lastExploratoryCmd}" exited 0, but authoritative verification command "${authoritativeVerifyCmd}" has not passed yet. Remaining in VERIFY.`
          );
          messages.push({
            role: 'user',
            content: `Command "${lastExploratoryCmd}" exited 0, but ground-truth verification requires "${authoritativeVerifyCmd}" to pass with exit code 0 before unlocking APPROVAL_GATE. Execute "${authoritativeVerifyCmd}" via run_command.`
          });
          pushedUserReply = true;
        } else if (ranCommandThisTurn && (anyFailedRunThisTurn || (latestMatchingAuthRun && !latestMatchingAuthRun.passed))) {
          verifyFailureRevisits++;
          await KruschStateManager.updateTask(task.id, {
            metadata: { verifyFailureRevisits }
          });
          if (verifyFailureRevisits > maxPhaseRevisits) {
            const abortReason = `Exceeded maximum verification retry budget (${maxPhaseRevisits} revisits). Aborting task to prevent oscillation.`;
            console.error(`[krusch:fsm] ${abortReason}`);
            await abortTaskAndReleaseLeases(abortReason);
            return buildRunTaskResult(HARNESS_PHASES.ABORTED, abortReason);
          }
          await fsm.transitionTo(HARNESS_PHASES.IMPLEMENT);
          console.warn(`[krusch:fsm] Verification failed (attempt ${verifyFailureRevisits}/${maxPhaseRevisits}). Transitioned VERIFY -> IMPLEMENT to allow restaging.`);
        } else if (turnResult.toolCalls.length === 0) {
          // Verify-on-Stop Outer Loop Guard (INV-HE-04): veto premature prose stop when staged diffs remain unverified
          const stopCheck = evaluateVerifyOnStop({
            phase: fsm.currentPhase,
            toolCallsCount: 0,
            pendingDiffsCount: pendingDiffs.length,
            latestRunPassed: false,
            verifyRetries: verifyStopRetries,
            maxVerifyRetries: maxPhaseRevisits,
            verificationCommand: authoritativeVerifyCmd
          });
          if (!stopCheck.allowStop) {
            verifyStopRetries++;
            console.warn(`[krusch:guard] Verify-on-Stop Guard vetoed exit: ${stopCheck.reason}`);
            await KruschStateManager.recordEvent(task.id, recordedTurn.id, 'verify_on_stop_veto', stopCheck);
            if (stopCheck.action === 'ABORT_UNVERIFIED') {
              await abortTaskAndReleaseLeases(stopCheck.reason);
              return buildRunTaskResult(HARNESS_PHASES.ABORTED, stopCheck.reason);
            }
            messages.push({
              role: 'user',
              content: stopCheck.correctivePrompt
            });
            pushedUserReply = true;
          } else if (pendingDiffs.length === 0 && fsm.canTransitionTo(HARNESS_PHASES.COMMITTED)) {
            await fsm.transitionTo(HARNESS_PHASES.COMMITTED);
            break;
          } else {
            break;
          }
        }
      } else if (fsm.currentPhase === HARNESS_PHASES.APPROVAL_GATE) {
        if (pendingDiffs.length === 0 && fsm.canTransitionTo(HARNESS_PHASES.COMMITTED)) {
          const allDiffs = await KruschStateManager.getStagedDiffs(task.id);
          const hasBlockingStatus = allDiffs.some((d) =>
            ['PENDING', 'APPLYING', 'REJECTED'].includes(String(d?.status || '').toUpperCase())
          );
          if (!hasBlockingStatus && (appliedInThisTurn || areAllDiffsApplied(allDiffs))) {
            await persistTurnState();
            await fsm.transitionTo(HARNESS_PHASES.COMMITTED);
            console.log(`[krusch:fsm] All staged diffs applied in APPROVAL_GATE. Transitioned APPROVAL_GATE -> COMMITTED.`);
            break;
          }
        }
      }

      // Preserve strict user/assistant role alternation when a turn had no tool calls
      if (turnResult.toolCalls.length === 0 && !pushedUserReply) {
        const promptToolDefs =
          fsm.currentPhase === phaseBeforeTurn ? activeToolDefs : tools.getDefinitions(fsm.currentPhase);
        messages.push({
          role: 'user',
          content: `Proceed with phase ${fsm.currentPhase} by invoking the appropriate tool (${promptToolDefs.map(t => t.name).join(', ')}).`
        });
      }

      await persistTurnState();

      // Capture NetHack+-style phase-boundary checkpoint after state/message hygiene settles
      if (
        capturePhaseCheckpoints &&
        fsm.currentPhase !== phaseBeforeTurn &&
        RESUMABLE_CHECKPOINT_PHASES.includes(fsm.currentPhase)
      ) {
        const snapshotPendingDiffs = await KruschStateManager.getPendingDiffs(task.id);
        const snapshotLatestRun = await KruschStateManager.getLatestVerificationRun(task.id);
        const checkpointLatestPassed =
          (phaseBeforeTurn === HARNESS_PHASES.IMPLEMENT && fsm.currentPhase === HARNESS_PHASES.VERIFY) ||
          (phaseBeforeTurn === HARNESS_PHASES.VERIFY && fsm.currentPhase === HARNESS_PHASES.IMPLEMENT)
            ? false
            : snapshotLatestRun
              ? Boolean(snapshotLatestRun.passed)
              : latestTestPassed;
        phaseCheckpoints.push({
          checkpointId: `${task.id}:turn-${turnNum}:${phaseBeforeTurn}->${fsm.currentPhase}`,
          sourceTaskId: task.id,
          fromPhase: phaseBeforeTurn,
          toPhase: fsm.currentPhase,
          turnNumber: turnNum,
          hasReadInPlan,
          failedToolSteps: failedToolStepsTotal,
          messagesSnapshot: JSON.parse(JSON.stringify(messages)),
          stagedDiffsSnapshot: snapshotPendingDiffs.map((d) => ({
            filePath: d.file_path,
            originalContent: d.original_content ?? null,
            stagedContent: d.staged_content,
            diffPatch: d.diff_patch ?? null,
            originalSha256: d.original_sha256 ?? null,
            sha256Hash: d.sha256_hash ?? null
          })),
          verifySnapshot: {
            verifyRuns: verificationFeedbackMetrics.verifyRuns,
            verifyFailures: verificationFeedbackMetrics.verifyFailures,
            latestPassed: checkpointLatestPassed,
            latestExitCode: snapshotLatestRun ? snapshotLatestRun.exit_code : null,
            latestFailureModule: latestFailureClass
          },
          createdAt: new Date().toISOString()
        });
      }
    }

      return buildRunTaskResult(fsm.currentPhase);
    } catch (unhandledTaskErr) {
      await abortTaskAndReleaseLeases(unhandledTaskErr?.message || String(unhandledTaskErr));
      throw unhandledTaskErr;
    }
  }
}

