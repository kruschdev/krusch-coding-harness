import { BaseModelAdapter } from '../adapter-base.js';
import { KruschToolNormalizer } from '../tool-normalizer.js';

const CONTINUATION_INSTRUCTION =
  'CONTINUATION: Continue your output from the exact character where you stopped. Do not repeat any prior text, markdown fences, or preamble.';

/**
 * Native Google Gemini Adapter for Krusch Coding Harness
 * Supports Gemini 4 Argon (`gemini-4-argon`) thinkingLevel, 65,536 combined output+thinking
 * token budget, 95% implicit prefix cache telemetry (`cached_tokens`), and multi-hop
 * Long Decode continuation on `finishReason === 'MAX_TOKENS'`.
 */
export class GeminiAdapter extends BaseModelAdapter {
  constructor(options = {}) {
    super(options);
    this.apiKey = options.apiKey || process.env.GEMINI_API_KEY;
    this.baseUrl =
      options.baseUrl || 'https://generativelanguage.googleapis.com/v1beta/models';
  }

  static isGemini4Argon(modelId = '') {
    return /gemini-4-argon/i.test(modelId);
  }

  static normalizeModelName(modelId = 'gemini-4-argon') {
    return modelId.replace(/^(?:google|gemini)\//i, '');
  }

  static buildPayload({
    modelId,
    messages = [],
    tools = [],
    temperature = 0.2,
    maxTokens,
    thinkingLevel,
    thinkingBudget,
  }) {
    const isArgon = GeminiAdapter.isGemini4Argon(modelId);
    const systemParts = [];
    const contents = [];

    const toolCallNameById = new Map();
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg || typeof msg !== 'object') continue;
      const contentStr =
        typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');

      if (msg.role === 'system') {
        systemParts.push({ text: contentStr });
        continue;
      }

      if (msg.role === 'tool') {
        const responseParts = [];
        let j = i;
        while (j < messages.length && messages[j]?.role === 'tool') {
          const tm = messages[j];
          const fnName =
            tm.name ||
            tm.tool_name ||
            (tm.tool_call_id && toolCallNameById.get(tm.tool_call_id)) ||
            'tool';
          let responseObj;
          if (tm.content && typeof tm.content === 'object' && !Array.isArray(tm.content)) {
            responseObj = tm.content;
          } else if (typeof tm.content === 'string') {
            try {
              const parsed = JSON.parse(tm.content);
              responseObj =
                parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                  ? parsed
                  : { result: parsed };
            } catch (_ignore) {
              responseObj = { result: tm.content };
            }
          } else {
            responseObj = { result: tm.content ?? null };
          }
          responseParts.push({
            functionResponse: {
              name: fnName,
              response: responseObj,
            },
          });
          j++;
        }
        contents.push({
          role: 'user',
          parts: responseParts,
        });
        i = j - 1;
        continue;
      }

      if (msg.role === 'assistant' || msg.role === 'model') {
        const parts = [];
        if (contentStr) {
          parts.push({ text: contentStr });
        }
        if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
          for (const tc of msg.tool_calls) {
            const fnName = tc?.function?.name ?? tc?.name;
            if (!fnName) continue;
            if (tc?.id) {
              toolCallNameById.set(tc.id, fnName);
            }
            const rawArgs = tc?.function?.arguments ?? tc?.args ?? {};
            let parsedArgs = {};
            if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
              parsedArgs = rawArgs;
            } else if (typeof rawArgs === 'string') {
              try {
                const parsed = JSON.parse(rawArgs);
                parsedArgs =
                  parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                    ? parsed
                    : { raw: rawArgs };
              } catch (_ignore) {
                parsedArgs = { raw: rawArgs };
              }
            }
            parts.push({
              functionCall: {
                name: fnName,
                args: parsedArgs,
              },
            });
          }
        }
        contents.push({
          role: 'model',
          parts: parts.length > 0 ? parts : [{ text: '' }],
        });
        continue;
      }

      contents.push({
        role: 'user',
        parts: [{ text: contentStr }],
      });
    }

    const generationConfig = {
      temperature,
      maxOutputTokens: maxTokens || (isArgon ? 65536 : 8192),
    };

    if (isArgon) {
      const level = String(thinkingLevel || 'high').toUpperCase();
      generationConfig.thinkingConfig = {
        thinkingLevel: ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'].includes(level) ? level : 'HIGH',
      };
    } else if (thinkingLevel) {
      generationConfig.thinkingConfig = {
        thinkingLevel: String(thinkingLevel).toUpperCase(),
      };
    } else if (typeof thinkingBudget === 'number') {
      generationConfig.thinkingConfig = { thinkingBudget };
    }

    const payload = {
      contents,
      generationConfig,
    };

    if (systemParts.length > 0) {
      payload.systemInstruction = { parts: systemParts };
    }

    if (Array.isArray(tools) && tools.length > 0) {
      payload.tools = KruschToolNormalizer.toGeminiSchema(tools);
    }

    return payload;
  }

  async execute({
    modelId = 'gemini-4-argon',
    messages = [],
    tools = [],
    temperature = 0.2,
    maxTokens,
    thinkingLevel,
    thinkingBudget,
    autoContinue = false,
    maxContinues = 3,
    signal,
  }) {
    if (!this.apiKey) {
      throw new Error('GEMINI_API_KEY is not set in environment or config');
    }

    const cleanModel = GeminiAdapter.normalizeModelName(modelId);
    const startTime = Date.now();
    const currentMessages = [...messages];

    let combinedText = '';
    let combinedThought = '';
    let allToolCalls = [];
    let finishReason = 'STOP';
    let hop = 0;

    const aggregatedUsage = {
      initial_prompt_tokens: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      candidates_tokens: 0,
      thoughts_tokens: 0,
      cached_tokens: 0,
      total_tokens: 0,
      continuation_hops: 0,
    };

    while (true) {
      const payload = GeminiAdapter.buildPayload({
        modelId: cleanModel,
        messages: currentMessages,
        tools,
        temperature,
        maxTokens,
        thinkingLevel,
        thinkingBudget,
      });

      const url = `${this.baseUrl}/${cleanModel}:generateContent?key=${this.apiKey}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      });

      if (!res.ok) {
        const errorText = await res.text();
        throw new Error(`Gemini API error [HTTP ${res.status}]: ${errorText}`);
      }

      const data = await res.json();
      const parsed = KruschToolNormalizer.parseGeminiResponse(data);

      combinedText += parsed.text;
      combinedThought += parsed.thought || '';
      if (parsed.toolCalls.length > 0) {
        allToolCalls.push(...parsed.toolCalls);
      }
      finishReason = parsed.finishReason;

      if (hop === 0) {
        aggregatedUsage.initial_prompt_tokens = parsed.usage.prompt_tokens;
      }
      aggregatedUsage.prompt_tokens += parsed.usage.prompt_tokens;
      aggregatedUsage.completion_tokens += parsed.usage.completion_tokens;
      aggregatedUsage.candidates_tokens += parsed.usage.candidates_tokens;
      aggregatedUsage.thoughts_tokens += parsed.usage.thoughts_tokens;
      aggregatedUsage.cached_tokens += parsed.usage.cached_tokens;
      aggregatedUsage.total_tokens += parsed.usage.total_tokens;
      aggregatedUsage.continuation_hops = hop;

      if (
        autoContinue &&
        finishReason === 'MAX_TOKENS' &&
        hop < maxContinues &&
        parsed.toolCalls.length === 0
      ) {
        hop++;
        currentMessages.push({ role: 'assistant', content: parsed.text });
        currentMessages.push({ role: 'user', content: CONTINUATION_INSTRUCTION });
        continue;
      }
      break;
    }

    return {
      text: combinedText,
      thought: combinedThought,
      toolCalls: allToolCalls,
      usage: aggregatedUsage,
      finishReason,
      latencyMs: Date.now() - startTime,
      modelId,
    };
  }
}
