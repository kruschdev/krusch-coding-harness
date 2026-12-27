import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KruschTestRunner } from '../../src/verify/test-runner.js';
import {
  VERIFICATION_FEEDBACK_MODES,
  resolveWorkspaceRelativePath,
  extractBoundedLineWindow,
  formatFirstMismatchFeedback,
  formatOutputOnlyFeedback
} from '../../src/verify/assertion-feedback.js';

const SAMPLE_TAP_OUTPUT = [
  'TAP version 13',
  '# Subtest: step 1..4 warmup',
  'ok 1 - step 1..4 warmup',
  '  ---',
  '  duration_ms: 0.42',
  '  ...',
  '# Subtest: [STEP 5] field=liveBytes overwrite eviction trace',
  'not ok 2 - [STEP 5] field=liveBytes overwrite eviction trace',
  '  ---',
  '  duration_ms: 1.25',
  "  location: '/tmp/krusch-staged-tree-xyz987/dev.test.mjs:31:1'",
  "  failureType: 'testCodeFailure'",
  '  error: |-',
  '    [STEP 5] field=liveBytes mismatch after key overwrite',
  '    Expected values to be strictly equal:',
  '',
  '    120 !== 80',
  "  code: 'ERR_ASSERTION'",
  "  name: 'AssertionError'",
  '  expected: 80',
  '  actual: 120',
  "  operator: 'strictEqual'",
  '  stack: |-',
  '    LRUCache.set (file:///tmp/krusch-staged-tree-xyz987/lru.js:8:12)',
  '    TestContext.<anonymous> (file:///tmp/krusch-staged-tree-xyz987/dev.test.mjs:34:12)',
  '    Test.runInAsyncScope (node:async_hooks:214:14)',
  '  ...',
  '# Subtest: [STEP 6] field=order downstream cascade',
  'not ok 3 - [STEP 6] field=order downstream cascade',
  '  ---',
  '  duration_ms: 0.91',
  "  failureType: 'testCodeFailure'",
  '  error: |-',
  '    [STEP 6] field=order downstream cascade mismatch',
  "  code: 'ERR_ASSERTION'",
  "  name: 'AssertionError'",
  '  expected: 2',
  '  actual: 3',
  "  operator: 'strictEqual'",
  '  stack: |-',
  '    TestContext.<anonymous> (file:///tmp/krusch-staged-tree-xyz987/dev.test.mjs:44:12)',
  '  ...',
  '# Subtest: wrapper suite',
  'not ok 4 - wrapper suite',
  '  ---',
  "  failureType: 'subtestsFailed'",
  '  error: \'2 subtests failed\'',
  '  ...',
  '1..4',
  '# tests 4',
  '# pass 1',
  '# fail 3'
].join('\n');

test('KruschTestRunner.parseErrors: parses Node TAP YAML blocks in chronological order and skips subtestsFailed wrappers', () => {
  const errors = KruschTestRunner.parseErrors(SAMPLE_TAP_OUTPUT, '');
  assert.equal(errors.length, 2);

  const first = errors[0];
  assert.equal(first.type, 'AssertionError');
  assert.equal(first.step, 5);
  assert.equal(first.stateField, 'liveBytes');
  assert.equal(first.expected, '80');
  assert.equal(first.actual, '120');
  assert.equal(first.operator, 'strictEqual');
  assert.equal(first.sourceFile, '/tmp/krusch-staged-tree-xyz987/lru.js');
  assert.equal(first.sourceLine, 8);
  assert.equal(first.testFile, '/tmp/krusch-staged-tree-xyz987/dev.test.mjs');
  assert.equal(first.testLine, 34);

  const second = errors[1];
  assert.equal(second.step, 6);
  assert.equal(second.stateField, 'order');
});

test('resolveWorkspaceRelativePath: maps staged-tree sandbox paths cleanly and blocks traversal & .hidden_tests', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kch-af-test-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'lru.js'), 'export class LRUCache {}\n', 'utf8');
    fs.mkdirSync(path.join(tmpDir, '.hidden_tests'));
    fs.writeFileSync(path.join(tmpDir, '.hidden_tests/secret.test.mjs'), 'assert(true);\n', 'utf8');

    assert.equal(
      resolveWorkspaceRelativePath('/tmp/krusch-staged-tree-xyz987/lru.js', tmpDir, []),
      'lru.js'
    );
    assert.equal(
      resolveWorkspaceRelativePath('/tmp/krusch-staged-tree-xyz987/staged-only.js', tmpDir, [
        { file_path: 'staged-only.js', staged_content: 'export const x = 1;\n' }
      ]),
      'staged-only.js'
    );
    assert.equal(
      resolveWorkspaceRelativePath('/tmp/krusch-staged-tree-xyz987/../../etc/passwd', tmpDir, []),
      null
    );
    assert.equal(
      resolveWorkspaceRelativePath('/tmp/krusch-staged-tree-xyz987/.hidden_tests/secret.test.mjs', tmpDir, []),
      null
    );
    assert.equal(
      resolveWorkspaceRelativePath('/tmp/krusch-staged-tree-xyz987/packages/sub/.hidden_tests/secret.test.mjs', tmpDir, []),
      null,
      'Nested .hidden_tests segments must also be rejected'
    );

    // Symlink pointing outside workspace or into .hidden_tests must be rejected
    const outsideFile = path.join(os.tmpdir(), `kch-outside-${process.pid}.txt`);
    fs.writeFileSync(outsideFile, 'TOP_SECRET_HOST_DATA\n', 'utf8');
    try {
      fs.symlinkSync(outsideFile, path.join(tmpDir, 'escape-link.js'));
      fs.symlinkSync(path.join(tmpDir, '.hidden_tests/secret.test.mjs'), path.join(tmpDir, 'hidden-link.js'));
      assert.equal(resolveWorkspaceRelativePath('escape-link.js', tmpDir, []), null);
      assert.equal(resolveWorkspaceRelativePath('hidden-link.js', tmpDir, []), null);
      assert.equal(extractBoundedLineWindow('escape-link.js', 1, { projectPath: tmpDir }), null);
    } finally {
      fs.rmSync(outsideFile, { force: true });
    }

    // radius=0 returns exact target line only; Windows file:///C:/ stack frame parses cleanly
    const singleLine = extractBoundedLineWindow('lru.js', 1, { projectPath: tmpDir, radius: 0 });
    assert.ok(singleLine);
    assert.equal(singleLine.startLine, 1);
    assert.equal(singleLine.endLine, 1);

    const winErrors = KruschTestRunner.parseErrors(
      'AssertionError: expected 1 received 2\n    at fn (file:///C:/repo/src/calc.js:42:9)',
      ''
    );
    assert.equal(winErrors[0].file, 'C:/repo/src/calc.js');
    assert.equal(winErrors[0].line, 42);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('formatFirstMismatchFeedback: prefers staged diff content over disk, highlights target line, and suppresses downstream cascade', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kch-af-fmt-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'lru.js'),
      ['// disk version', 'line2', 'line3', 'line4', 'line5', 'line6', 'line7', 'const diskBug = true;', 'line9'].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'dev.test.mjs'),
      Array.from({ length: 40 }, (_, idx) => `// test line ${idx + 1}`).join('\n'),
      'utf8'
    );

    const stagedContent = [
      'export class LRUCache {',
      '  constructor() {',
      '    this.liveBytes = 0;',
      '  }',
      '  set(key, valBytes) {',
      '    // BUG: forgot to subtract old byte size on overwrite',
      '    this.liveBytes += valBytes;',
      '    if (this.liveBytes < 0) throw new Error("bad");',
      '    return this.liveBytes;',
      '  }',
      '}'
    ].join('\n');

    const report = formatFirstMismatchFeedback(
      { stdout: SAMPLE_TAP_OUTPUT, stderr: '', exitCode: 1 },
      {
        projectPath: tmpDir,
        stagedDiffs: [{ file_path: 'lru.js', staged_content: stagedContent }],
        contextRadius: 2
      }
    );

    assert.equal(report.hasStructuredMismatch, true);
    assert.equal(report.totalFailures, 2);
    assert.equal(report.suppressedCascadeCount, 1);
    assert.equal(report.firstMismatch.step, 5);
    assert.equal(report.firstMismatch.stateField, 'liveBytes');
    assert.equal(report.firstMismatch.file, 'lru.js');
    assert.equal(report.firstMismatch.line, 8);
    assert.match(report.formattedOutput, /\[FIRST_STATE_MISMATCH — EARLIEST DIVERGENCE\]/);
    assert.match(report.formattedOutput, /step=5 \| field=liveBytes/);
    assert.match(report.formattedOutput, /expected=80 vs actual=120 \(strictEqual\)/);
    assert.match(report.formattedOutput, />\s+8 \|     if \(this\.liveBytes < 0\)/);
    assert.match(report.formattedOutput, /1 downstream failure\(s\) omitted/);
    assert.doesNotMatch(report.formattedOutput, /field=order downstream cascade mismatch/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('formatOutputOnlyFeedback: strips step-level assertions, line numbers, and expected/actual state values', () => {
  assert.equal(VERIFICATION_FEEDBACK_MODES.OUTPUT_ONLY, 'output_only');
  const out = formatOutputOnlyFeedback({ stdout: SAMPLE_TAP_OUTPUT, stderr: '', exitCode: 1 });
  assert.match(out, /Verification FAILED \(tests=4, pass=1, fail=3\)/);
  assert.doesNotMatch(out, /STEP 5/);
  assert.doesNotMatch(out, /liveBytes/);
  assert.doesNotMatch(out, /lru\.js/);
});

test('KruschVerificationContract.checkStrictCommand & KruschStateMachine: blocks node -e VERIFY->APPROVAL_GATE bypass when verificationCommand / strictCommandOnly is configured', async () => {
  process.env.KRUSCH_EPHEMERAL = '1';
  const { KruschVerificationContract } = await import('../../src/verify/contract.js');
  const { KruschStateMachine } = await import('../../src/workflow/state-machine.js');
  const { MockModelAdapter } = await import('../../src/models/providers/mock.js');

  const rejected = KruschVerificationContract.checkStrictCommand('node -e "console.log(1)"', {
    allowedCommand: 'node --test dev.test.mjs',
    strictCommandOnly: true
  });
  assert.equal(rejected.allowed, false);
  assert.match(rejected.reason, /Strict verification contract active/);

  const allowed = KruschVerificationContract.checkStrictCommand('node --test dev.test.mjs', {
    allowedCommand: 'node --test dev.test.mjs',
    strictCommandOnly: true
  });
  assert.equal(allowed.allowed, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kch-verify-bypass-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'bypass-test', type: 'module' }), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'mod.js'), 'export const val = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'dev.test.mjs'),
      'import test from "node:test"; import assert from "node:assert/strict"; import { val } from "./mod.js"; test("val===2", () => assert.equal(val, 2));\n',
      'utf8'
    );

    const mock = new MockModelAdapter();
    mock.setNextResponse({
      text: 'Plan',
      toolCalls: [
        { id: 'c1', name: 'read_file', args: { path: 'mod.js' } },
        { id: 'c2', name: 'finish_plan', args: { planSummary: 'done' } }
      ]
    });
    mock.setNextResponse({
      text: 'Stage broken fix',
      toolCalls: [
        { id: 'c3', name: 'stage_diff', args: { path: 'mod.js', content: 'export const val = 99;\n' } },
        { id: 'c4', name: 'request_verification', args: {} }
      ]
    });
    // Attempt bypass via exploratory node -e exiting 0 while authoritative verificationCommand is node --test dev.test.mjs
    mock.setNextResponse({
      text: 'Try bypass with node -e',
      toolCalls: [{ id: 'c5', name: 'run_command', args: { command: 'node -e "process.exit(0)"' } }]
    });

    const sm = new KruschStateMachine({ autoApprove: true, useMock: true, mockAdapter: mock });
    const res = await sm.runTask({
      goal: 'Make val equal 2',
      projectPath: tmpDir,
      maxTurns: 3,
      verificationCommand: 'node --test dev.test.mjs'
    });

    assert.notEqual(res.status, 'COMMITTED', 'Exploratory node -e exit 0 must NOT unlock APPROVAL_GATE/COMMITTED');
    assert.equal(fs.readFileSync(path.join(tmpDir, 'mod.js'), 'utf8'), 'export const val = 1;\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
