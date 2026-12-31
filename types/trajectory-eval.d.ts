/**
 * Type declarations for krusch-coding-harness/trajectory-eval
 * Golden DAG Trajectory CI Evaluation Gate (#8).
 */

export interface KruschEnvelope<T = Record<string, any>> {
  ok: boolean;
  tool: string;
  summary: string;
  data: T;
}

export const DEFAULT_GOLDEN_FIXTURE_PATH: string;

export function evaluateSingleTrajectoryDag(trajectory: Record<string, any>): {
  id: string;
  category: string;
  passed: boolean;
  stepCount: number;
  executedTools: string[];
  violations: Array<{ rule: string; message: string; [key: string]: any }>;
};

export function runTrajectoryEvalGate(options?: {
  fixturePath?: string;
  trajectories?: Array<Record<string, any>> | null;
  minRequiredCount?: number;
}): KruschEnvelope<{
  total: number;
  passed: number;
  failed: number;
  passRate: number;
  minRequiredCount: number;
  categories: Record<string, any>;
  failures: Array<Record<string, any>>;
  results: Array<Record<string, any>>;
}>;
