/**
 * Aggregate type declarations for krusch-coding-harness v0.2.x subpath exports.
 * Prefer importing individual subpaths:
 * - krusch-coding-harness/hitl (./hitl.d.ts)
 * - krusch-coding-harness/cost-killswitch (./cost-killswitch.d.ts)
 * - krusch-coding-harness/browser-fallback (./browser-fallback.d.ts)
 * - krusch-coding-harness/trajectory-eval (./trajectory-eval.d.ts)
 */

export type { KruschEnvelope } from './hitl.js';
export {
  DEFAULT_HITL_TTL_MS,
  computeSlackSignature,
  verifySlackWebhookSignature,
  buildSlackApprovalBlocks,
  AsyncHitlSlackGate,
} from './hitl.js';
export {
  DEFAULT_HARD_LIMIT_USD,
  DEFAULT_FALLBACK_MODEL,
  DEFAULT_FALLBACK_MAX_CONTEXT_TOKENS,
  LOCAL_ZERO_COST_MODELS,
  CostKillSwitchMiddleware,
} from './cost-killswitch.js';
export {
  FALLBACK_HTTP_STATUSES,
  isSafeHttpUrl,
  ApiToBrowserFallbackAgent,
} from './browser-fallback.js';
export {
  DEFAULT_GOLDEN_FIXTURE_PATH,
  evaluateSingleTrajectoryDag,
  runTrajectoryEvalGate,
} from './trajectory-eval.js';
