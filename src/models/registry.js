import { OpenRouterAdapter } from './providers/openrouter.js';
import { OllamaAdapter } from './providers/ollama.js';
import { GeminiAdapter } from './providers/gemini.js';
import { MockModelAdapter } from './providers/mock.js';

export class ModelRegistry {
  constructor(options = {}) {
    this.options = options;
    this.adapters = new Map();
    this.mockAdapter = options.mockAdapter || new MockModelAdapter({ simulateTrajectory: options.simulateMockTrajectory });
  }

  static resolveProviderForModel(modelId = '', options = {}) {
    const id = String(modelId || '');
    const lower = id.toLowerCase();

    if (options.useMock || lower.startsWith('mock/')) {
      return 'mock';
    }

    if (lower.startsWith('ollama/') || (!id.includes('/') && id.includes(':'))) {
      return 'ollama';
    }

    if (
      lower.startsWith('gemini/') ||
      lower.startsWith('gemini-') ||
      (lower.startsWith('google/gemini-') && (options.gemini || process.env.GEMINI_API_KEY))
    ) {
      return 'gemini';
    }

    // Default to OpenRouter for domain specialists and frontier models
    return 'openrouter';
  }

  getAdapter(modelId = '') {
    const provider = ModelRegistry.resolveProviderForModel(modelId, this.options);
    if (provider === 'mock') {
      return this.mockAdapter;
    }

    if (provider === 'ollama') {
      if (!this.adapters.has('ollama')) {
        this.adapters.set('ollama', new OllamaAdapter(this.options.ollama));
      }
      return this.adapters.get('ollama');
    }

    if (provider === 'gemini') {
      if (!this.adapters.has('gemini')) {
        this.adapters.set('gemini', new GeminiAdapter(this.options.gemini));
      }
      return this.adapters.get('gemini');
    }

    if (!this.adapters.has('openrouter')) {
      this.adapters.set('openrouter', new OpenRouterAdapter(this.options.openrouter));
    }
    return this.adapters.get('openrouter');
  }
}
