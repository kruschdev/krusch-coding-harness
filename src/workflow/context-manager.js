/**
 * @module workflow/context-manager
 * Feature-flagged Model-Driven Context Management (arXiv:2611.34147,
 * "Letting Models Manage Their Own Context: Where We Stand").
 *
 * Default harness behavior remains `sliding_window` (`compactTurnMessages`).
 * Opt in via `contextMode: 'model_driven'` or `KRUSCH_CONTEXT_MODE=model_driven`.
 */

export const CONTEXT_MODES = Object.freeze({
  SLIDING_WINDOW: 'sliding_window',
  MODEL_DRIVEN: 'model_driven'
});

export const COMPACT_CONTEXT_TOOL_DEF = Object.freeze({
  name: 'compact_context',
  description:
    'Compact earlier conversation turns to save context budget while preserving load-bearing facts (file paths, line numbers, invariants, and failing test assertions). Supports summarizing a range of older turn blocks, pruning bulky tool outputs, or dropping redundant blocks.',
  parameters: {
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        enum: ['summarize_range', 'prune_tool_outputs', 'drop_messages'],
        description:
          'Compaction strategy: summarize_range replaces older turn blocks with your concise summary; prune_tool_outputs truncates long tool outputs in older turns; drop_messages drops redundant older turn blocks.'
      },
      startBlock: {
        type: 'integer',
        description: 'Starting 1-indexed turn block to compact (block 0 is the original goal and is always protected).'
      },
      endBlock: {
        type: 'integer',
        description: 'Ending 1-indexed turn block (inclusive) to compact. Defaults to the latest compactable block.'
      },
      summary: {
        type: 'string',
        description:
          'Required for summarize_range: concise summary preserving exact file paths, symbol names, edits already staged, and remaining work.'
      },
      maxToolChars: {
        type: 'integer',
        description: 'Optional character cap per tool message when mode is prune_tool_outputs (default 300, min 120).'
      }
    },
    required: ['mode']
  }
});

export function sliceWellFormedUtf16(str, maxChars) {
  const s = String(str ?? '');
  if (s.length <= maxChars) return s;
  let end = Math.max(0, maxChars);
  if (end > 0) {
    const lastCode = s.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  return s.slice(0, end);
}

function parseStrictOptionalInt(val, name, minVal = 0) {
  if (val === undefined) return { provided: false, value: null };
  if (typeof val !== 'number' || !Number.isInteger(val) || val < minVal) {
    return {
      provided: true,
      error: `${name} must be an integer >= ${minVal} (received ${JSON.stringify(val)}).`
    };
  }
  return { provided: true, value: val };
}

export function estimateTokens(value) {
  const str = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return Math.ceil(str.length / 4);
}

export function estimateMessagesTokens(messages = []) {
  let total = 0;
  for (const msg of messages) {
    if (!msg) continue;
    total += 4; // per-message framing overhead
    total += estimateTokens(msg.content || '');
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      total += estimateTokens(msg.tool_calls);
    }
  }
  return total;
}

/**
 * Partition a message list into indivisible atomic turn blocks so message surgery
 * never separates an `assistant` tool-call request from its `tool` response messages.
 */
export function buildTurnBlocks(messages = []) {
  const blocks = [];
  let i = 0;
  while (i < messages.length) {
    const start = i;
    const msg = messages[i];
    if (msg?.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      i++;
      while (i < messages.length && messages[i]?.role === 'tool') {
        i++;
      }
    } else {
      i++;
    }
    const slice = messages.slice(start, i);
    blocks.push({
      blockIndex: blocks.length,
      startIdx: start,
      endIdx: i - 1,
      messages: slice,
      tokens: estimateMessagesTokens(slice)
    });
  }
  return blocks;
}

function describeBlock(block) {
  const first = block.messages[0];
  if (!first) return 'empty';
  if (first.role === 'assistant' && Array.isArray(first.tool_calls) && first.tool_calls.length > 0) {
    const names = first.tool_calls.map((tc) => tc.function?.name || 'tool').join(',');
    return `assistant+tool(${names})`;
  }
  const snippet = String(first.content || '').replace(/\s+/g, ' ').trim().slice(0, 48);
  return `${first.role}("${snippet}${String(first.content || '').length > 48 ? '...' : ''}")`;
}

/**
 * Validate role-order hygiene:
 * - No orphaned `tool` message without a preceding `assistant.tool_calls`
 * - No consecutive `user`->`user` or `assistant`->`assistant` messages
 */
export function normalizeRoleAlternation(messages) {
  const out = [];
  for (const msg of messages) {
    if (!msg) continue;
    const prev = out[out.length - 1];
    if (msg.role === 'user' && prev?.role === 'user') {
      out[out.length - 1] = {
        ...prev,
        content: `${prev.content || ''}\n\n${msg.content || ''}`.trim()
      };
      continue;
    }
    if (
      msg.role === 'assistant'
      && prev?.role === 'assistant'
      && (!Array.isArray(prev.tool_calls) || prev.tool_calls.length === 0)
      && (!Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0)
    ) {
      out[out.length - 1] = {
        ...prev,
        content: `${prev.content || ''}\n\n${msg.content || ''}`.trim()
      };
      continue;
    }
    out.push(msg);
  }
  return out;
}

export class ModelDrivenContextManager {
  constructor(options = {}) {
    this.tokenBudget = Number(options.tokenBudget) > 0 ? Number(options.tokenBudget) : 16384;
    this.minKeepRecentBlocks = Number.isInteger(options.minKeepRecentBlocks) && options.minKeepRecentBlocks >= 1
      ? options.minKeepRecentBlocks
      : 2;
    this.hardFallbackRatio = Number(options.hardFallbackRatio) > 0 && Number(options.hardFallbackRatio) <= 1
      ? Number(options.hardFallbackRatio)
      : 0.9;
    this.promptHintRatio = Number(options.promptHintRatio) > 0 ? Number(options.promptHintRatio) : 0.55;

    this.modelCompactions = 0;
    this.emergencyFallbacks = 0;
    this.tokensSavedEst = 0;
    this.events = [];
  }

  /**
   * Static instruction appended to the system prompt (byte-identical across turns so
   * llama-server / vLLM KV prefix caching stays warm).
   */
  getStaticSystemInstruction() {
    return [
      `[CONTEXT MANAGEMENT — MODEL-DRIVEN]`,
      `You have access to the 'compact_context' tool (budget: ${this.tokenBudget} tokens). When a tool response includes a [CONTEXT_BUDGET_HINT] warning above ~55% usage, call 'compact_context' (summarize_range or prune_tool_outputs) to compress older read/search blocks while preserving exact file paths, line numbers, staged edits, and failing assertions.`
    ].join('\n');
  }

  /**
   * Dynamic budget hint attached to the tail tool output (never to the system prompt)
   * when estimated usage crosses `promptHintRatio * tokenBudget` and older blocks exist.
   */
  formatTailContextHint(messages = [], systemPromptChars = 0) {
    const blocks = buildTurnBlocks(messages);
    const historyTokens = estimateMessagesTokens(messages);
    const systemTokens = Math.ceil(systemPromptChars / 4);
    const totalTokens = historyTokens + systemTokens;
    const budgetPct = Math.round((totalTokens / this.tokenBudget) * 100);
    const maxCompactableBlock = blocks.length - 1 - this.minKeepRecentBlocks;

    if (maxCompactableBlock < 1 || budgetPct < Math.round(this.promptHintRatio * 100)) {
      return null;
    }

    const compactable = blocks
      .slice(1, maxCompactableBlock + 1)
      .map((b) => `Block ${b.blockIndex}:${describeBlock(b)}(~${b.tokens}t)`)
      .slice(0, 8)
      .join('; ');

    return `[CONTEXT_BUDGET_HINT: ~${totalTokens}/${this.tokenBudget} tok (${budgetPct}%). Consider calling compact_context(mode="summarize_range"|"prune_tool_outputs", startBlock=1, endBlock=${maxCompactableBlock}) to free space. Compactable: ${compactable}]`;
  }

  /**
   * Prepare history for a model turn. Lets the model own compaction unless total tokens
   * breach the hard OOM safety net (`hardFallbackRatio * tokenBudget`).
   * After invoking `fallbackCompactor`, rechecks the token budget and progressively trims
   * oversized tool-result blocks (and bulky stage_diff arguments) while preserving
   * `tool_call`/`tool_result` pairing and UTF-16 surrogate-pair safety.
   */
  prepareTurnMessages(messages = [], fallbackCompactor = null, systemPromptChars = 0) {
    const systemTokens = Math.ceil(systemPromptChars / 4);
    const totalTokens = estimateMessagesTokens(messages) + systemTokens;
    const hardLimit = Math.floor(this.tokenBudget * this.hardFallbackRatio);

    if (totalTokens > hardLimit && typeof fallbackCompactor === 'function') {
      let compacted = fallbackCompactor(messages).map((msg) => (msg ? { ...msg } : msg));
      let afterTokens = estimateMessagesTokens(compacted) + systemTokens;

      const trimToolAndStageDiffs = (list, charCap, includeRecent = false) => {
        const limitIdx = includeRecent ? list.length : Math.max(1, list.length - 2);
        const next = list.slice();
        for (let i = 1; i < limitIdx; i++) {
          const msg = next[i];
          if (!msg) continue;
          if (msg.role === 'tool' && typeof msg.content === 'string' && msg.content.length > charCap) {
            const head = sliceWellFormedUtf16(msg.content, charCap);
            const candidateContent = `${head}\n...[emergency-trimmed ${msg.content.length - head.length} chars]`;
            if (candidateContent.length < msg.content.length) {
              next[i] = { ...msg, content: candidateContent };
            }
          } else if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
            let changed = false;
            const trimmedCalls = msg.tool_calls.map((tc) => {
              const fnName = tc?.function?.name;
              if (
                (fnName === 'stage_diff' || fnName === 'edit_file') &&
                typeof tc.function?.arguments === 'string' &&
                tc.function.arguments.length > charCap
              ) {
                try {
                  const parsed = JSON.parse(tc.function.arguments);
                  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    return tc;
                  }
                  let callChanged = false;
                  const targetKeys = fnName === 'stage_diff'
                    ? ['content']
                    : ['oldString', 'old_string', 'newString', 'new_string'];
                  for (const key of targetKeys) {
                    if (typeof parsed[key] === 'string' && parsed[key].length > charCap) {
                      const head = sliceWellFormedUtf16(parsed[key], charCap);
                      const candidate = `${head}\n...[emergency-trimmed ${parsed[key].length - head.length} chars]`;
                      if (candidate.length < parsed[key].length) {
                        parsed[key] = candidate;
                        callChanged = true;
                      }
                    }
                  }
                  if (callChanged) {
                    changed = true;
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
            if (changed) {
              next[i] = { ...msg, tool_calls: trimmedCalls };
            }
          }
          if (estimateMessagesTokens(next) + systemTokens <= hardLimit) {
            break;
          }
        }
        return next;
      };

      const progressiveCaps = [600, 300, 120, 60];
      for (const cap of progressiveCaps) {
        if (afterTokens <= hardLimit) break;
        compacted = trimToolAndStageDiffs(compacted, cap, false);
        afterTokens = estimateMessagesTokens(compacted) + systemTokens;
        if (afterTokens <= hardLimit) break;
        compacted = trimToolAndStageDiffs(compacted, cap, true);
        afterTokens = estimateMessagesTokens(compacted) + systemTokens;
      }

      // Safe atomic block-level fallback if progressive trimming still exceeds hardLimit.
      // Preserves Block 0 (goal), latest turn block, and assistant/tool pairing.
      if (afterTokens > hardLimit) {
        const blocks = buildTurnBlocks(compacted);
        if (blocks.length > 2) {
          for (let dropEndBlock = 1; dropEndBlock <= blocks.length - 2 && afterTokens > hardLimit; dropEndBlock++) {
            const removedCount = blocks
              .slice(1, dropEndBlock + 1)
              .reduce((acc, b) => acc + b.messages.length, 0);
            const tailMsgs = blocks.slice(dropEndBlock + 1).flatMap((b) => b.messages);
            const marker = tailMsgs[0]?.role === 'assistant'
              ? [
                  {
                    role: 'assistant',
                    content: `[Emergency compacted ${removedCount} earlier message(s) (Blocks 1..${dropEndBlock}) to fit hard context budget.]`
                  },
                  {
                    role: 'user',
                    content: 'Continue.'
                  }
                ]
              : [
                  {
                    role: 'assistant',
                    content: `[Emergency compacted ${removedCount} earlier message(s) (Blocks 1..${dropEndBlock}) to fit hard context budget.]`
                  }
                ];
            const candidateWithMarker = normalizeRoleAlternation([
              ...blocks[0].messages,
              ...marker,
              ...tailMsgs
            ]);
            const candidateWithoutMarker = normalizeRoleAlternation([
              ...blocks[0].messages,
              ...tailMsgs
            ]);
            const tokensWithMarker = estimateMessagesTokens(candidateWithMarker) + systemTokens;
            const tokensWithoutMarker = estimateMessagesTokens(candidateWithoutMarker) + systemTokens;
            const useWithoutMarker =
              tokensWithMarker > hardLimit && tokensWithoutMarker < tokensWithMarker;
            const chosen = useWithoutMarker ? candidateWithoutMarker : candidateWithMarker;
            const chosenTokens = useWithoutMarker ? tokensWithoutMarker : tokensWithMarker;
            if (chosenTokens < afterTokens) {
              compacted = chosen;
              afterTokens = chosenTokens;
            }
          }
        }
      }

      const saved = Math.max(0, estimateMessagesTokens(messages) - estimateMessagesTokens(compacted));
      this.emergencyFallbacks++;
      this.tokensSavedEst += saved;
      this.events.push({
        type: 'emergency_fallback',
        totalTokensBefore: totalTokens,
        totalTokensAfter: afterTokens,
        hardLimit,
        estimatedTokensSaved: saved,
        timestamp: new Date().toISOString()
      });
      return {
        messages: compacted,
        emergencyFallbackTriggered: true,
        estimatedTokensBefore: totalTokens,
        estimatedTokensAfter: afterTokens
      };
    }

    return {
      messages,
      emergencyFallbackTriggered: false,
      estimatedTokensBefore: totalTokens,
      estimatedTokensAfter: totalTokens
    };
  }

  /**
   * Apply model-requested compaction safely in-place on `messages`.
   * Note: When invoked mid-turn, the tail of `messages` contains the active in-flight
   * `assistant` message whose tool response will be appended immediately after this call;
   * keeping `protectedTailBlocks >= 1` guarantees that tail block is NEVER modified.
   */
  applyCompaction(messages, args = {}, options = {}) {
    if (!Array.isArray(messages) || messages.length === 0) {
      return { compacted: false, reason: 'Conversation history is empty.' };
    }

    const mode = typeof args.mode === 'string' ? args.mode.trim() : '';
    if (!['summarize_range', 'prune_tool_outputs', 'drop_messages'].includes(mode)) {
      return {
        compacted: false,
        error: 'INVALID_MODE',
        reason: `Unsupported compact_context mode '${mode}'. Use summarize_range, prune_tool_outputs, or drop_messages.`
      };
    }

    const inFlightTailOffset = options.inFlightAssistantTail ? 1 : 0;
    const protectedTailBlocks = Math.max(1, this.minKeepRecentBlocks) + inFlightTailOffset;
    const blocks = buildTurnBlocks(messages);
    const maxCompactableBlock = blocks.length - 1 - protectedTailBlocks;

    if (maxCompactableBlock < 1) {
      return {
        compacted: false,
        reason: `No older blocks are eligible for compaction yet (${blocks.length} total blocks; Block 0 and the latest ${protectedTailBlocks} blocks are protected).`,
        currentEstimatedTokens: estimateMessagesTokens(messages)
      };
    }

    const startParsed = parseStrictOptionalInt(args.startBlock, 'startBlock', 0);
    if (startParsed.error) {
      return {
        compacted: false,
        error: 'INVALID_RANGE',
        reason: startParsed.error,
        currentEstimatedTokens: estimateMessagesTokens(messages)
      };
    }
    const endParsed = parseStrictOptionalInt(args.endBlock, 'endBlock', 1);
    if (endParsed.error) {
      return {
        compacted: false,
        error: 'INVALID_RANGE',
        reason: endParsed.error,
        currentEstimatedTokens: estimateMessagesTokens(messages)
      };
    }

    const rawStartBlock = startParsed.provided ? startParsed.value : 1;
    const endBlock = endParsed.provided ? endParsed.value : maxCompactableBlock;
    // Block 0 is the original goal and is always clamped away (protected); reject out-of-range or reversed bounds.
    const startBlock = rawStartBlock === 0 ? 1 : rawStartBlock;
    if (
      startBlock < 1 ||
      startBlock > maxCompactableBlock ||
      endBlock < 1 ||
      endBlock > maxCompactableBlock ||
      startBlock > endBlock
    ) {
      return {
        compacted: false,
        error: 'INVALID_RANGE',
        reason: `Requested block range ${rawStartBlock}..${endBlock} is outside compactable bounds 1..${maxCompactableBlock}.`,
        currentEstimatedTokens: estimateMessagesTokens(messages)
      };
    }

    const tokensBefore = estimateMessagesTokens(messages);
    const rangeStartIdx = blocks[startBlock].startIdx;
    const rangeEndIdx = blocks[endBlock].endIdx;

    if (mode === 'prune_tool_outputs') {
      const capParsed = parseStrictOptionalInt(args.maxToolChars, 'maxToolChars', 1);
      if (capParsed.error) {
        return {
          compacted: false,
          error: 'INVALID_MAX_TOOL_CHARS',
          reason: capParsed.error,
          currentEstimatedTokens: tokensBefore
        };
      }
      const cap = Math.max(120, capParsed.provided ? capParsed.value : 300);
      const candidate = messages.slice();
      let prunedCount = 0;
      for (let i = rangeStartIdx; i <= rangeEndIdx; i++) {
        const msg = candidate[i];
        if (msg?.role === 'tool' && typeof msg.content === 'string' && msg.content.length > cap) {
          const head = sliceWellFormedUtf16(msg.content, cap);
          const omitted = msg.content.length - head.length;
          const prunedContent = `${head}\n...[model-pruned ${omitted} chars via compact_context]`;
          if (prunedContent.length < msg.content.length) {
            candidate[i] = {
              ...msg,
              content: prunedContent
            };
            prunedCount++;
          }
        }
      }
      const tokensAfter = estimateMessagesTokens(candidate);
      if (prunedCount === 0) {
        return {
          compacted: false,
          mode,
          startBlock,
          endBlock,
          prunedToolMessages: 0,
          estimatedTokensSaved: 0,
          currentEstimatedTokens: tokensBefore,
          budgetPct: Math.round((tokensBefore / this.tokenBudget) * 100)
        };
      }
      if (tokensAfter >= tokensBefore) {
        return {
          compacted: false,
          error: 'NO_TOKEN_SAVINGS',
          mode,
          startBlock,
          endBlock,
          prunedToolMessages: 0,
          estimatedTokensSaved: 0,
          currentEstimatedTokens: tokensBefore,
          reason: `Pruning would not reduce context tokens (${tokensBefore} -> ${tokensAfter}).`,
          budgetPct: Math.round((tokensBefore / this.tokenBudget) * 100)
        };
      }
      messages.splice(0, messages.length, ...candidate);
      const saved = tokensBefore - tokensAfter;
      this.modelCompactions++;
      this.tokensSavedEst += saved;
      const summaryEvent = {
        type: 'model_compaction',
        mode,
        startBlock,
        endBlock,
        prunedToolMessages: prunedCount,
        estimatedTokensSaved: saved,
        tokensBefore,
        tokensAfter,
        timestamp: new Date().toISOString()
      };
      this.events.push(summaryEvent);
      return {
        compacted: true,
        mode,
        startBlock,
        endBlock,
        prunedToolMessages: prunedCount,
        estimatedTokensSaved: saved,
        currentEstimatedTokens: tokensAfter,
        budgetPct: Math.round((tokensAfter / this.tokenBudget) * 100)
      };
    }

    if (mode === 'summarize_range') {
      const summaryText = typeof args.summary === 'string' ? args.summary.trim() : '';
      if (!summaryText) {
        return {
          compacted: false,
          error: 'MISSING_SUMMARY',
          reason: 'summarize_range requires a non-empty summary preserving key file paths, symbols, and findings.'
        };
      }

      const prefix = messages.slice(0, rangeStartIdx);
      const suffix = messages.slice(rangeEndIdx + 1);
      const removedCount = rangeEndIdx - rangeStartIdx + 1;

      const summaryBlock = [
        {
          role: 'assistant',
          content: `[Compacted Context Summary — Blocks ${startBlock}..${endBlock} (${removedCount} messages)]:\n${summaryText}`
        },
        {
          role: 'user',
          content: 'Compacted context summary recorded. Continue the task using these preserved facts.'
        }
      ];

      const rebuilt = normalizeRoleAlternation([...prefix, ...summaryBlock, ...suffix]);
      const tokensAfter = estimateMessagesTokens(rebuilt);
      if (tokensAfter >= tokensBefore) {
        return {
          compacted: false,
          error: 'NO_TOKEN_SAVINGS',
          mode,
          startBlock,
          endBlock,
          messagesRemoved: 0,
          estimatedTokensSaved: 0,
          currentEstimatedTokens: tokensBefore,
          reason: `summarize_range would not reduce context tokens (${tokensBefore} -> ${tokensAfter}).`,
          budgetPct: Math.round((tokensBefore / this.tokenBudget) * 100)
        };
      }
      messages.splice(0, messages.length, ...rebuilt);

      const saved = tokensBefore - tokensAfter;
      this.modelCompactions++;
      this.tokensSavedEst += saved;
      this.events.push({
        type: 'model_compaction',
        mode,
        startBlock,
        endBlock,
        messagesRemoved: removedCount,
        estimatedTokensSaved: saved,
        tokensBefore,
        tokensAfter,
        timestamp: new Date().toISOString()
      });

      return {
        compacted: true,
        mode,
        startBlock,
        endBlock,
        messagesRemoved: removedCount,
        estimatedTokensSaved: saved,
        currentEstimatedTokens: tokensAfter,
        budgetPct: Math.round((tokensAfter / this.tokenBudget) * 100)
      };
    }

    // mode === 'drop_messages'
    const prefix = messages.slice(0, rangeStartIdx);
    const suffix = messages.slice(rangeEndIdx + 1);
    const removedCount = rangeEndIdx - rangeStartIdx + 1;
    const note = typeof args.summary === 'string' && args.summary.trim()
      ? ` (${args.summary.trim()})`
      : '';

    const dropMarker = [
      {
        role: 'assistant',
        content: `[Dropped ${removedCount} earlier messages from Blocks ${startBlock}..${endBlock}${note}.]`
      },
      {
        role: 'user',
        content: 'Dropped redundant context noted. Continue the task.'
      }
    ];

    const rebuilt = normalizeRoleAlternation([...prefix, ...dropMarker, ...suffix]);
    const tokensAfter = estimateMessagesTokens(rebuilt);
    if (tokensAfter >= tokensBefore) {
      return {
        compacted: false,
        error: 'NO_TOKEN_SAVINGS',
        mode,
        startBlock,
        endBlock,
        messagesRemoved: 0,
        estimatedTokensSaved: 0,
        currentEstimatedTokens: tokensBefore,
        reason: `drop_messages would not reduce context tokens (${tokensBefore} -> ${tokensAfter}).`,
        budgetPct: Math.round((tokensBefore / this.tokenBudget) * 100)
      };
    }
    messages.splice(0, messages.length, ...rebuilt);

    const saved = tokensBefore - tokensAfter;
    this.modelCompactions++;
    this.tokensSavedEst += saved;
    this.events.push({
      type: 'model_compaction',
      mode,
      startBlock,
      endBlock,
      messagesRemoved: removedCount,
      estimatedTokensSaved: saved,
      tokensBefore,
      tokensAfter,
      timestamp: new Date().toISOString()
    });

    return {
      compacted: true,
      mode,
      startBlock,
      endBlock,
      messagesRemoved: removedCount,
      estimatedTokensSaved: saved,
      currentEstimatedTokens: tokensAfter,
      budgetPct: Math.round((tokensAfter / this.tokenBudget) * 100)
    };
  }

  getMetrics() {
    return {
      contextMode: CONTEXT_MODES.MODEL_DRIVEN,
      tokenBudget: this.tokenBudget,
      modelCompactions: this.modelCompactions,
      emergencyFallbacks: this.emergencyFallbacks,
      tokensSavedEst: this.tokensSavedEst,
      events: this.events
    };
  }
}
