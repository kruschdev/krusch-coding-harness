import { BaseModelAdapter } from '../adapter-base.js';
import { KruschToolNormalizer } from '../tool-normalizer.js';

export class OpenRouterAdapter extends BaseModelAdapter {
  constructor(options = {}) {
    super(options);
    this.apiKey = options.apiKey || process.env.OPENROUTER_API_KEY;
    this.baseUrl = options.baseUrl || 'https://openrouter.ai/api/v1';
    this.siteUrl = options.siteUrl || 'https://github.com/kruschdev/krusch-coding-harness';
    this.siteName = options.siteName || 'Krusch Coding Harness';
  }

  static buildPayload(messages = [], tools = [], options = {}) {
    const modelId = options.modelId || options.model;
    const temperature = options.temperature ?? 0.2;
    const maxTokens = options.maxTokens ?? options.max_tokens ?? 4096;
    const payload = {
      model: modelId,
      messages: (Array.isArray(messages) ? messages : []).map((m) => {
        const rawContent = m?.content;
        let content;
        if (typeof rawContent === 'string' || Array.isArray(rawContent)) {
          content = rawContent;
        } else if (rawContent === null && m?.role === 'assistant') {
          content = null;
        } else if (rawContent === null || rawContent === undefined) {
          content = '';
        } else {
          content = JSON.stringify(rawContent);
        }
        return {
          ...m,
          content,
        };
      }),
      temperature,
      max_tokens: maxTokens,
    };

    if (Array.isArray(tools) && tools.length > 0) {
      payload.tools = KruschToolNormalizer.toOpenAISchema(tools);
      payload.tool_choice = options.toolChoice || options.tool_choice || 'auto';
    }

    return payload;
  }

  async execute({ modelId, messages, tools = [], temperature = 0.2, maxTokens = 4096, signal }) {
    if (!this.apiKey) {
      throw new Error('OPENROUTER_API_KEY is not set in environment or config');
    }

    const startTime = Date.now();
    const payload = OpenRouterAdapter.buildPayload(messages, tools, {
      modelId,
      temperature,
      maxTokens,
    });

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.apiKey}`,
        'HTTP-Referer': this.siteUrl,
        'X-Title': this.siteName,
      },
      body: JSON.stringify(payload),
      signal,
    });

    if (!res.ok) {
      const errorText = await res.text();
      throw new Error(`OpenRouter API error [HTTP ${res.status}]: ${errorText}`);
    }

    const data = await res.json();
    const latencyMs = Date.now() - startTime;
    const parsed = KruschToolNormalizer.parseOpenAIResponse(data);

    return {
      text: parsed.text,
      toolCalls: parsed.toolCalls,
      usage: parsed.usage,
      finishReason: parsed.finishReason,
      latencyMs,
      modelId,
    };
  }
}
