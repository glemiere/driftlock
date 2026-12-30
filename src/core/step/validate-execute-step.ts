import { validateStep, type ValidateStepOptions, type ValidateStepResult } from "./validate-step";

export type ValidateExecuteStepOptions = ValidateStepOptions;
export type ValidateExecuteStepResult = ValidateStepResult;

export function validateExecuteStep(options: ValidateExecuteStepOptions) {
  return validateStep(options, "execute-step-validator");
}
