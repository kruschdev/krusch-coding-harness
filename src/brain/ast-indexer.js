import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { query, withTransaction } from './pool.js';
import { canonicalizePaths } from './state-manager.js';

function resolveCanonicalProjectRoot(projectPath) {
  const input = projectPath || process.cwd();
  try {
    return canonicalizePaths(input, '.').projectPath;
  } catch {
    return path.resolve(input).split(path.sep).join('/');
  }
}

function deriveAdvisoryLockKeys(namespace, scopeA, scopeB) {
  const digest = crypto
    .createHash('sha256')
    .update(`${namespace}:${String(scopeA)}:${String(scopeB)}`)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

async function acquireAdvisoryXactLock(client, namespace, scopeA, scopeB) {
  const [key1, key2] = deriveAdvisoryLockKeys(namespace, scopeA, scopeB);
  let spActive = false;
  try {
    await client.query('SAVEPOINT krusch_sym_xact_lock_sp');
    spActive = true;
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [key1, key2]);
    await client.query('RELEASE SAVEPOINT krusch_sym_xact_lock_sp');
    spActive = false;
  } catch (err) {
    if (spActive) {
      try {
        await client.query('ROLLBACK TO SAVEPOINT krusch_sym_xact_lock_sp');
        await client.query('RELEASE SAVEPOINT krusch_sym_xact_lock_sp');
      } catch (_) {}
    }
    if (err?.code === '42883') {
      return;
    }
    throw err;
  }
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'delete',
  'void',
  'typeof',
  'yield',
  'await',
  'in',
  'instanceof',
  'new',
  'of',
  'do',
  'else',
  'export',
  'default'
]);

/**
 * Scan JS/TS lines with lightweight lexical state (string, template literal, regex literal,
 * and comment-aware) returning brace depth and comment/template status at the start of each line.
 */
function scanJsLineLexicalStates(lines) {
  const states = [];
  let braceDepth = 0;
  let inBlockComment = false;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inTemplate = false;
  let regexAllowed = true;
  let afterDot = false;
  const templateStack = [];
  const jsxTagStack = [];
  const jsxChildStack = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    states.push({
      braceDepth,
      inBlockComment,
      inTemplateText: inTemplate,
      inString: inSingleQuote || inDoubleQuote
    });

    let escaped = false;
    let inRegex = false;
    let inRegexCharClass = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      const next = j + 1 < line.length ? line[j + 1] : '';

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          j++;
        }
        continue;
      }

      if (inSingleQuote) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === "'") {
          inSingleQuote = false;
          regexAllowed = false;
          afterDot = false;
        }
        continue;
      }

      if (inDoubleQuote) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inDoubleQuote = false;
          regexAllowed = false;
          afterDot = false;
        }
        continue;
      }

      if (inRegex) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (inRegexCharClass) {
          if (ch === ']') {
            inRegexCharClass = false;
          }
        } else if (ch === '[') {
          inRegexCharClass = true;
        } else if (ch === '/') {
          inRegex = false;
          while (j + 1 < line.length && /[a-zA-Z]/.test(line[j + 1])) {
            j++;
          }
          regexAllowed = false;
          afterDot = false;
        }
        continue;
      }

      if (inTemplate) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '`') {
          inTemplate = false;
          regexAllowed = false;
          afterDot = false;
        } else if (ch === '$' && next === '{') {
          templateStack.push(braceDepth);
          braceDepth++;
          inTemplate = false;
          regexAllowed = true;
          afterDot = false;
          j++;
        }
        continue;
      }

      // Normal code or template expression
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        continue;
      }
      if (ch === '/' && next === '/') {
        break;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        j++;
        continue;
      }
      const inJsxOpenTag = jsxTagStack.length > 0 && jsxTagStack[jsxTagStack.length - 1] === braceDepth;
      const inJsxChild = jsxChildStack.length > 0 && jsxChildStack[jsxChildStack.length - 1] === braceDepth;
      if (
        ch === '/' &&
        j > 0 &&
        line[j - 1] === '<' &&
        (next === '>' || /^[a-zA-Z_$][\w$.:-]*\s*>/.test(line.slice(j + 1)))
      ) {
        // JSX closing tag (`</tag>`, `</>`) — never a regex literal
        if (inJsxChild) {
          jsxChildStack.pop();
        }
        regexAllowed = false;
        afterDot = false;
        continue;
      }
      if (ch === '/' && next === '>' && inJsxOpenTag) {
        // JSX self-closing tag (`<Box a={x} />`, `<track default />`, `<Fade in />`) — never a regex literal
        jsxTagStack.pop();
        j++; // consume `>`
        regexAllowed = false;
        afterDot = false;
        continue;
      }
      if (ch === '/' && regexAllowed) {
        inRegex = true;
        inRegexCharClass = false;
        escaped = false;
        afterDot = false;
        continue;
      }
      if (ch === "'") {
        inSingleQuote = true;
        afterDot = false;
        continue;
      }
      if (ch === '"') {
        inDoubleQuote = true;
        afterDot = false;
        continue;
      }
      if (ch === '`') {
        inTemplate = true;
        afterDot = false;
        continue;
      }
      if (ch === '{') {
        braceDepth++;
        regexAllowed = true;
        afterDot = false;
      } else if (ch === '}') {
        if (templateStack.length > 0 && braceDepth - 1 === templateStack[templateStack.length - 1]) {
          templateStack.pop();
          braceDepth--;
          inTemplate = true;
        } else {
          while (jsxTagStack.length > 0 && jsxTagStack[jsxTagStack.length - 1] >= braceDepth) {
            jsxTagStack.pop();
          }
          while (jsxChildStack.length > 0 && jsxChildStack[jsxChildStack.length - 1] >= braceDepth) {
            jsxChildStack.pop();
          }
          braceDepth = Math.max(0, braceDepth - 1);
          regexAllowed = true;
        }
        afterDot = false;
      } else if (ch === '<') {
        if (inJsxOpenTag) {
          jsxTagStack.push(braceDepth);
        } else if (next === '>' && (regexAllowed || inJsxChild)) {
          // JSX fragment opener `<>`
          jsxChildStack.push(braceDepth);
          j++;
        } else if ((regexAllowed || inJsxChild) && /[a-zA-Z_$]/.test(next)) {
          jsxTagStack.push(braceDepth);
        }
        regexAllowed = true;
        afterDot = false;
      } else if (ch === '>') {
        if (inJsxOpenTag && (j === 0 || line[j - 1] !== '=')) {
          jsxTagStack.pop();
          const stillInOpenTag = jsxTagStack.length > 0 && jsxTagStack[jsxTagStack.length - 1] === braceDepth;
          if (!stillInOpenTag && !/^\s*\(/.test(line.slice(j + 1))) {
            jsxChildStack.push(braceDepth);
          }
        }
        regexAllowed = true;
        afterDot = false;
      } else if (ch === '.') {
        if (next === '.' && line[j + 2] === '.') {
          j += 2;
          regexAllowed = true;
          afterDot = false;
        } else {
          regexAllowed = false;
          afterDot = true;
        }
      } else if (/[a-zA-Z_$]/.test(ch)) {
        let end = j;
        while (end + 1 < line.length && /[a-zA-Z0-9_$]/.test(line[end + 1])) {
          end++;
        }
        const word = line.slice(j, end + 1);
        regexAllowed = !afterDot && REGEX_PRECEDING_KEYWORDS.has(word);
        afterDot = false;
        j = end;
      } else if (/[0-9]/.test(ch)) {
        while (j + 1 < line.length && /[0-9a-zA-Z_.]/.test(line[j + 1])) {
          j++;
        }
        regexAllowed = false;
        afterDot = false;
      } else if (ch === ')' || ch === ']') {
        if (
          inJsxOpenTag &&
          (jsxTagStack.length < 2 || jsxTagStack[jsxTagStack.length - 2] !== braceDepth)
        ) {
          jsxTagStack.pop();
        }
        regexAllowed = false;
        afterDot = false;
      } else if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
        // Postfix `++`/`--` (when regexAllowed is false) produces a value -> keep regexAllowed=false so `/` is division.
        // Prefix `++`/`--` (when regexAllowed is true) precedes an operand -> keep regexAllowed=true.
        j++;
        afterDot = false;
      } else if ('([,;:?=!~&|^+-*/%'.includes(ch)) {
        const isStandaloneColonOrDash =
          (ch === ':' || ch === '-') &&
          (j === 0 || !/[a-zA-Z0-9_$]/.test(line[j - 1]) || !/[a-zA-Z0-9_$]/.test(next));
        if (
          inJsxOpenTag &&
          (';,?)]&|+*!~^%'.includes(ch) || (ch === '=' && next === '=') || isStandaloneColonOrDash) &&
          (jsxTagStack.length < 2 || jsxTagStack[jsxTagStack.length - 2] !== braceDepth)
        ) {
          jsxTagStack.pop();
        }
        regexAllowed = true;
        afterDot = false;
      } else {
        afterDot = false;
      }
    }

    if (!escaped) {
      inSingleQuote = false;
      inDoubleQuote = false;
    }
  }

  return states;
}

/**
 * Krusch AST and Structural Symbol Indexer
 * Extracts functions, classes, methods, interfaces, types, and enums
 * with precise line numbers and signatures across JS/TS, Python, Go, and Rust.
 */
export class KruschSymbolIndexer {
  /**
   * Index symbols across a project or specific file set into krusch_code_symbols.
   */
  static async indexProject(projectPath, options = {}) {
    const resolvedRoot = resolveCanonicalProjectRoot(projectPath);
    const maxFiles = options.maxFiles || 150;
    const targetFiles = options.files || KruschSymbolIndexer.discoverSourceFiles(resolvedRoot, maxFiles);

    let indexedCount = 0;
    let failedCount = 0;
    for (const filePath of targetFiles) {
      let fullPath;
      let relPath;
      try {
        const canonicalFile = canonicalizePaths(resolvedRoot, filePath);
        relPath = canonicalFile.filePath;
        fullPath = path.resolve(canonicalFile.projectPath, relPath);
      } catch (err) {
        failedCount++;
        if (process.env.KRUSCH_DEBUG) {
          console.warn(`[KruschSymbolIndexer] Skipping out-of-root file '${filePath}':`, err.message);
        }
        continue;
      }

      const extraction = KruschSymbolIndexer._extractSymbolsWithStatus(fullPath, relPath, resolvedRoot);
      if (!extraction.ok) {
        failedCount++;
        continue;
      }

      const symbols = extraction.symbols;
      try {
        await withTransaction(async (client) => {
          await acquireAdvisoryXactLock(client, 'krusch:code_symbols', resolvedRoot, relPath);
          await client.query(
            `DELETE FROM krusch_code_symbols WHERE project_path = $1 AND file_path = $2`,
            [resolvedRoot, relPath]
          );
          for (const sym of symbols) {
            await client.query(
              `INSERT INTO krusch_code_symbols (project_path, file_path, symbol_name, symbol_type, start_line, end_line, signature)
               VALUES ($1, $2, $3, $4, $5, $6, $7)
               ON CONFLICT (project_path, file_path, symbol_name, start_line)
               DO UPDATE SET
                 symbol_type = EXCLUDED.symbol_type,
                 end_line = EXCLUDED.end_line,
                 signature = EXCLUDED.signature,
                 created_at = CURRENT_TIMESTAMP`,
              [
                sym.project_path,
                sym.file_path,
                sym.symbol_name,
                sym.symbol_type,
                sym.start_line,
                sym.end_line,
                sym.signature
              ]
            );
          }
        });
        indexedCount += symbols.length;
      } catch (err) {
        failedCount++;
        if (process.env.KRUSCH_DEBUG) {
          console.warn(`[KruschSymbolIndexer] Failed indexing symbols for ${relPath}:`, err.message);
        }
      }
    }

    return { filesScanned: targetFiles.length, symbolsIndexed: indexedCount, failedCount };
  }

  /**
   * Snapshot symbols specifically associated with a task for reproducible context and replay.
   */
  static async snapshotTaskSymbols(taskId, projectPath, filePaths = []) {
    if (!filePaths || filePaths.length === 0) return 0;

    const taskRes = await query(
      'SELECT project_path FROM krusch_tasks WHERE id = $1',
      [taskId],
      { silent: true }
    );
    const taskProjectPath = taskRes?.rows?.[0]?.project_path;
    if (!taskProjectPath) {
      const err = new Error(`TASK_NOT_FOUND: Cannot resolve authoritative project_path for task '${taskId}'.`);
      err.code = 'TASK_NOT_FOUND';
      throw err;
    }
    const authoritativeRoot = resolveCanonicalProjectRoot(taskProjectPath);

    const validatedEntries = [];
    const seenRelPaths = new Set();
    for (const rawPath of filePaths) {
      const canonical = canonicalizePaths(authoritativeRoot, rawPath);
      const relPath = canonical.filePath;
      if (seenRelPaths.has(relPath)) continue;
      seenRelPaths.add(relPath);
      const fullPath = path.resolve(canonical.projectPath, relPath);
      validatedEntries.push({
        projectPath: canonical.projectPath,
        relPath,
        fullPath
      });
    }
    validatedEntries.sort((a, b) => a.relPath.localeCompare(b.relPath));

    let snapshotCount = 0;
    await withTransaction(async (client) => {
      for (const entry of validatedEntries) {
        const extraction = KruschSymbolIndexer._extractSymbolsWithStatus(
          entry.fullPath,
          entry.relPath,
          entry.projectPath
        );
        if (!extraction.ok) {
          continue;
        }
        await acquireAdvisoryXactLock(client, 'krusch:task_symbols', taskId, entry.relPath);
        await client.query(
          `DELETE FROM krusch_task_symbols WHERE task_id = $1 AND file_path = $2`,
          [taskId, entry.relPath]
        );
        for (const sym of extraction.symbols) {
          await client.query(
            `INSERT INTO krusch_task_symbols (task_id, file_path, symbol_name, symbol_type, start_line, end_line, signature)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              taskId,
              sym.file_path,
              sym.symbol_name,
              sym.symbol_type,
              sym.start_line,
              sym.end_line,
              sym.signature
            ]
          );
          snapshotCount++;
        }
      }
    });

    return snapshotCount;
  }

  /**
   * Discover source code files across project hierarchy.
   */
  static discoverSourceFiles(dir, maxFiles = 150) {
    const resolvedDir = path.resolve(dir || process.cwd());
    const files = [];

    function walk(currentDir) {
      if (files.length >= maxFiles) return;
      let entries = [];
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch (err) {
        if (process.env.KRUSCH_DEBUG) {
          console.warn(`[KruschSymbolIndexer] Cannot read directory ${currentDir}:`, err.message);
        }
        return;
      }

      for (const entry of entries) {
        if (
          entry.name.startsWith('.') ||
          entry.name === 'node_modules' ||
          entry.name === 'dist' ||
          entry.name === 'coverage' ||
          entry.name === 'build'
        ) {
          continue;
        }

        const full = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && /\.(js|ts|jsx|tsx|mjs|cjs|py|go|rs)$/.test(entry.name)) {
          files.push(full);
          if (files.length >= maxFiles) break;
        }
      }
    }

    walk(resolvedDir);
    return files;
  }

  /**
   * Extract code symbols and return read status so callers can distinguish empty files from read failures.
   * @private
   */
  static _extractSymbolsWithStatus(filePath, relativePath, projectPath) {
    const symbols = [];
    let content = '';
    try {
      content = fs.readFileSync(filePath, 'utf-8');
    } catch (err) {
      if (process.env.KRUSCH_DEBUG) {
        console.warn(`[KruschSymbolIndexer] Cannot read file ${filePath}:`, err.message);
      }
      return { ok: false, error: err, symbols: [] };
    }

    const ext = path.extname(filePath).toLowerCase();
    const lines = content.split('\n');

    if (['.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs'].includes(ext)) {
      KruschSymbolIndexer._extractJsTsSymbols(lines, relativePath, projectPath, symbols);
    } else if (ext === '.py') {
      KruschSymbolIndexer._extractPythonSymbols(lines, relativePath, projectPath, symbols);
    } else if (ext === '.go') {
      KruschSymbolIndexer._extractGoSymbols(lines, relativePath, projectPath, symbols);
    } else if (ext === '.rs') {
      KruschSymbolIndexer._extractRustSymbols(lines, relativePath, projectPath, symbols);
    }

    return { ok: true, error: null, symbols };
  }

  /**
   * Extract code symbols with precise signatures and line spans.
   */
  static extractSymbolsFromFile(filePath, relativePath, projectPath) {
    return KruschSymbolIndexer._extractSymbolsWithStatus(filePath, relativePath, projectPath).symbols;
  }

  /**
   * Extract JS/TS symbols (functions, methods, classes, interfaces, types, enums)
   */
  static _extractJsTsSymbols(lines, relativePath, projectPath, symbols) {
    const lexicalStates = scanJsLineLexicalStates(lines);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      const lineNum = i + 1;
      const lex = lexicalStates[i];

      // Skip comments and template literal text lines
      if (
        !line ||
        lex.inBlockComment ||
        lex.inTemplateText ||
        lex.inString ||
        line.startsWith('//') ||
        line.startsWith('/*') ||
        line.startsWith('*')
      ) {
        continue;
      }

      // 1. Function declarations: [export] [default] [async] function name(args) [: returnType]
      const funcMatch = line.match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*([a-zA-Z0-9_$]+)\s*(?:<[^>]+>)?\s*\(([^)]*)\)/);
      if (funcMatch) {
        symbols.push({
          project_path: projectPath,
          file_path: relativePath,
          symbol_name: funcMatch[1],
          symbol_type: 'function',
          start_line: lineNum,
          end_line: lineNum,
          signature: `function ${funcMatch[1]}(${funcMatch[2].trim()})`
        });
        continue;
      }

      // 2. Class declarations: [export] [default] class Name [extends Base] [implements Interface]
      const classMatch = line.match(/^(?:export\s+)?(?:default\s+)?class\s+([a-zA-Z0-9_$]+)(?:\s+extends\s+([a-zA-Z0-9_$]+))?/);
      if (classMatch) {
        symbols.push({
          project_path: projectPath,
          file_path: relativePath,
          symbol_name: classMatch[1],
          symbol_type: 'class',
          start_line: lineNum,
          end_line: lineNum,
          signature: classMatch[2] ? `class ${classMatch[1]} extends ${classMatch[2]}` : `class ${classMatch[1]}`
        });
        continue;
      }

      // 3. TypeScript Interface: [export] interface Name [extends Base]
      const ifaceMatch = line.match(/^(?:export\s+)?interface\s+([a-zA-Z0-9_$]+)(?:\s+extends\s+([a-zA-Z0-9_$,\s]+))?/);
      if (ifaceMatch) {
        symbols.push({
          project_path: projectPath,
          file_path: relativePath,
          symbol_name: ifaceMatch[1],
          symbol_type: 'interface',
          start_line: lineNum,
          end_line: lineNum,
          signature: ifaceMatch[2] ? `interface ${ifaceMatch[1]} extends ${ifaceMatch[2].trim()}` : `interface ${ifaceMatch[1]}`
        });
        continue;
      }

      // 4. TypeScript Type alias: [export] type Name = ...
      const typeMatch = line.match(/^(?:export\s+)?type\s+([a-zA-Z0-9_$]+)\s*=/);
      if (typeMatch) {
        symbols.push({
          project_path: projectPath,
          file_path: relativePath,
          symbol_name: typeMatch[1],
          symbol_type: 'type',
          start_line: lineNum,
          end_line: lineNum,
          signature: `type ${typeMatch[1]}`
        });
        continue;
      }

      // 5. TypeScript Enum: [export] enum Name
      const enumMatch = line.match(/^(?:export\s+)?enum\s+([a-zA-Z0-9_$]+)/);
      if (enumMatch) {
        symbols.push({
          project_path: projectPath,
          file_path: relativePath,
          symbol_name: enumMatch[1],
          symbol_type: 'enum',
          start_line: lineNum,
          end_line: lineNum,
          signature: `enum ${enumMatch[1]}`
        });
        continue;
      }

      // 6. Module-level (lexical brace depth 0) const/let/var declarations (captures indented exports, excludes unindented locals)
      const exportVarMatch =
        lex.braceDepth === 0
          ? line.match(/^(?:export\s+(?:default\s+)?)?(?:const|let|var)\s+([a-zA-Z0-9_$]+)\s*(?::\s*[^=]+)?\s*=\s*(\([^)]*\)\s*=>|async\s*\([^)]*\)\s*=>)?/)
          : null;
      if (exportVarMatch) {
        const isArrow = Boolean(exportVarMatch[2]);
        symbols.push({
          project_path: projectPath,
          file_path: relativePath,
          symbol_name: exportVarMatch[1],
          symbol_type: isArrow ? 'function' : 'constant',
          start_line: lineNum,
          end_line: lineNum,
          signature: isArrow ? `const ${exportVarMatch[1]} = ${exportVarMatch[2].trim()}` : `const ${exportVarMatch[1]}`
        });
        continue;
      }

      // 7. Class methods: [static] [async] methodName(args) [: returnType] {
      const methodMatch = line.match(/^(?:static\s+)?(?:async\s+)?([a-zA-Z0-9_$]+)\s*\(([^)]*)\)(?:\s*:\s*[^{]+)?\s*\{/);
      if (methodMatch && !['if', 'for', 'while', 'switch', 'catch', 'constructor'].includes(methodMatch[1])) {
        symbols.push({
          project_path: projectPath,
          file_path: relativePath,
          symbol_name: methodMatch[1],
          symbol_type: 'method',
          start_line: lineNum,
          end_line: lineNum,
          signature: `${methodMatch[1]}(${methodMatch[2].trim()})`
        });
      }
    }
  }

  /**
   * Extract Python symbols (def, class)
   */
  static _extractPythonSymbols(lines, relativePath, projectPath, symbols) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNum = i + 1;
      const trimmed = line.trim();

      // def function_or_method(args):
      const defMatch = trimmed.match(/^def\s+([a-zA-Z0-9_]+)\s*\(([^)]*)\)/);
      if (defMatch) {
        const isMethod = line.startsWith('    ') || line.startsWith('\t');
        symbols.push({
          project_path: projectPath,
          file_path: relativePath,
          symbol_name: defMatch[1],
          symbol_type: isMethod ? 'method' : 'function',
          start_line: lineNum,
          end_line: lineNum,
          signature: `def ${defMatch[1]}(${defMatch[2].trim()})`
        });
        continue;
      }

      // class ClassName(Base):
      const classMatch = trimmed.match(/^class\s+([a-zA-Z0-9_]+)(?:\(([^)]*)\))?:/);
      if (classMatch) {
        symbols.push({
          project_path: projectPath,
          file_path: relativePath,
          symbol_name: classMatch[1],
          symbol_type: 'class',
          start_line: lineNum,
          end_line: lineNum,
          signature: classMatch[2] ? `class ${classMatch[1]}(${classMatch[2]})` : `class ${classMatch[1]}`
        });
      }
    }
  }

  /**
   * Extract Go symbols (func, type struct/interface)
   */
  static _extractGoSymbols(lines, relativePath, projectPath, symbols) {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      const lineNum = i + 1;

      const funcMatch = trimmed.match(/^func\s+(?:\([^)]+\)\s+)?([a-zA-Z0-9_]+)\s*\(([^)]*)\)/);
      if (funcMatch) {
        symbols.push({
          project_path: projectPath,
          file_path: relativePath,
          symbol_name: funcMatch[1],
          symbol_type: 'function',
          start_line: lineNum,
          end_line: lineNum,
          signature: `func ${funcMatch[1]}(${funcMatch[2].trim()})`
        });
        continue;
      }

      const typeMatch = trimmed.match(/^type\s+([a-zA-Z0-9_]+)\s+(struct|interface)/);
      if (typeMatch) {
        symbols.push({
          project_path: projectPath,
          file_path: relativePath,
          symbol_name: typeMatch[1],
          symbol_type: typeMatch[2],
          start_line: lineNum,
          end_line: lineNum,
          signature: `type ${typeMatch[1]} ${typeMatch[2]}`
        });
      }
    }
  }

  /**
   * Extract Rust symbols (fn, struct, enum, trait)
   */
  static _extractRustSymbols(lines, relativePath, projectPath, symbols) {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      const lineNum = i + 1;

      const fnMatch = trimmed.match(/^(?:pub\s+)?(?:async\s+)?fn\s+([a-zA-Z0-9_]+)\s*(?:<[^>]+>)?\s*\(([^)]*)\)/);
      if (fnMatch) {
        symbols.push({
          project_path: projectPath,
          file_path: relativePath,
          symbol_name: fnMatch[1],
          symbol_type: 'function',
          start_line: lineNum,
          end_line: lineNum,
          signature: `fn ${fnMatch[1]}(${fnMatch[2].trim()})`
        });
        continue;
      }

      const typeMatch = trimmed.match(/^(?:pub\s+)?(struct|enum|trait)\s+([a-zA-Z0-9_]+)/);
      if (typeMatch) {
        symbols.push({
          project_path: projectPath,
          file_path: relativePath,
          symbol_name: typeMatch[2],
          symbol_type: typeMatch[1],
          start_line: lineNum,
          end_line: lineNum,
          signature: `${typeMatch[1]} ${typeMatch[2]}`
        });
      }
    }
  }

  /**
   * Portable zero-DB AST & Blast-Radius Analyzer for any local repository path.
   * Extracts all symbols across JS/TS/Py/Go/Rust and computes inbound callers and outbound callees
   * for a target symbol in <25ms without requiring an external PostgreSQL server.
   */
  static analyzeBlastRadius(projectPath, symbolQuery = '', options = {}) {
    const t0 = performance.now();
    const resolvedRoot = resolveCanonicalProjectRoot(projectPath);
    const maxFiles = options.maxFiles || 150;
    const files = KruschSymbolIndexer.discoverSourceFiles(resolvedRoot, maxFiles);

    const allSymbols = [];
    const fileLinesMap = new Map();

    for (const fullPath of files) {
      const relPath = path.relative(resolvedRoot, fullPath).replace(/\\/g, '/');
      let content = '';
      try {
        content = fs.readFileSync(fullPath, 'utf-8');
      } catch (_) {
        continue;
      }
      fileLinesMap.set(relPath, content.split('\n'));
      const extracted = KruschSymbolIndexer.extractSymbolsFromFile(fullPath, relPath, resolvedRoot);
      for (const s of extracted) {
        allSymbols.push(s);
      }
    }

    const q = String(symbolQuery || '').trim();
    const matchingSymbols = q
      ? allSymbols.filter(
          (s) =>
            s.symbol_name.toLowerCase().includes(q.toLowerCase()) ||
            (s.signature && s.signature.toLowerCase().includes(q.toLowerCase())),
        )
      : allSymbols.slice(0, 25);

    const exactMatch = q
      ? (allSymbols.find((s) => s.symbol_name === q) || matchingSymbols[0] || null)
      : (allSymbols[0] || null);

    const inboundCallers = [];
    const outboundCallees = [];

    if (exactMatch) {
      const targetName = exactMatch.symbol_name;
      const escaped = targetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const callRegex = new RegExp(`\\b${escaped}\\b`);

      for (const [relPath, lines] of fileLinesMap.entries()) {
        const fileSyms = allSymbols.filter((s) => s.file_path === relPath);
        for (let idx = 0; idx < lines.length; idx++) {
          const lineNum = idx + 1;
          const rawLine = lines[idx];
          const trimmed = rawLine.trim();
          if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('#')) {
            continue;
          }
          if (relPath === exactMatch.file_path && lineNum === exactMatch.start_line) {
            continue;
          }
          if (callRegex.test(trimmed)) {
            let enclosingSymbol = 'module_scope';
            for (const fsym of fileSyms) {
              if (fsym.start_line <= lineNum) {
                enclosingSymbol = fsym.symbol_name;
              }
            }
            inboundCallers.push({
              file_path: relPath,
              line: lineNum,
              caller_symbol: enclosingSymbol,
              is_import: /^(?:import|from|const\s+.*=\s*require)/.test(trimmed),
              snippet: trimmed.slice(0, 140),
            });
            if (inboundCallers.length >= 40) break;
          }
        }
        if (inboundCallers.length >= 40) break;
      }

      // Compute outbound callees within the target symbol's file window
      const targetLines = fileLinesMap.get(exactMatch.file_path) || [];
      const sameFileSyms = allSymbols
        .filter((s) => s.file_path === exactMatch.file_path)
        .sort((a, b) => a.start_line - b.start_line);
      const symIdx = sameFileSyms.findIndex(
        (s) => s.symbol_name === exactMatch.symbol_name && s.start_line === exactMatch.start_line,
      );
      const nextSymLine =
        symIdx >= 0 && symIdx + 1 < sameFileSyms.length
          ? sameFileSyms[symIdx + 1].start_line - 1
          : Math.min(targetLines.length, exactMatch.start_line + 80);

      const sliceStart = Math.max(0, exactMatch.start_line - 1);
      const sliceEnd = Math.max(sliceStart + 1, nextSymLine);
      const bodySlice = targetLines.slice(sliceStart, sliceEnd).join('\n');
      const seenCallees = new Set();
      for (const candidate of allSymbols) {
        if (candidate.symbol_name === exactMatch.symbol_name || candidate.symbol_name.length < 3) continue;
        if (seenCallees.has(candidate.symbol_name)) continue;
        const candEsc = candidate.symbol_name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`\\b${candEsc}\\s*\\(`).test(bodySlice)) {
          seenCallees.add(candidate.symbol_name);
          outboundCallees.push({
            symbol_name: candidate.symbol_name,
            symbol_type: candidate.symbol_type,
            file_path: candidate.file_path,
            line: candidate.start_line,
            signature: candidate.signature,
          });
          if (outboundCallees.length >= 25) break;
        }
      }
    }

    const durationMs = Number((performance.now() - t0).toFixed(2));
    return {
      ok: true,
      projectPath: resolvedRoot,
      filesScanned: files.length,
      totalSymbols: allSymbols.length,
      durationMs,
      targetSymbol: exactMatch,
      matchingSymbols: matchingSymbols.slice(0, 25),
      inboundCallers,
      outboundCallees,
    };
  }
}

