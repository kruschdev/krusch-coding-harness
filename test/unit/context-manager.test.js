import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KruschTools
} from '../../src/index.js';
import {
  compactTurnMessages
} from '../../src/workflow/state-machine.js';
import {
  CONTEXT_MODES,
  ModelDrivenContextManager,
  buildTurnBlocks,
  estimateMessagesTokens
} from '../../src/workflow/context-manager.js';

function assertStrictAlternationAndToolPairing(messages) {
  assert.equal(messages[0]?.role, 'user', 'Block 0 goal must remain user role');
  for (let i = 0; i < messages.length; i++) {
    const cur = messages[i];
    const prev = i > 0 ? messages[i - 1] : null;
    if (cur.role === 'tool') {
      assert.ok(
        prev && (prev.role === 'tool' || (prev.role === 'assistant' && Array.isArray(prev.tool_calls) && prev.tool_calls.length > 0)),
        `Orphaned tool message at index ${i}`
      );
    }
    if (prev && cur.role === 'user' && prev.role === 'user') {
      assert.fail(`Consecutive user messages at indices ${i - 1}, ${i}`);
    }
    if (prev && cur.role === 'assistant' && prev.role === 'assistant') {
      assert.fail(`Consecutive assistant messages at indices ${i - 1}, ${i}`);
    }
  }
}

function buildSampleHistory() {
  return [
    { role: 'user', content: 'Fix bug in config.js envInt returning NaN' },
    {
      role: 'assistant',
      content: 'Reading config.js',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"config.js"}' } }]
    },
    { role: 'tool', tool_call_id: 'c1', content: 'A'.repeat(2400) },
    {
      role: 'assistant',
      content: 'Reading tests',
      tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{"path":"test.js"}' } }]
    },
    { role: 'tool', tool_call_id: 'c2', content: 'B'.repeat(2400) },
    {
      role: 'assistant',
      content: 'Checking symbols',
      tool_calls: [{ id: 'c3', type: 'function', function: { name: 'search_symbols', arguments: '{"query":"envInt"}' } }]
    },
    { role: 'tool', tool_call_id: 'c3', content: 'C'.repeat(600) },
    {
      role: 'assistant',
      content: 'Compacting earlier reads',
      tool_calls: [{ id: 'c4', type: 'function', function: { name: 'compact_context', arguments: '{}' } }]
    }
  ];
}

test('KruschTools keeps compact_context hidden by default and exposes it only when enableModelContextControl=true', () => {
  const defaultTools = new KruschTools('t1', process.cwd());
  assert.equal(defaultTools.getDefinitions('PLAN').some((t) => t.name === 'compact_context'), false);
  assert.equal(defaultTools.getDefinitions('IMPLEMENT').some((t) => t.name === 'compact_context'), false);

  const modelControlledTools = new KruschTools('t2', process.cwd(), { enableModelContextControl: true });
  assert.equal(modelControlledTools.getDefinitions('PLAN').some((t) => t.name === 'compact_context'), true);
  assert.equal(modelControlledTools.getDefinitions('IMPLEMENT').some((t) => t.name === 'compact_context'), true);
  assert.equal(modelControlledTools.getDefinitions('VERIFY').some((t) => t.name === 'compact_context'), true);
  assert.equal(modelControlledTools.getDefinitions('APPROVAL_GATE').some((t) => t.name === 'compact_context'), false);
});

test('ModelDrivenContextManager summarize_range preserves goal, tail in-flight tool_call, and strict alternation', () => {
  const mgr = new ModelDrivenContextManager({ tokenBudget: 8192, minKeepRecentBlocks: 1 });
  const messages = buildSampleHistory();
  const blocksBefore = buildTurnBlocks(messages);
  assert.equal(blocksBefore.length, 5); // 0:goal, 1:c1, 2:c2, 3:c3, 4:c4(in-flight)

  const res = mgr.applyCompaction(
    messages,
    {
      mode: 'summarize_range',
      startBlock: 1,
      endBlock: 2,
      summary: 'config.js:42 envInt uses parseInt without Number.isNaN check.'
    },
    { inFlightAssistantTail: true }
  );

  assert.equal(res.compacted, true);
  assert.equal(res.messagesRemoved, 4);
  assert.ok(res.estimatedTokensSaved > 1000);
  // Push the tool response for the in-flight compact_context call
  messages.push({ role: 'tool', tool_call_id: 'c4', content: JSON.stringify(res) });

  assertStrictAlternationAndToolPairing(messages);
  assert.equal(messages[0].content, 'Fix bug in config.js envInt returning NaN');
  assert.equal(messages[messages.length - 2].tool_calls[0].id, 'c4');
  assert.equal(mgr.getMetrics().modelCompactions, 1);
  assert.equal(mgr.getMetrics().contextMode, CONTEXT_MODES.MODEL_DRIVEN);
});

test('ModelDrivenContextManager prune_tool_outputs trims bulky tool payloads without removing blocks', () => {
  const mgr = new ModelDrivenContextManager({ tokenBudget: 8192, minKeepRecentBlocks: 1 });
  const messages = buildSampleHistory();
  const beforeTok = estimateMessagesTokens(messages);

  const res = mgr.applyCompaction(
    messages,
    { mode: 'prune_tool_outputs', startBlock: 1, endBlock: 2, maxToolChars: 200 },
    { inFlightAssistantTail: true }
  );

  assert.equal(res.compacted, true);
  assert.equal(res.prunedToolMessages, 2);
  assert.ok(estimateMessagesTokens(messages) < beforeTok);
  messages.push({ role: 'tool', tool_call_id: 'c4', content: JSON.stringify(res) });
  assertStrictAlternationAndToolPairing(messages);
});

test('ModelDrivenContextManager drop_messages preserves role alternation and protects block 0', () => {
  const mgr = new ModelDrivenContextManager({ tokenBudget: 8192, minKeepRecentBlocks: 1 });
  const messages = buildSampleHistory();

  const res = mgr.applyCompaction(
    messages,
    { mode: 'drop_messages', startBlock: 0, endBlock: 1, summary: 'superseded read' },
    { inFlightAssistantTail: true }
  );

  assert.equal(res.compacted, true);
  assert.equal(res.startBlock, 1); // clamped away from block 0
  messages.push({ role: 'tool', tool_call_id: 'c4', content: JSON.stringify(res) });
  assertStrictAlternationAndToolPairing(messages);
  assert.equal(messages[0].content, 'Fix bug in config.js envInt returning NaN');
});

test('ModelDrivenContextManager keeps static system prefix byte-identical and emits tail hint only above threshold', () => {
  const mgr = new ModelDrivenContextManager({ tokenBudget: 2500, minKeepRecentBlocks: 1, promptHintRatio: 0.55 });
  const p1 = mgr.getStaticSystemInstruction();
  const p2 = mgr.getStaticSystemInstruction();
  assert.equal(p1, p2);
  assert.doesNotMatch(p1, /Estimated context usage/);

  const small = buildSampleHistory().slice(0, 3);
  assert.equal(mgr.formatTailContextHint(small, 400), null);

  const large = buildSampleHistory();
  const hint = mgr.formatTailContextHint(large, 800);
  assert.ok(hint && hint.includes('[CONTEXT_BUDGET_HINT:'));
  assert.match(hint, /compact_context/);
});

test('ModelDrivenContextManager only triggers emergency sliding-window fallback above hardFallbackRatio', () => {
  const mgr = new ModelDrivenContextManager({ tokenBudget: 2000, hardFallbackRatio: 0.9 });
  const messages = buildSampleHistory(); // ~1500 tokens + 2000 system chars (~500 tok) => > 1800 hard limit

  const under = mgr.prepareTurnMessages(messages.slice(0, 3), compactTurnMessages, 400);
  assert.equal(under.emergencyFallbackTriggered, false);
  assert.equal(mgr.getMetrics().emergencyFallbacks, 0);

  const over = mgr.prepareTurnMessages(messages, compactTurnMessages, 2000);
  assert.equal(over.emergencyFallbackTriggered, true);
  assert.equal(mgr.getMetrics().emergencyFallbacks, 1);
});
