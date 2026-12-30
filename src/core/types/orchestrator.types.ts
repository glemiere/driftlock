import type { DriftlockConfig, ReasoningEffort } from "../config-loader";
import type { ExecutePlanStepResult, ExecutorThread } from "../step/execute-plan-step";
import type { Candidate } from "../git/candidate";
import type { ChangeScope } from "../git/git-manager";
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
  transient?: boolean;
  infrastructure?: boolean;
  additionalContext?: string;
};

export type PlanItem = {
  action: string;
  why: string;
  filesInvolved: string[];
  steps: string[];
  category: string;
  risk: "LOW" | "MEDIUM" | "HIGH";
  supportiveEvidence: {
    path: string; symbol: string; startLine: number; endLine: number; observation: string;
  }[];
  severity: "MINOR" | "IMPORTANT" | "CRITICAL";
  acceptance: string[];
};

export type ParsedPlan = {
  plan: PlanItem[];
  disposition: "propose" | "clean" | "blocked" | "insufficient_evidence";
  inspected: string[];
  skipped: string[];
  reason: string;
  name: string;
};

export type StepDescription = string | (Omit<PlanItem, "steps"> & { step: string });

export type StepPhaseResult =
  | { kind: "abort"; reason: string }
  | { kind: "proceed"; execution: ExecutePlanStepResult; candidate: Candidate; thread: ExecutorThread | null };

export type StepTracker = {
  recordAttempt(): boolean;
  isExhausted(): boolean;
  getAttemptCount?: () => number;
};

export type ExecuteStepPhaseArgs = {
  auditorName: string;
  stepText: StepDescription;
  mode: "apply" | "fix_regression";
  model: string;
  reasoning?: ReasoningEffort;
  formatterPath: string;
  schemaPath: string;
  coreContext?: string | null;
  excludePaths: string[];
  allowedPaths?: readonly string[];
  scope: ChangeScope;
  previousSteps?: StepDescription[];
  normalize?: (files: string[]) => Promise<void>;
  workingDirectory: string;
  additionalDirectories?: string[];
  additionalContext: string;
  turnTimeoutMs?: number;
  tracker: StepTracker;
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
  verifyCandidate?: () => Promise<void>;
  targeted?: boolean;
};
