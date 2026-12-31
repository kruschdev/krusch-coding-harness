import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

function cleanStackFilePath(rawPath = '') {
  if (!rawPath || typeof rawPath !== 'string') return null;
  let trimmed = rawPath.trim().replace(/^['"(]+|['"),]+$/g, '');
  if (!trimmed || trimmed.startsWith('node:') || trimmed.startsWith('internal/')) {
    return null;
  }
  if (trimmed.startsWith('file://')) {
    if (/^file:\/\/\/[A-Za-z]:\//.test(trimmed)) {
      trimmed = decodeURIComponent(trimmed.slice('file:///'.length));
    } else {
      try {
        trimmed = fileURLToPath(trimmed);
      } catch (_) {
        trimmed = trimmed.replace(/^file:\/\//, '');
      }
    }
  }
  return trimmed || null;
}

function parseStackLocation(text = '') {
  if (!text || typeof text !== 'string') return null;
  const match = text.match(
    /((?:file:\/\/\/?[A-Za-z]:[^\s)'":]+|file:\/\/[^\s)'":]+|(?:[A-Za-z]:[\\/])?[a-zA-Z0-9_\-\./\\]+\.[a-zA-Z0-9]+)):(\d+)(?::(\d+))?/
  );
  if (!match) return null;
  const cleanedFile = cleanStackFilePath(match[1]);
  if (!cleanedFile) return null;
  return {
    file: cleanedFile,
    line: parseInt(match[2], 10),
    column: match[3] ? parseInt(match[3], 10) : null
  };
}

function isLikelyTestFile(filePath = '') {
  if (!filePath) return false;
  return /(?:^|[\/\\])(?:test|tests|__tests__|\.hidden_tests)(?:[\/\\]|$)|\.(?:test|spec)\.[a-zA-Z0-9]+$|(?:^|[\/\\])test_[^\/\\]+\.[a-zA-Z0-9]+$/i.test(filePath);
}

function extractStepAndFieldMetadata(text = '') {
  if (!text || typeof text !== 'string') {
    return { step: null, stateField: null };
  }
  const stepMatch =
    text.match(/\[\s*(?:STEP|CYCLE|TURN|OP)\s*#?\s*(\d+)\s*\]/i) ||
    text.match(/\b(?:step|cycle|turn|tick|op_index)\s*[=#:]\s*(\d+)\b/i) ||
    text.match(/\b(?:at\s+|on\s+)(?:step|cycle|turn)\s+#?(\d+)\b/i);
  const fieldMatch =
    text.match(/\bfield\s*[=:]\s*([a-zA-Z0-9_.\[\]]+)/i) ||
    text.match(/\bstate\.([a-zA-Z0-9_.\[\]]+)/);

  return {
    step: stepMatch ? parseInt(stepMatch[1], 10) : null,
    stateField: fieldMatch ? fieldMatch[1] : null
  };
}

function parseNodeTapYamlFailures(lines = []) {
  const tapErrors = [];
  for (let i = 0; i < lines.length; i++) {
    const headerMatch = lines[i].match(/^\s*not ok\s+(\d+)\s*(?:-\s*(.+))?$/);
    if (!headerMatch) continue;

    const headerIdx = i;
    const tapIndex = parseInt(headerMatch[1], 10);
    const subtest = headerMatch[2] ? headerMatch[2].trim() : null;

    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    if (j >= lines.length || !/^\s*---\s*$/.test(lines[j])) {
      continue;
    }

    const blockIndentMatch = lines[j].match(/^(\s*)---/);
    const baseIndent = blockIndentMatch ? blockIndentMatch[1].length : 2;
    const blockLines = [];
    j++;
    while (j < lines.length) {
      if (new RegExp(`^\\s{0,${baseIndent}}\\.\\.\\.\\s*$`).test(lines[j])) {
        break;
      }
      blockLines.push(lines[j]);
      j++;
    }
    i = j;

    const rawYaml = blockLines.join('\n');
    const failureTypeMatch = rawYaml.match(/^\s*failureType:\s*['"]?([^'"\n]+)['"]?/m);
    const failureType = failureTypeMatch ? failureTypeMatch[1].trim() : null;
    if (failureType === 'subtestsFailed') {
      continue;
    }

    const nameMatch = rawYaml.match(/^\s*name:\s*['"]?([^'"\n]+)['"]?/m);
    const codeMatch = rawYaml.match(/^\s*code:\s*['"]?([^'"\n]+)['"]?/m);
    const operatorMatch = rawYaml.match(/^\s*operator:\s*['"]?([^'"\n]+)['"]?/m);
    const locationMatch = rawYaml.match(/^\s*location:\s*['"]?([^'"\n]+)['"]?/m);

    const readYamlValue = (key) => {
      const idx = blockLines.findIndex((l) => new RegExp(`^\\s*${key}:(?:\\s|$)`).test(l));
      if (idx === -1) return null;
      const line = blockLines[idx];
      const keyIndent = line.match(/^(\s*)/)[1].length;
      const inlineRest = line.replace(new RegExp(`^\\s*${key}:\\s*`), '').trim();
      if (inlineRest && !/^\|[-+]?$|^>[-+]?$/.test(inlineRest)) {
        return inlineRest;
      }
      const sub = [];
      for (let k = idx + 1; k < blockLines.length; k++) {
        const ln = blockLines[k];
        if (!ln.trim()) continue;
        const ind = ln.match(/^(\s*)/)[1].length;
        if (ind <= keyIndent) break;
        sub.push(ln.trim());
        if (sub.length >= 6) break;
      }
      return sub.length > 0 ? `{ ${sub.join(', ')} }` : null;
    };

    const expectedValText = readYamlValue('expected');
    const actualValText = readYamlValue('actual');

    let errorBlockText = '';
    const errScalar = rawYaml.match(/^\s*error:\s*['"]([^'"]+)['"]\s*$/m);
    if (errScalar) {
      errorBlockText = errScalar[1].trim();
    } else {
      const errBlockIdx = blockLines.findIndex((l) => /^\s*error:\s*\|[-+]?\s*$/.test(l));
      if (errBlockIdx !== -1) {
        const errIndent = blockLines[errBlockIdx].match(/^(\s*)/)[1].length;
        const collected = [];
        for (let k = errBlockIdx + 1; k < blockLines.length; k++) {
          const ln = blockLines[k];
          if (ln.trim() !== '' && ln.match(/^(\s*)/)[1].length <= errIndent) break;
          collected.push(ln.trim());
        }
        errorBlockText = collected.filter(Boolean).join(' | ');
      }
    }

    const stackFrames = [];
    const stackIdx = blockLines.findIndex((l) => /^\s*stack:\s*\|[-+]?\s*$/.test(l));
    if (stackIdx !== -1) {
      const stackIndent = blockLines[stackIdx].match(/^(\s*)/)[1].length;
      for (let k = stackIdx + 1; k < blockLines.length; k++) {
        const ln = blockLines[k];
        if (ln.trim() !== '' && ln.match(/^(\s*)/)[1].length <= stackIndent) break;
        const loc = parseStackLocation(ln);
        if (loc) stackFrames.push(loc);
      }
    }

    const locFallback = locationMatch ? parseStackLocation(locationMatch[1]) : null;
    const sourceFrame = stackFrames.find((f) => !isLikelyTestFile(f.file)) || null;
    const testFrame = stackFrames.find((f) => isLikelyTestFile(f.file)) || stackFrames[0] || locFallback;
    const primaryFrame = sourceFrame || testFrame || locFallback;

    const expected = expectedValText;
    const actual = actualValText;
    const operator = operatorMatch ? operatorMatch[1].trim() : null;
    const errorType =
      (nameMatch && nameMatch[1].trim()) ||
      (codeMatch && codeMatch[1].trim() === 'ERR_ASSERTION' ? 'AssertionError' : null) ||
      'AssertionError';

    const messageParts = [];
    if (subtest) messageParts.push(`[${subtest}]`);
    if (errorBlockText) {
      messageParts.push(errorBlockText);
    } else if (expected !== null || actual !== null) {
      messageParts.push(`expected ${expected ?? '?'}, actual ${actual ?? '?'}${operator ? ` (${operator})` : ''}`);
    } else {
      messageParts.push(failureType || 'Test assertion failed');
    }

    const combinedText = `${subtest || ''} ${errorBlockText}`;
    const { step, stateField } = extractStepAndFieldMetadata(combinedText);

    tapErrors.push({
      _sourceLineOffset: headerIdx,
      index: tapIndex,
      type: errorType,
      subtest,
      step,
      stateField,
      operator,
      expected,
      actual,
      message: messageParts.join(' ').trim(),
      file: primaryFrame ? primaryFrame.file : null,
      line: primaryFrame ? primaryFrame.line : null,
      column: primaryFrame ? primaryFrame.column : null,
      sourceFile: sourceFrame ? sourceFrame.file : null,
      sourceLine: sourceFrame ? sourceFrame.line : null,
      testFile: testFrame ? testFrame.file : null,
      testLine: testFrame ? testFrame.line : null
    });
  }
  return tapErrors;
}

export class KruschTestRunner {
  /**
   * Detect the ground-truth test command for a project repository.
   */
  static detectTestCommand(projectPath = process.cwd(), options = {}) {
    // 0. Explicit option or environment override takes top precedence
    if (options.verificationCommand) {
      return options.verificationCommand;
    }
    if (process.env.KRUSCH_TEST_COMMAND) {
      return process.env.KRUSCH_TEST_COMMAND;
    }

    // 1. Node.js (package.json scripts.test)
    const pkgPath = path.join(projectPath, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
        // If testing against the krusch harness repo itself, default to the fast unit suite
        // to avoid infinite recursion or running long-running database integration tests
        if (pkg.name === 'krusch-coding-harness' || pkg.name === 'krusch') {
          return 'npm run test:unit';
        }
        if (pkg.scripts && pkg.scripts.test) {
          const testScript = pkg.scripts.test.trim();
          if (!testScript.includes('no test specified')) {
            return 'npm test';
          }
        }
      } catch (_) {}
    }

    // 2. Explicit Rust (Cargo.toml)
    if (fs.existsSync(path.join(projectPath, 'Cargo.toml'))) {
      return 'cargo test';
    }

    // 3. Explicit Go (go.mod)
    if (fs.existsSync(path.join(projectPath, 'go.mod'))) {
      return 'go test ./...';
    }

    // 4. Explicit Python manifests (pytest.ini, pyproject.toml, setup.py)
    if (
      fs.existsSync(path.join(projectPath, 'pytest.ini')) ||
      fs.existsSync(path.join(projectPath, 'pyproject.toml')) ||
      fs.existsSync(path.join(projectPath, 'setup.py'))
    ) {
      return 'pytest';
    }

    // 5. Generic tests/ directory heuristic
    if (fs.existsSync(path.join(projectPath, 'tests'))) {
      return 'pytest';
    }

    // 6. Makefile
    if (fs.existsSync(path.join(projectPath, 'Makefile'))) {
      return 'make test';
    }

    return null;
  }

  /**
   * Parse stdout and stderr to extract structured error diagnostics in execution order.
   */
  static parseErrors(stdout = '', stderr = '', options = {}) {
    const maxErrors = Number.isInteger(options.maxErrors) && options.maxErrors > 0 ? options.maxErrors : 10;
    const combined = `${stdout}\n${stderr}`;
    const lines = combined.split('\n');

    // 1. Prefer structured Node `node --test` TAP YAML blocks when present, preserving chronological order
    const tapErrors = parseNodeTapYamlFailures(lines);

    const collectedErrors = [...tapErrors];

    // Build line-range mask for TAP YAML blocks so generic line scanning does not duplicate YAML internals
    const tapLineMask = new Set();
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*not ok\s+\d+/.test(lines[i])) {
        tapLineMask.add(i);
        let j = i + 1;
        while (j < lines.length && lines[j].trim() === '') j++;
        if (j < lines.length && /^\s*---\s*$/.test(lines[j])) {
          const indent = lines[j].match(/^(\s*)---/)[1].length;
          for (let k = j; k < lines.length; k++) {
            tapLineMask.add(k);
            if (new RegExp(`^\\s{0,${indent}}\\.\\.\\.\\s*$`).test(lines[k])) {
              i = k;
              break;
            }
          }
        }
      }
    }

    const assertionRegex = /(AssertionError(?:\s*\[[^\]]+\])?:?\s*.*|Assertion failed.*|expected .+ received .+|E\s+AssertionError:.*|E\s+assert\s+.+)/i;
    const syntaxRegex = /(SyntaxError|ReferenceError|TypeError|RangeError|URIError|Error):\s*(.+)/i;

    const claimedFrameLines = new Set();

    for (let i = 0; i < lines.length; i++) {
      if (tapLineMask.has(i)) continue;
      const line = lines[i];
      if (!line || !line.trim()) continue;

      const isDiagnosticBoundary = (idx) => {
        if (tapLineMask.has(idx)) return true;
        const candidate = lines[idx];
        if (!candidate || !candidate.trim()) return false;
        return assertionRegex.test(candidate) || syntaxRegex.test(candidate);
      };

      const collectNearbyFrames = (startIdx) => {
        const forwardFrames = [];
        for (let k = startIdx + 1; k <= Math.min(lines.length - 1, startIdx + 8); k++) {
          if (isDiagnosticBoundary(k)) break;
          const loc = parseStackLocation(lines[k]);
          if (loc) {
            forwardFrames.push(loc);
            claimedFrameLines.add(k);
          }
        }
        let frames = forwardFrames;
        if (frames.length === 0) {
          const backwardFrames = [];
          for (let k = startIdx - 1; k >= Math.max(0, startIdx - 2); k--) {
            if (isDiagnosticBoundary(k) || claimedFrameLines.has(k)) break;
            const loc = parseStackLocation(lines[k]);
            if (loc) {
              backwardFrames.unshift(loc);
              claimedFrameLines.add(k);
            }
          }
          frames = backwardFrames;
        }
        const sourceFrame = frames.find((f) => !isLikelyTestFile(f.file)) || null;
        const testFrame = frames.find((f) => isLikelyTestFile(f.file)) || null;
        const primary = sourceFrame || testFrame || frames[0] || null;
        return { primary, sourceFrame, testFrame };
      };

      const assertMatch = line.match(assertionRegex);
      if (assertMatch) {
        const detailLines = [line.trim().replace(/^E\s+/, '')];
        for (let k = i + 1; k <= Math.min(lines.length - 1, i + 4); k++) {
          const nextTrim = lines[k].trim();
          if (!nextTrim) continue;
          if (/^at\s+/.test(nextTrim) || parseStackLocation(nextTrim)) break;
          if (/!==|===|expected|actual|received|\+ actual|- expected|^E\s+/i.test(nextTrim)) {
            detailLines.push(nextTrim.replace(/^E\s+/, ''));
          }
        }
        const { primary, sourceFrame, testFrame } = collectNearbyFrames(i);
        const message = detailLines.join(' | ');
        const { step, stateField } = extractStepAndFieldMetadata(message);
        collectedErrors.push({
          _sourceLineOffset: i,
          type: 'AssertionError',
          step,
          stateField,
          message,
          file: primary ? primary.file : null,
          line: primary ? primary.line : null,
          column: primary ? primary.column : null,
          sourceFile: sourceFrame ? sourceFrame.file : null,
          sourceLine: sourceFrame ? sourceFrame.line : null,
          testFile: testFrame ? testFrame.file : null,
          testLine: testFrame ? testFrame.line : null
        });
        continue;
      }

      const syntaxMatch = line.match(syntaxRegex);
      if (syntaxMatch) {
        const errType = syntaxMatch[1];
        const errMsg = syntaxMatch[2].trim();
        if (/^['"]?test failed['"]?$/i.test(errMsg)) continue;
        const { primary, sourceFrame, testFrame } = collectNearbyFrames(i);
        const { step, stateField } = extractStepAndFieldMetadata(errMsg);
        collectedErrors.push({
          _sourceLineOffset: i,
          type: errType,
          step,
          stateField,
          message: errMsg,
          file: primary ? primary.file : null,
          line: primary ? primary.line : null,
          column: primary ? primary.column : null,
          sourceFile: sourceFrame ? sourceFrame.file : null,
          sourceLine: sourceFrame ? sourceFrame.line : null,
          testFile: testFrame ? testFrame.file : null,
          testLine: testFrame ? testFrame.line : null
        });
      }
    }

    collectedErrors.sort((a, b) => (a._sourceLineOffset ?? 0) - (b._sourceLineOffset ?? 0));
    const seenKeys = new Set();
    const dedupedErrors = [];
    for (const err of collectedErrors) {
      const normalizedMessage = String(err.message || '').replace(/\s+/g, ' ').trim();
      const key = [
        err.type || '',
        err.file || '',
        err.line ?? '',
        err.column ?? '',
        err.operator || '',
        err.expected ?? '',
        err.actual ?? '',
        normalizedMessage
      ].join('|');
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const { _sourceLineOffset, ...cleanErr } = err;
      dedupedErrors.push(cleanErr);
      if (dedupedErrors.length >= maxErrors) break;
    }
    return dedupedErrors;
  }

  /**
   * Run a test or lint command and capture structured ground truth.
   */
  static async runCommand(command, cwd = process.cwd(), options = {}) {
    const timeoutMs = typeof options === 'number' ? options : (options.timeoutMs || 60000);
    const retryFlakes = typeof options === 'object' ? (options.retryFlakes || 0) : 0;

    const executeOnce = () => new Promise((resolve) => {
      const startTime = Date.now();
      const argv = [];
      const tokenRe = /"([^"]*)"|'([^']*)'|(\S+)/g;
      let match;
      while ((match = tokenRe.exec(String(command || ''))) !== null) {
        argv.push(match[1] ?? match[2] ?? match[3]);
      }
      const bin = argv[0] || 'true';
      const scrubbedEnv = {
        CI: 'true',
        FORCE_COLOR: '0',
        NODE_ENV: 'test',
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        HOME: process.env.HOME || '/tmp',
        TMPDIR: process.env.TMPDIR || '/tmp'
      };
      const proc = spawn(bin, argv.slice(1), {
        cwd,
        shell: false,
        detached: true,
        env: scrubbedEnv
      });

      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          process.kill(-proc.pid, 'SIGKILL');
        } catch (_) {
          try { proc.kill('SIGKILL'); } catch (_) {}
        }
        resolve({
          command,
          exitCode: -1,
          stdout: stdout.trim(),
          stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms.`.trim(),
          passed: false,
          durationMs: Date.now() - startTime
        });
      }, timeoutMs);

      proc.stdout.on('data', (data) => {
        stdout += data.toString();
      });

      proc.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      proc.on('close', (exitCode) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        const passed = exitCode === 0;
        resolve({
          command,
          exitCode: exitCode ?? -1,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
          passed,
          durationMs: Date.now() - startTime
        });
      });

      proc.on('error', (err) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve({
          command,
          exitCode: -1,
          stdout,
          stderr: err.message,
          passed: false,
          durationMs: Date.now() - startTime
        });
      });
    });

    let result = await executeOnce();

    // Flake retry if configured
    if (!result.passed && retryFlakes > 0) {
      const retryResult = await executeOnce();
      if (retryResult.passed) {
        result = retryResult;
        result.retried = true;
      }
    }

    result.extractedErrors = KruschTestRunner.parseErrors(result.stdout, result.stderr);
    return result;
  }
}
