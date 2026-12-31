/**
 * Diff & Unified Patch Generator (Myers Algorithm)
 * Generates PR-ready unified diff patches fully compatible with `git apply`.
 */

const MAX_LCS_CELLS = 4_000_000;

export function computeLCS(aLines, bLines) {
  const nTotal = aLines.length;
  const mTotal = bLines.length;

  // Trim identical prefix and suffix first to avoid unnecessary O(n*m) work and memory
  let prefixLen = 0;
  const minLen = Math.min(nTotal, mTotal);
  while (prefixLen < minLen && aLines[prefixLen] === bLines[prefixLen]) {
    prefixLen++;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    aLines[nTotal - 1 - suffixLen] === bLines[mTotal - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const aMid = aLines.slice(prefixLen, nTotal - suffixLen);
  const bMid = bLines.slice(prefixLen, mTotal - suffixLen);
  const n = aMid.length;
  const m = bMid.length;

  const edits = [];
  for (let p = 0; p < prefixLen; p++) {
    edits.push({ type: 'equal', text: aLines[p] });
  }

  if (n > 0 || m > 0) {
    if (n === 0) {
      for (let j = 0; j < m; j++) {
        edits.push({ type: 'add', text: bMid[j] });
      }
    } else if (m === 0) {
      for (let i = 0; i < n; i++) {
        edits.push({ type: 'delete', text: aMid[i] });
      }
    } else if (n * m > MAX_LCS_CELLS) {
      // Guard against huge O(n*m) matrix allocations by emitting a deterministic middle replacement
      for (let i = 0; i < n; i++) {
        edits.push({ type: 'delete', text: aMid[i] });
      }
      for (let j = 0; j < m; j++) {
        edits.push({ type: 'add', text: bMid[j] });
      }
    } else {
      // Compute longest common subsequence matrix
      const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));

      for (let i = 0; i < n; i++) {
        for (let j = 0; j < m; j++) {
          if (aMid[i] === bMid[j]) {
            dp[i + 1][j + 1] = dp[i][j] + 1;
          } else {
            dp[i + 1][j + 1] = Math.max(dp[i + 1][j], dp[i][j + 1]);
          }
        }
      }

      // Backtrack to build diff edits
      const midEdits = [];
      let i = n;
      let j = m;

      while (i > 0 || j > 0) {
        if (i > 0 && j > 0 && aMid[i - 1] === bMid[j - 1]) {
          midEdits.push({ type: 'equal', text: aMid[i - 1] });
          i--;
          j--;
        } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
          midEdits.push({ type: 'add', text: bMid[j - 1] });
          j--;
        } else if (i > 0 && (j === 0 || dp[i][j - 1] < dp[i - 1][j])) {
          midEdits.push({ type: 'delete', text: aMid[i - 1] });
          i--;
        }
      }

      midEdits.reverse();
      for (const e of midEdits) {
        edits.push(e);
      }
    }
  }

  for (let s = nTotal - suffixLen; s < nTotal; s++) {
    edits.push({ type: 'equal', text: aLines[s] });
  }

  return edits;
}

export function generateUnifiedDiff(filePath, oldContent = '', newContent = '', contextLines = 3) {
  const oldMissing = oldContent === null || oldContent === undefined;
  const newMissing = newContent === null || newContent === undefined;

  // If both absent or strictly identical, return empty string
  if (oldMissing && newMissing) {
    return '';
  }
  if (!oldMissing && !newMissing && oldContent === newContent) {
    return '';
  }

  const isNewFile = oldMissing && !newMissing;
  const isDeletedFile = !oldMissing && newMissing;

  const rawOld = oldMissing ? '' : String(oldContent);
  const rawNew = newMissing ? '' : String(newContent);

  const aHasTrailingNewline = rawOld.length > 0 && rawOld.endsWith('\n');
  const bHasTrailingNewline = rawNew.length > 0 && rawNew.endsWith('\n');

  const aLines = rawOld.length > 0 ? (aHasTrailingNewline ? rawOld.slice(0, -1) : rawOld).split('\n') : [];
  const bLines = rawNew.length > 0 ? (bHasTrailingNewline ? rawNew.slice(0, -1) : rawNew).split('\n') : [];

  let patchHeader = `diff --git a/${filePath} b/${filePath}\n`;
  if (isNewFile) {
    patchHeader += `new file mode 100644\n--- /dev/null\n+++ b/${filePath}\n`;
  } else if (isDeletedFile) {
    patchHeader += `deleted file mode 100644\n--- a/${filePath}\n+++ /dev/null\n`;
  } else {
    patchHeader += `--- a/${filePath}\n+++ b/${filePath}\n`;
  }

  // Empty new/deleted file has valid file-mode header even with zero content lines
  if ((isNewFile && bLines.length === 0) || (isDeletedFile && aLines.length === 0)) {
    return patchHeader;
  }

  const rawEdits = computeLCS(aLines, bLines);

  // Annotate edits with 0-based line indexes in old/new buffers for EOF newline markers.
  // Split ANY equal edit whose EOF trailing-newline termination differs between old and new sides
  // so `\ No newline at end of file` never attaches to an equal line.
  let oldCursor = 0;
  let newCursor = 0;
  const annotated = [];
  for (const e of rawEdits) {
    if (e.type === 'equal') {
      const oldIdx = oldCursor++;
      const newIdx = newCursor++;
      const oldMissingNl = aLines.length > 0 && oldIdx === aLines.length - 1 && !aHasTrailingNewline;
      const newMissingNl = bLines.length > 0 && newIdx === bLines.length - 1 && !bHasTrailingNewline;
      if (!isNewFile && !isDeletedFile && oldMissingNl !== newMissingNl) {
        annotated.push({ type: 'delete', text: e.text, oldIdx, newIdx: null });
        annotated.push({ type: 'add', text: e.text, oldIdx: null, newIdx });
      } else {
        annotated.push({ ...e, oldIdx, newIdx });
      }
    } else if (e.type === 'delete') {
      annotated.push({ ...e, oldIdx: oldCursor++, newIdx: null });
    } else {
      annotated.push({ ...e, oldIdx: null, newIdx: newCursor++ });
    }
  }

  // Group edits into hunks with contextLines
  const hunks = [];
  let currentHunk = null;
  let oldLine = 1;
  let newLine = 1;

  for (let idx = 0; idx < annotated.length; idx++) {
    const edit = annotated[idx];

    if (edit.type === 'delete' || edit.type === 'add') {
      if (!currentHunk) {
        // Start a new hunk, gathering preceding context
        const contextStart = Math.max(0, idx - contextLines);
        const leadingContext = [];

        for (let k = contextStart; k < idx; k++) {
          if (annotated[k].type === 'equal') {
            leadingContext.push(annotated[k]);
          }
        }

        const hunkOldStart = Math.max(1, oldLine - leadingContext.length);
        const hunkNewStart = Math.max(1, newLine - leadingContext.length);

        currentHunk = {
          oldStart: hunkOldStart,
          newStart: hunkNewStart,
          lines: [...leadingContext]
        };
      }

      currentHunk.lines.push(edit);

      if (edit.type === 'delete') oldLine++;
      if (edit.type === 'add') newLine++;
    } else {
      // Equal line
      if (currentHunk) {
        // Check if there are further modifications within 2 * contextLines
        let hasUpcomingChanges = false;
        for (let k = idx; k < Math.min(annotated.length, idx + contextLines * 2); k++) {
          if (annotated[k].type !== 'equal') {
            hasUpcomingChanges = true;
            break;
          }
        }

        if (hasUpcomingChanges) {
          currentHunk.lines.push(edit);
        } else {
          // Add trailing context lines and finalize hunk
          for (let k = idx; k < Math.min(annotated.length, idx + contextLines); k++) {
            if (annotated[k].type === 'equal') {
              currentHunk.lines.push(annotated[k]);
            }
          }
          hunks.push(currentHunk);
          currentHunk = null;
        }
      }

      oldLine++;
      newLine++;
    }
  }

  if (currentHunk) {
    hunks.push(currentHunk);
  }

  if (hunks.length === 0) return '';

  let patch = patchHeader;

  for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;

    for (const l of hunk.lines) {
      if (l.type === 'equal' || l.type === 'delete') oldCount++;
      if (l.type === 'equal' || l.type === 'add') newCount++;
    }

    const oldStart = oldCount === 0 ? Math.max(0, hunk.oldStart - 1) : hunk.oldStart;
    const newStart = newCount === 0 ? Math.max(0, hunk.newStart - 1) : hunk.newStart;
    patch += `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n`;

    for (const l of hunk.lines) {
      if (l.type === 'equal') {
        patch += ` ${l.text}\n`;
        const isOldLast = aLines.length > 0 && l.oldIdx === aLines.length - 1;
        const isNewLast = bLines.length > 0 && l.newIdx === bLines.length - 1;
        if (isOldLast && !aHasTrailingNewline && isNewLast && !bHasTrailingNewline) {
          patch += `\\ No newline at end of file\n`;
        }
      } else if (l.type === 'delete') {
        patch += `-${l.text}\n`;
        if (aLines.length > 0 && l.oldIdx === aLines.length - 1 && !aHasTrailingNewline) {
          patch += `\\ No newline at end of file\n`;
        }
      } else if (l.type === 'add') {
        patch += `+${l.text}\n`;
        if (bLines.length > 0 && l.newIdx === bLines.length - 1 && !bHasTrailingNewline) {
          patch += `\\ No newline at end of file\n`;
        }
      }
    }
  }

  return patch;
}
