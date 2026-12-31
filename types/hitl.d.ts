/**
 * Type declarations for krusch-coding-harness/hitl
 * Asynchronous Human-in-the-Loop (HITL) Slack approval gate (#7).
 */

export interface KruschEnvelope<T = Record<string, any>> {
  ok: boolean;
  tool: string;
  summary: string;
  data: T;
}

export const DEFAULT_HITL_TTL_MS: number;

export function computeSlackSignature(
  signingSecret: string,
  timestampSec: number | string,
  rawBody: string
): string;

export function verifySlackWebhookSignature(params: {
  signingSecret: string;
  timestampHeader: string | number;
  signatureHeader: string;
  rawBody?: string;
  nowSec?: number;
  maxSkewSec?: number;
}): { valid: boolean; reason: string };

export function buildSlackApprovalBlocks(gate: Record<string, any>): Record<string, any>;

export class AsyncHitlSlackGate {
  constructor(options?: {
    stateFilePath?: string | null;
    signingSecret?: string;
    defaultTtlMs?: number;
  });
  draftAction(params: {
    taskId: string;
    actionType: string;
    summary: string;
    stagedPayload?: Record<string, any>;
    contextSnapshot?: Record<string, any>;
    requestedBy?: string;
    ttlMs?: number;
    nowMs?: number;
  }): KruschEnvelope;
  getGateStatus(gateId: string, options?: { nowMs?: number }): KruschEnvelope;
  handleSlackWebhook(params: {
    rawBody?: string;
    payload?: any;
    headers?: Record<string, any>;
    signingSecret?: string;
    nowMs?: number;
    onResume?: ((gate: Record<string, any>) => Promise<any> | any) | null;
  }): Promise<KruschEnvelope>;
  sweepExpiredGates(options?: { nowMs?: number }): KruschEnvelope;
}
