import type { DriftlockConfig, ReasoningEffort } from "../config-loader";
import type { ExecutePlanStepResult, ExecutorThread } from "../step/execute-plan-step";
import type { CommandResult } from "../utils/run-commands";

export type PlanContext = {
  planFormatter: string;
  planSchema: unknown;
  validateSchemaPath: string;
  executeFormatterPath: string;
  executeRegressionFormatterPath: string;
  executeSchemaPath: string;
  validateStepSchemaPath: string;
  coreContext: string | null;
};

export type StepQualityGateResult = {
  passed: boolean;
  additionalContext?: string;
};

export type PlanItem = {
  action: string;
  why: string;
  filesInvolved: string[];
  steps: string[];
  category: string;
  risk: "LOW" | "MEDIUM" | "HIGH";
  supportiveEvidence: string[];
};

export type ParsedPlan = {
  plan: PlanItem[];
  noop: boolean;
  reason: string;
  name: string;
};

export type StepPhaseResult =
  | { kind: "abort"; thread?: ExecutorThread | null }
  | { kind: "retry"; additionalContext: string; thread?: ExecutorThread | null }
  | { kind: "noop"; reason: string; thread?: ExecutorThread | null }
  | { kind: "proceed"; execution: ExecutePlanStepResult; codeSnapshots: Record<string, string>; thread: ExecutorThread | null };

export type StepTracker = {
  recordAttempt(): boolean;
  isExhausted(): boolean;
  getAttemptCount?: () => number;
};

export type ExecuteStepPhaseArgs = {
  auditorName: string;
  stepText: string;
  mode: "apply" | "fix_regression";
  model: string;
  reasoning?: ReasoningEffort;
  formatterPath: string;
  schemaPath: string;
  coreContext?: string | null;
  excludePaths: string[];
  allowedPaths?: readonly string[];
  stepFiles?: Set<string>;
  workingDirectory: string;
  additionalDirectories?: string[];
  additionalContext: string;
  turnTimeoutMs?: number;
  tracker: StepTracker;
  executeStepValidatorPath?: string;
  executeStepValidatorModel?: string;
  executeStepValidatorReasoning?: ReasoningEffort;
  validateSchemaPath?: string;
  thread: ExecutorThread | null;
};

export type QualityStageName = "build" | "test" | "lint";

export type QualityStage = {
  name: QualityStageName;
  enabled: boolean;
  run: () => Promise<CommandResult>;
  buildFailureDetail: (result: CommandResult) => Promise<string>;
  retryOnFailure?: (result: CommandResult) => Promise<CommandResult | null>;
};

export type QualityStageContext = {
  config: DriftlockConfig;
  cwd: string;
  onCondenseTestFailure?: (stdout: string, stderr: string) => Promise<string | undefined>;
  touchedFiles?: string[];
};
