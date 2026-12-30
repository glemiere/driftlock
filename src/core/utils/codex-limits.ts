import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const unavailable = () => new Error(
  "Cannot verify remaining Codex usage. Check your Codex sign-in and account rate limits."
);

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function remaining(snapshot: unknown): number {
  if (!object(snapshot) || (snapshot.limitId != null && snapshot.limitId !== "codex")) {
    throw unavailable();
  }
  const { spendControlReached, rateLimitReachedType } = snapshot;
  if ((spendControlReached != null && typeof spendControlReached !== "boolean") ||
      (rateLimitReachedType != null &&
       (typeof rateLimitReachedType !== "string" || !rateLimitReachedType.trim()))) {
    throw unavailable();
  }
  if (spendControlReached || rateLimitReachedType) return 0;
  const windows = [snapshot.primary, snapshot.secondary].filter(window => window != null);
  if (!windows.length) throw unavailable();
  return Math.min(...windows.map(window => {
    const used = object(window) ? window.usedPercent : undefined;
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) {
      throw unavailable();
    }
    return 100 - used;
  }));
}

function accountRemaining(result: Record<string, unknown>): number {
  const { ordinaryUsageAllowed, rateLimitsByLimitId: buckets, rateLimits } = result;
  if (ordinaryUsageAllowed === false) return 0;
  if (ordinaryUsageAllowed != null && ordinaryUsageAllowed !== true) throw unavailable();
  if (buckets == null) return remaining(rateLimits);
  if (!object(buckets)) throw unavailable();
  const percent = remaining(buckets.codex);
  // The legacy field may represent a different meter. A conflicting reading
  // for the same explicit bucket is unsafe to use for a reserve.
  if (object(rateLimits) && rateLimits.limitId === "codex" && remaining(rateLimits) !== percent) {
    throw unavailable();
  }
  return percent;
}

function packagedCli(): string {
  // The SDK only exports ESM. Resolve its CLI dependency relative to the
  // installed SDK, even when the package manager has not hoisted the CLI.
  const name = "@openai/codex-sdk";
  const sdk = require.resolve.paths(name)
    ?.map(dir => path.join(dir, name, "package.json")).find(existsSync);
  if (!sdk) throw unavailable();
  return createRequire(realpathSync(sdk)).resolve("@openai/codex/bin/codex.js");
}

/** Read the included Codex quota without starting a thread or spending a turn. */
export async function readCodexRemaining(): Promise<number> {
  let server;
  try {
    server = spawn(process.execPath, [packagedCli(), "app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
  } catch {
    throw new Error("Cannot start the packaged Codex CLI to check the usage reserve.");
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<number>((resolve, reject) => {
      // Never include stderr, RPC errors or raw account data in diagnostics.
      const fail = () => reject(unavailable());
      timer = setTimeout(() => reject(new Error("Timed out checking Codex rate limits.")), 15_000);
      server.once("error", fail);
      server.once("close", fail);
      server.stdin.on("error", fail);
      server.stdout.on("error", fail);
      const send = (message: object) => {
        try {
          server.stdin.write(JSON.stringify(message) + "\n");
        } catch {
          fail();
        }
      };
      let pending = "";
      let expected = 1;
      server.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        try {
          pending += chunk;
          if (pending.length > 1024 * 1024) return fail();
          const lines = pending.split("\n");
          pending = lines.pop()!;
          for (const line of lines) {
            const message: unknown = JSON.parse(line);
            if (!object(message)) return fail();
            if (!("id" in message) && typeof message.method === "string") continue;
            if (message.id !== expected || "error" in message || !object(message.result)) return fail();
            if (expected === 2) return resolve(accountRemaining(message.result));
            expected = 2;
            send({ method: "initialized" });
            send({ id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } });
          }
        } catch {
          fail();
        }
      });
      send({
        id: 1, method: "initialize",
        params: { clientInfo: { name: "driftlock", title: "Driftlock", version: "1" }, capabilities: null },
      });
    });
  } finally {
    clearTimeout(timer);
    server.stdin.end();
    server.stdout.destroy();
    if (server.exitCode == null && server.signalCode == null) {
      server.kill();
      const force = setTimeout(() => server.kill("SIGKILL"), 1000).unref();
      server.once("close", () => clearTimeout(force));
    }
  }
}
