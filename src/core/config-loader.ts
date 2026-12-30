import path from "path";
import { promises as fs, constants as fsConstants, existsSync } from "fs";
import defaultConfigJson from "../../config.default.json";
import configSchemaJson from "../../assets/schemas/config.schema.json";
import { validateAgainstSchema } from "../utils/schema-validator";
import { runCommand } from "./utils/run-commands";

export type AuditorConfig = {
  enabled: boolean;
  path: string;
  validators: string[];
  model?: string;
  reasoning?: ReasoningEffort;
};

export type ValidatorConfig = {
  path: string;
  model?: string;
  reasoning?: ReasoningEffort;
};

export type FormatterConfig = {
  path: string;
  schema: string;
  model?: string;
  fixRegressionPath?: string;
  fixRegressionModel?: string;
  fixRegressionReasoning?: ReasoningEffort;
  reasoning?: ReasoningEffort;
};

export type QualityGateStageConfig = {
  enabled: boolean;
  run: string;
};

export type BaselineSanitazorConfig = {
  enabled: boolean;
  path: string;
  model?: string;
  reasoning?: ReasoningEffort;
  maxAttempts?: number;
};

export type PullRequestConfig = {
  enabled: boolean;
  gitHostSaas: GitHostSaas;
  formatter: FormatterConfig;
};

export type DriftlockConfig = {
  reviewMode?: "standard" | "compact";
  auditors: Record<string, AuditorConfig>;
  validators: Record<string, ValidatorConfig>;
  formatters: {
    plan: FormatterConfig;
    executeStep: FormatterConfig;
  };
  baselines?: {
    quality?: BaselineSanitazorConfig;
  };
  qualityGate: {
    step?: string;
    build: QualityGateStageConfig;
    lint: QualityGateStageConfig;
    test: QualityGateStageConfig;
    lintAutoFix: string | null;
    timeoutMs?: number;
  };
  runBaselineQualityGate: boolean;
  finalQualityGateRegression: boolean;
  maxPlanRetries: number;
  maxValidationRetries: number;
  maxRegressionAttempts: number;
  maxThreadLifetimeAttempts: number;
  turnTimeoutMs: number;
  pullRequest: PullRequestConfig;
  exclude: string[];
  model?: string;
  reasoning?: ReasoningEffort;
};

export type GitHostSaas = "github";
export type ReasoningEffort = NonNullable<import("@openai/codex-sdk").ThreadOptions["modelReasoningEffort"]>;

// Use the same role overrides for capability discovery and actual repairs.
export function withBaselineAuditor(config: DriftlockConfig, quality: BaselineSanitazorConfig): DriftlockConfig {
  const { path, model, reasoning } = quality;
  return {
    ...config,
    auditors: {
      ...config.auditors,
      baseline: { enabled: true, path, validators: ["plan"], model, reasoning },
    },
  };
}

type RawConfigObject = Record<string, unknown>;

const PACKAGE_ROOT = path.resolve(__dirname, "..", "..");


function resolveUserConfigPath(cwd: string, userPath: string): string {
  if (path.isAbsolute(userPath)) return userPath;

  const cwdCandidate = path.resolve(cwd, userPath);
  if (existsSync(cwdCandidate)) return cwdCandidate;

  const packageCandidate = path.resolve(PACKAGE_ROOT, userPath);
  if (existsSync(packageCandidate)) return packageCandidate;

  return cwdCandidate;
}

function isPlainObject(value: unknown): value is RawConfigObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getUserConfigPath(): string {
  return path.resolve(process.cwd(), "driftlock.config.json");
}

async function readUserConfigFile(filePath: string): Promise<unknown | undefined> {
  try {
    const contents = await fs.readFile(filePath, "utf8");
    return JSON.parse(contents) as unknown;
  } catch (error) {
    const nodeError = error as { code?: string };

    if (nodeError.code === "ENOENT") {
      return undefined;
    }

    if (error instanceof SyntaxError) {
      throw new Error(
        `Failed to parse driftlock.config.json: ${error.message}`
      );
    }

    throw error;
  }
}

function ensureValidatorNamesExist(config: DriftlockConfig): void {
  const knownValidators = new Set(Object.keys(config.validators));

  for (const [name, auditor] of Object.entries(config.auditors)) {
    for (const validatorName of auditor.validators) {
      if (!knownValidators.has(validatorName)) {
        throw new Error(
          `Auditor "${name}" references unknown validator "${validatorName}".`
        );
      }
    }
  }
}

async function ensureAuditorPathsExist(config: DriftlockConfig): Promise<void> {
  const checks = Object.entries(config.auditors).map(async ([name, auditor]) => {
    try {
      await fs.access(auditor.path, fsConstants.R_OK);
    } catch {
      throw new Error(
        `Auditor "${name}" path does not exist or is not readable: ${auditor.path}`
      );
    }
  });

  await Promise.all(checks);
}

async function ensureBaselinePathsExist(config: DriftlockConfig): Promise<void> {
  const quality = config.baselines?.quality;
  if (!quality || !quality.enabled) return;

  try {
    await fs.access(quality.path, fsConstants.R_OK);
  } catch {
    throw new Error(
      `Baseline sanitazor "quality" path does not exist or is not readable: ${quality.path}`
    );
  }
}

async function ensureValidatorPathsExist(config: DriftlockConfig): Promise<void> {
  const checks = Object.entries(config.validators).map(async ([name, validator]) => {
    try {
      await fs.access(validator.path, fsConstants.R_OK);
    } catch {
      throw new Error(
        `Validator "${name}" path does not exist or is not readable: ${validator.path}`
      );
    }
  });

  await Promise.all(checks);
}

async function ensureFormatterPathsExist(config: DriftlockConfig): Promise<void> {
  const checks = Object.entries(config.formatters).flatMap(([name, formatter]) => {
    const baseChecks = [
      (async () => {
        try {
          await fs.access(formatter.path, fsConstants.R_OK);
        } catch {
          throw new Error(
            `Formatter "${name}" path does not exist or is not readable: ${formatter.path}`
          );
        }
      })(),
      (async () => {
        try {
          await fs.access(formatter.schema, fsConstants.R_OK);
        } catch {
          throw new Error(
            `Formatter "${name}" schema does not exist or is not readable: ${formatter.schema}`
          );
        }
      })(),
    ];

    if (!formatter.fixRegressionPath) {
      return baseChecks;
    }

    return baseChecks.concat(
      (async () => {
        try {
          await fs.access(formatter.fixRegressionPath as string, fsConstants.R_OK);
        } catch {
          throw new Error(
            `Formatter "${name}" fixRegressionPath does not exist or is not readable: ${formatter.fixRegressionPath}`
          );
        }
      })()
    );
  });

  await Promise.all(checks);
}

async function ensurePullRequestAssetsExist(config: DriftlockConfig): Promise<void> {
  if (!config.pullRequest.enabled) return;

  const formatter = config.pullRequest.formatter;
  const checks = [
    (async () => {
      try {
        await fs.access(formatter.path, fsConstants.R_OK);
      } catch {
        throw new Error(
          `Pull request formatter path does not exist or is not readable: ${formatter.path}`
        );
      }
    })(),
    (async () => {
      try {
        await fs.access(formatter.schema, fsConstants.R_OK);
      } catch {
        throw new Error(
          `Pull request formatter schema does not exist or is not readable: ${formatter.schema}`
        );
      }
    })(),
  ];

  await Promise.all(checks);
}

async function ensurePullRequestToolingAvailable(config: DriftlockConfig): Promise<void> {
  if (!config.pullRequest.enabled) return;

  if (config.pullRequest.gitHostSaas === "github") {
    const gh = await runCommand("gh --version", process.cwd());
    if (!gh.ok) {
      throw new Error(
        'GitHub CLI ("gh") is required when pullRequest.gitHostSaas is "github". Install it from https://cli.github.com/ or disable pullRequest.enabled.'
      );
    }
  }
}

// Resolve each layer before merging so a repository file cannot accidentally
// shadow a bundled prompt. Arrays (including excludes) replace the defaults.
function prepareLayer(layer: RawConfigObject, cwd: string, projectModel?: unknown): void {
  const resolveAsset = (asset: unknown) => {
    if (!isPlainObject(asset)) return;
    // A project-wide model (including "auto") replaces bundled specialist
    // choices. The project's own stage overrides are merged afterward.
    if (projectModel && asset.model) {
      delete asset.model;
      delete asset.reasoning;
    }
    for (const key of ["path", "schema", "fixRegressionPath"]) {
      const value = asset[key];
      if (typeof value === "string") asset[key] = resolveUserConfigPath(cwd, value);
    }
  };
  for (const section of [layer.auditors, layer.validators, layer.formatters, layer.baselines]) {
    if (isPlainObject(section)) Object.values(section).forEach(resolveAsset);
  }
  if (isPlainObject(layer.pullRequest)) resolveAsset(layer.pullRequest.formatter);
  if (Array.isArray(layer.exclude)) {
    layer.exclude = layer.exclude.map((entry: string) => path.resolve(cwd, entry));
  }
}

function merge(base: RawConfigObject, overrides: RawConfigObject): void {
  for (const [key, value] of Object.entries(overrides)) {
    const current = base[key];
    if (isPlainObject(current) && isPlainObject(value)) merge(current, value);
    else base[key] = value;
  }
}

export async function loadConfig(options: {
  mode?: "scan" | "review" | "audit";
  pullRequest?: boolean;
} = {}): Promise<DriftlockConfig> {
  const defaults: RawConfigObject = structuredClone(defaultConfigJson);
  const raw = await readUserConfigFile(getUserConfigPath());
  prepareLayer(defaults, PACKAGE_ROOT, isPlainObject(raw) ? raw.model : undefined);
  if (raw !== undefined) {
    validateAgainstSchema(raw, configSchemaJson, { allowPartial: true, schemaName: "User config" });
    if (!isPlainObject(raw)) throw new Error("User config must be an object.");
    prepareLayer(raw, process.cwd());
    merge(defaults, raw);
  }

  // A partial override may be a new auditor or validator. Validate the final
  // shape before assuming any required fields are present.
  validateAgainstSchema(defaults, configSchemaJson, { schemaName: "Merged config" });
  const config = defaults as DriftlockConfig;
  if (options.mode === "scan") return config;
  for (const auditor of Object.values(config.auditors)) {
    auditor.validators = [...new Set(["plan", ...auditor.validators])];
  }
  ensureValidatorNamesExist(config);
  if (options.pullRequest !== undefined) config.pullRequest.enabled = options.pullRequest;
  if (options.mode !== "review") {
    await ensurePullRequestAssetsExist(config);
    await ensurePullRequestToolingAvailable(config);
    await ensureBaselinePathsExist(config);
  }
  await ensureFormatterPathsExist(config);
  await ensureValidatorPathsExist(config);
  await ensureAuditorPathsExist(config);
  return config;
}
