import { BaseModelAdapter } from '../adapter-base.js';
import { KruschToolNormalizer } from '../tool-normalizer.js';

export class OllamaAdapter extends BaseModelAdapter {
  constructor(options = {}) {
    super(options);
    this.host = options.host || process.env.OLLAMA_HOST || 'http://localhost:11434';
  }

  static buildPayload(messages = [], tools = [], options = {}) {
    const modelId = options.modelId || options.model || '';
    const temperature = options.temperature ?? 0.2;
    const maxTokens = options.maxTokens;
    const cleanModel = String(modelId).replace(/^ollama\//i, '');
    const formattedMessages = (Array.isArray(messages) ? messages : []).map((m) => {
      const msg = {
        role: m.role,
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
      };
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        msg.tool_calls = m.tool_calls.map((tc) => {
          const rawArgs = tc?.function?.arguments ?? tc?.args ?? {};
          let objArgs = {};
          if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
            objArgs = rawArgs;
          } else if (typeof rawArgs === 'string') {
            try {
              const parsedArgs = JSON.parse(rawArgs);
              objArgs = parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)
                ? parsedArgs
                : {};
            } catch (_ignore) {
              objArgs = {};
            }
          }
          return {
            ...(tc?.id ? { id: tc.id } : {}),
            type: tc?.type || 'function',
            function: {
              name: tc?.function?.name ?? tc?.name,
              arguments: objArgs
            }
          };
        });
      }
      if (m.role === 'tool') {
        if (m.tool_call_id) msg.tool_call_id = m.tool_call_id;
        if (m.tool_name || m.name) msg.tool_name = m.tool_name || m.name;
      }
      return msg;
    });

    const ollamaOptions = {
      temperature
    };
    if (Number.isInteger(maxTokens) && maxTokens > 0) {
      ollamaOptions.num_predict = maxTokens;
    }

    const payload = {
      model: cleanModel,
      messages: formattedMessages,
      stream: false,
      options: ollamaOptions
    };

    if (Array.isArray(tools) && tools.length > 0) {
      payload.tools = KruschToolNormalizer.toOpenAISchema(tools);
    }

    return payload;
  }

  async execute({ modelId, messages, tools = [], temperature = 0.2, maxTokens, signal }) {
    const startTime = Date.now();
    const payload = OllamaAdapter.buildPayload(messages, tools, {
      modelId,
      temperature,
      ...(Number.isInteger(maxTokens) && maxTokens > 0 ? { maxTokens } : {})
    });

    const res = await fetch(`${this.host}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal
    });

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Ollama error [HTTP ${res.status}]: ${err}`);
    }

    const data = await res.json();
    const latencyMs = Date.now() - startTime;
    const parsed = KruschToolNormalizer.parseOllamaResponse(data);

    return {
      text: parsed.text,
      toolCalls: parsed.toolCalls,
      usage: parsed.usage,
      finishReason: parsed.finishReason,
      latencyMs,
      modelId
    };
  }
}
