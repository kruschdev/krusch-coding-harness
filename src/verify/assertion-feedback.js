import fs from 'fs';
import path from 'path';
import { KruschTestRunner } from './test-runner.js';

export const VERIFICATION_FEEDBACK_MODES = Object.freeze({
  RAW_OUTPUT: 'raw_output',
  OUTPUT_ONLY: 'output_only',
  FIRST_MISMATCH: 'first_mismatch'
});

const HIDDEN_TESTS_PATH_RE =
  /(?<![A-Za-z0-9_.-])(?:file:\/\/\/?)?(?:[A-Za-z]:[\\/])?(?:[^\s'"`()<>[\]{},;|=]*[\\/])?\.hidden_tests(?:[\\/][^\s'"`()<>[\]{},;|]*)?(?![A-Za-z0-9_.-])/gi;

function containsHiddenTestsSegment(relPath = '') {
  return /(?:^|\/)\.hidden_tests(?:\/|$)/i.test(String(relPath).replace(/\\/g, '/'));
}

function redactHiddenTestPaths(text) {
  if (typeof text !== 'string' || !/\.hidden_tests/i.test(text)) return text;
  return text.replace(HIDDEN_TESTS_PATH_RE, '[redacted-protected-path]');
}

function isWithinCanonicalWorkspace(projectPath, targetDiskPath) {
  try {
    const realRoot = fs.realpathSync(path.resolve(projectPath));
    const realTarget = fs.realpathSync(path.resolve(targetDiskPath));
    const rel = path.relative(realRoot, realTarget).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || containsHiddenTestsSegment(rel)) {
      return false;
    }
    return fs.statSync(realTarget).isFile();
  } catch (_) {
    return false;
  }
}

/**
 * Resolve a raw stack-frame path (including ephemeral `krusch-staged-tree-*` sandbox paths)
 * to a safe workspace-relative file path, rejecting traversal (`..`), symlinks outside root, and `.hidden_tests`.
 */
export function resolveWorkspaceRelativePath(rawFile, projectPath, stagedDiffs = []) {
  if (!rawFile || typeof rawFile !== 'string' || !projectPath) return null;
  let candidate = rawFile.trim().replace(/\\/g, '/');
  if (!candidate || candidate.startsWith('node:') || candidate.startsWith('internal/')) {
    return null;
  }

  const stagedTreeMatch = candidate.match(/(?:^|\/)krusch-staged-tree-[^/]+\/(.+)$/);
  if (stagedTreeMatch) {
    candidate = stagedTreeMatch[1];
  } else if (path.isAbsolute(candidate) || /^[A-Za-z]:\//.test(candidate)) {
    const absProject = path.resolve(projectPath);
    const rel = path.relative(absProject, path.resolve(candidate)).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      candidate = rel;
    } else {
      return null;
    }
  }

  const normalized = path.posix.normalize(candidate).replace(/^\.\//, '');
  if (
    !normalized ||
    normalized === '.' ||
    normalized.startsWith('..') ||
    normalized.includes('/../') ||
    containsHiddenTestsSegment(normalized)
  ) {
    return null;
  }

  const stagedHit = Array.isArray(stagedDiffs)
    ? stagedDiffs.some((d) => (d.file_path || d.filePath) === normalized)
    : false;
  if (stagedHit) return normalized;

  const fullDiskPath = path.resolve(projectPath, normalized);
  if (isWithinCanonicalWorkspace(projectPath, fullDiskPath)) {
    return normalized;
  }
  return null;
}

/**
 * Extract a numbered ±radius line window around `targetLine`, preferring staged diff content
 * over disk content so the agent sees the exact staged code that failed verification.
 */
export function extractBoundedLineWindow(relPath, targetLine, { projectPath, stagedDiffs = [], radius = 5 } = {}) {
  if (!relPath || !Number.isInteger(targetLine) || targetLine < 1 || !projectPath) {
    return null;
  }
  if (containsHiddenTestsSegment(relPath)) {
    return null;
  }

  let content = null;
  if (Array.isArray(stagedDiffs)) {
    const matched = stagedDiffs.find((d) => (d.file_path || d.filePath) === relPath);
    if (matched) {
      const staged = matched.staged_content !== undefined
        ? matched.staged_content
        : (matched.stagedContent !== undefined ? matched.stagedContent : matched.content);
      if (typeof staged === 'string') {
        content = staged;
      }
    }
  }

  if (content === null) {
    const fullPath = path.resolve(projectPath, relPath);
    if (!isWithinCanonicalWorkspace(projectPath, fullPath)) {
      return null;
    }
    content = fs.readFileSync(fullPath, 'utf8');
  }

  const lines = content.split('\n');
  if (targetLine > lines.length) return null;

  const numRadius = Number(radius);
  const safeRadius = Number.isInteger(numRadius) && numRadius >= 0 ? Math.min(12, numRadius) : 5;
  const start = Math.max(1, targetLine - safeRadius);
  const end = Math.min(lines.length, targetLine + safeRadius);
  const numbered = [];
  for (let ln = start; ln <= end; ln++) {
    const marker = ln === targetLine ? '>' : ' ';
    numbered.push(`${marker} ${String(ln).padStart(4, ' ')} | ${lines[ln - 1]}`);
  }

  return {
    file: relPath,
    targetLine,
    startLine: start,
    endLine: end,
    excerpt: numbered.join('\n')
  };
}

/**
 * Format structured First-State-Mismatch / First-Assertion-Mismatch feedback (arXiv:2611.33093):
 * pinpoints the earliest chronological failure (`extractedErrors[0]`), suppresses cascading
 * downstream assertion noise, and attaches a bounded staged-tree code window.
 */
export function formatFirstMismatchFeedback(
  testRun = {},
  { projectPath = null, stagedDiffs = [], contextRadius = 5, maxFallbackChars = 1200 } = {}
) {
  const allErrors = KruschTestRunner.parseErrors(testRun.stdout || '', testRun.stderr || '', { maxErrors: 50 });
  const effectiveErrors =
    allErrors.length > 0
      ? allErrors
      : Array.isArray(testRun.extractedErrors)
        ? testRun.extractedErrors
        : [];

  if (effectiveErrors.length === 0) {
    const safeMaxFallback =
      Number.isInteger(maxFallbackChars) && maxFallbackChars > 0 ? maxFallbackChars : 1200;
    const raw = redactHiddenTestPaths(`${testRun.stdout || ''}\n${testRun.stderr || ''}`.trim());
    const bounded = raw.length > safeMaxFallback ? `${raw.slice(0, safeMaxFallback)}\n...[truncated]` : raw;
    return {
      hasStructuredMismatch: false,
      firstMismatch: null,
      totalFailures: 0,
      suppressedCascadeCount: 0,
      sourceWindow: null,
      formattedOutput: bounded || `Verification command exited with code ${testRun.exitCode ?? 1}.`
    };
  }

  const first = effectiveErrors[0];
  const totalFailures = effectiveErrors.length;
  const suppressedCascadeCount = Math.max(0, totalFailures - 1);

  const sourceRel = resolveWorkspaceRelativePath(first.sourceFile || first.file, projectPath, stagedDiffs);
  const sourceLine = first.sourceFile ? first.sourceLine : first.line;
  const sourceWindow =
    sourceRel && Number.isInteger(sourceLine)
      ? extractBoundedLineWindow(sourceRel, sourceLine, { projectPath, stagedDiffs, radius: contextRadius })
      : null;

  const testRel = resolveWorkspaceRelativePath(first.testFile, projectPath, stagedDiffs);
  const testWindow =
    testRel && testRel !== sourceRel && Number.isInteger(first.testLine)
      ? extractBoundedLineWindow(testRel, first.testLine, { projectPath, stagedDiffs, radius: 3 })
      : null;

  const safeRawFile = first.file && !containsHiddenTestsSegment(first.file) ? first.file : null;
  const safeMessage = redactHiddenTestPaths(
    first.message || (typeof first.stack === 'string' ? first.stack : '') || 'Verification mismatch'
  );
  const safeSubtest = first.subtest ? redactHiddenTestPaths(first.subtest) : null;
  const safeExpected = typeof first.expected === 'string' ? redactHiddenTestPaths(first.expected) : (first.expected ?? null);
  const safeActual = typeof first.actual === 'string' ? redactHiddenTestPaths(first.actual) : (first.actual ?? null);
  const normalizedFirst = {
    type: first.type || 'AssertionError',
    subtest: safeSubtest,
    step: first.step ?? null,
    stateField: first.stateField || null,
    operator: first.operator || null,
    expected: safeExpected,
    actual: safeActual,
    file: sourceRel || testRel || safeRawFile || null,
    line: (sourceRel ? sourceLine : testRel ? first.testLine : safeRawFile ? first.line : null) ?? null,
    message: safeMessage
  };

  const lines = ['[FIRST_STATE_MISMATCH — EARLIEST DIVERGENCE]'];
  const headerTags = [`type=${normalizedFirst.type}`];
  if (normalizedFirst.step !== null) headerTags.push(`step=${normalizedFirst.step}`);
  if (normalizedFirst.stateField) headerTags.push(`field=${normalizedFirst.stateField}`);
  if (normalizedFirst.subtest) headerTags.push(`subtest="${normalizedFirst.subtest}"`);
  lines.push(`Summary: ${headerTags.join(' | ')}`);

  if (normalizedFirst.file && normalizedFirst.line) {
    lines.push(`Location: ${normalizedFirst.file}:${normalizedFirst.line}`);
  }
  if (normalizedFirst.expected !== null || normalizedFirst.actual !== null) {
    lines.push(
      `State Diff: expected=${normalizedFirst.expected ?? '?'} vs actual=${normalizedFirst.actual ?? '?'}${normalizedFirst.operator ? ` (${normalizedFirst.operator})` : ''}`
    );
  }
  lines.push(`Detail: ${normalizedFirst.message}`);

  if (sourceWindow) {
    lines.push(`\nStaged Code Context (${sourceWindow.file}:${sourceWindow.startLine}-${sourceWindow.endLine}):\n${sourceWindow.excerpt}`);
  }
  if (testWindow) {
    lines.push(`\nFailing Check Context (${testWindow.file}:${testWindow.startLine}-${testWindow.endLine}):\n${testWindow.excerpt}`);
  }
  if (suppressedCascadeCount > 0) {
    lines.push(
      `\n[Cascade Noise Suppressed]: ${suppressedCascadeCount} downstream failure(s) omitted; fix this earliest divergence first.`
    );
  }

  return {
    hasStructuredMismatch: true,
    firstMismatch: normalizedFirst,
    totalFailures,
    suppressedCascadeCount,
    sourceWindow,
    formattedOutput: lines.join('\n')
  };
}

/**
 * Coarse Output-Only baseline formatter (arXiv:2611.33093 matched control arm):
 * reports only endpoint pass/fail status and aggregate counts without step-level state traces.
 */
export function formatOutputOnlyFeedback(testRun = {}) {
  const combined = `${testRun.stdout || ''}\n${testRun.stderr || ''}`;
  const testsMatch = combined.match(/^#\s*tests\s+(\d+)/m);
  const passMatch = combined.match(/^#\s*pass\s+(\d+)/m);
  const failMatch = combined.match(/^#\s*fail\s+(\d+)/m);

  const counts =
    testsMatch || failMatch
      ? `tests=${testsMatch ? testsMatch[1] : '?'}, pass=${passMatch ? passMatch[1] : '?'}, fail=${failMatch ? failMatch[1] : '?'}`
      : `exit_code=${testRun.exitCode ?? 1}`;

  const syntaxMatch = combined.match(/(SyntaxError|ReferenceError):\s*([^\n]+)/);
  if (syntaxMatch) {
    return `Verification FAILED (${counts}): ${syntaxMatch[1]}: ${syntaxMatch[2].trim()}`;
  }

  return `Verification FAILED (${counts}). Final end-to-end verification suite did not match expected target output.`;
}
