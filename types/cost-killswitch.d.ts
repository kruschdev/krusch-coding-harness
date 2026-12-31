/**
 * Type declarations for krusch-coding-harness/cost-killswitch
 * Router Cost Kill-Switch Middleware (#12).
 */

export interface KruschEnvelope<T = Record<string, any>> {
  ok: boolean;
  tool: string;
  summary: string;
  data: T;
}

export const DEFAULT_HARD_LIMIT_USD: number;
export const DEFAULT_FALLBACK_MODEL: string;
export const DEFAULT_FALLBACK_MAX_CONTEXT_TOKENS: number;
export const LOCAL_ZERO_COST_MODELS: readonly string[];

export class CostKillSwitchMiddleware {
  constructor(options?: {
    hardLimitUsd?: number;
    softFallbackRatio?: number;
    maxLoopDepth?: number;
    fallbackModel?: string | null;
    fallbackMaxContextTokens?: number;
  });
  calculateTurnCostUsd(
    modelId: string,
    promptTokens?: number,
    completionTokens?: number,
    cachedPromptTokens?: number
  ): number;
  releaseReservation(
    taskId?: string,
    reservationId?: string | null
  ): { released: boolean; releasedUsd: number; reservedUsd: number };
  evaluatePreTurn(params?: {
    taskId?: string;
    modelId?: string;
    promptTokens?: number;
    projectedCompletionTokens?: number;
    cachedPromptTokens?: number;
    turnMode?: 'write' | 'read_only';
    fallbackMaxContextTokens?: number;
  }): KruschEnvelope;
  recordTurnSpend(params: {
    taskId?: string;
    modelId: string;
    promptTokens?: number;
    completionTokens?: number;
    cachedPromptTokens?: number;
    reservationId?: string | null;
  }): KruschEnvelope;
  getLedger(taskId?: string): KruschEnvelope;
  reset(taskId?: string): KruschEnvelope;
}
