import { AsyncLocalStorage } from "node:async_hooks";

type Kind = "success" | "error" | "warn" | "accent";
type Reporter = {
  log(message: string, kind?: Kind): void;
  detail(message: string): void;
  start(message: string, kind?: Kind): { success(message: string): void; failure(message: string): void };
  stopped(): boolean;
};

// Core operations work without a terminal. Keep progress and cancellation
// separate for concurrent callers, including callbacks from quality commands.
const reporters = new AsyncLocalStorage<Reporter>();
const silent = { success() { }, failure() { } };

export function withProgress<T>(reporter: Reporter, run: () => T): T {
  return reporters.run(reporter, run);
}

export const progress: Reporter = {
  log: (message, kind) => reporters.getStore()?.log(message, kind),
  detail: message => reporters.getStore()?.detail(message),
  start: (message, kind) => reporters.getStore()?.start(message, kind) ?? silent,
  stopped: () => reporters.getStore()?.stopped() ?? false,
};
