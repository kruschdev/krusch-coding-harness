/**
 * Type declarations for krusch-coding-harness/browser-fallback
 * API-to-Browser Fallback Agent (#13).
 */

export interface KruschEnvelope<T = Record<string, any>> {
  ok: boolean;
  tool: string;
  summary: string;
  data: T;
}

export const FALLBACK_HTTP_STATUSES: readonly number[];

export function isSafeHttpUrl(
  rawUrl: string,
  options?: { allowLoopback?: boolean }
): { safe: boolean; reason: string | null };

export class ApiToBrowserFallbackAgent {
  constructor(options?: {
    fetchImpl?: typeof fetch;
    browserDriver?: ((workflow: Record<string, any>) => Promise<any>) | null;
    apiTimeoutMs?: number;
    allowLoopback?: boolean;
  });
  execute(params: {
    actionName?: string;
    apiRequest: Record<string, any>;
    guiWorkflow?: Record<string, any>;
    fallbackOnAuthError?: boolean;
  }): Promise<KruschEnvelope>;
}
