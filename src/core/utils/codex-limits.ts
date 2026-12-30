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

type Pending = {
  method: string;
  params: object;
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export type ModelInfo = { model: string; id: string; efforts: string[] };
export class ProviderUnavailable extends Error {}

// Local stdio only. A run issues serial account/catalog reads, while the SDK
// independently owns all model turns. Never log RPC payloads or account data.
class AccountConnection {
  private readonly server = spawn(process.execPath, [packagedCli(), "app-server", "--stdio"], {
    stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  });
  private closed = false;
  private initialized = false;
  private id = 0;
  private buffer = "";
  private pending?: Pending;
  private observed?: number;

  constructor() {
    const fail = () => this.close();
    this.server.once("error", fail);
    this.server.once("close", fail);
    this.server.stdin.on("error", fail);
    this.server.stdout.on("error", fail);
    this.server.stdout.setEncoding("utf8").on("data", chunk => {
      if (this.closed) return;
      try {
        this.buffer += chunk;
        if (this.buffer.length > 1024 * 1024) return this.close();
        const lines = this.buffer.split("\n");
        this.buffer = lines.pop()!;
        for (const line of lines) this.message(JSON.parse(line));
      } catch {
        this.close();
      }
    });
  }

  private send(message: object) {
    try {
      this.server.stdin.write(JSON.stringify(message) + "\n");
    } catch {
      this.close();
    }
  }

  private message(value: unknown) {
    if (!object(value)) return this.close();
    if (!("id" in value) && typeof value.method === "string") {
      if (value.method === "account/rateLimits/updated" && object(value.params)) {
        // Notifications may concern other buckets. They may lower headroom,
        // but can never replace the next explicit pre-turn reading.
        const snapshot = value.params.rateLimits;
        if (object(snapshot) && snapshot.limitId === "codex") {
          this.observed = Math.min(this.observed ?? 100, remaining(snapshot));
        }
      }
      return;
    }
    const request = this.pending;
    if (!request || value.id !== this.id) return this.close();
    if (object(value.error) && object(value.error.data) && value.error.data.type === "modelProviderNotConfigured") {
      return this.close(new ProviderUnavailable("The selected Codex model provider is not configured."));
    }
    if ("error" in value || !object(value.result)) return this.close();
    if (!this.initialized) {
      this.initialized = true;
      this.send({ method: "initialized" });
      this.send({ id: ++this.id, method: request.method, params: request.params });
      return;
    }
    clearTimeout(request.timer);
    this.pending = undefined;
    request.resolve(value.result);
  }

  private read(method: string, params: object): Promise<Record<string, unknown>> {
    if (this.closed || this.pending) return Promise.reject(unavailable());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(new Error("Timed out checking Codex account capabilities.")), 15_000);
      this.pending = { method, params, resolve, reject, timer };
      if (this.initialized) this.send({ method, id: ++this.id, params });
      else this.send({
        id: ++this.id, method: "initialize",
        params: { clientInfo: { name: "driftlock", title: "Driftlock", version: "1" }, capabilities: null },
      });
    });
  }

  async remaining(): Promise<number> {
    const result = await this.read("account/rateLimits/read", { excludeResetCreditDetails: true });
    const percent = Math.min(accountRemaining(result), this.observed ?? 100);
    this.observed = undefined;
    return percent;
  }

  async models(): Promise<ModelInfo[]> {
    const models: ModelInfo[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const { data, nextCursor } = await this.read("model/list", { cursor, limit: 100, includeHidden: true });
      if (!Array.isArray(data)) throw unavailable();
      for (const entry of data) {
        if (!object(entry) || typeof entry.id !== "string" || typeof entry.model !== "string") throw unavailable();
        const efforts: string[] = [];
        if (Array.isArray(entry.supportedReasoningEfforts)) {
          for (const effort of entry.supportedReasoningEfforts) {
            if (!object(effort) || typeof effort.reasoningEffort !== "string") throw unavailable();
            efforts.push(effort.reasoningEffort);
          }
        }
        models.push({ id: entry.id, model: entry.model, efforts });
      }
      if (nextCursor == null) break;
      if (typeof nextCursor !== "string" || !nextCursor || seen.has(nextCursor) || seen.size >= 99) throw unavailable();
      seen.add(nextCursor);
      cursor = nextCursor;
    } while (cursor);
    return models;
  }

  close(error = unavailable()) {
    if (this.closed) return;
    this.closed = true;
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(error);
      this.pending = undefined;
    }
    const { server } = this;
    server.stdin.end();
    server.stdout.destroy();
    if (server.exitCode == null && server.signalCode == null) {
      server.kill();
      const force = setTimeout(() => server.kill("SIGKILL"), 1000).unref();
      server.once("close", () => clearTimeout(force));
    }
  }
}

const connections = new WeakMap<object, AccountConnection>();

function connection(run: object) {
  const existing = connections.get(run);
  if (existing) return existing;
  try {
    const account = new AccountConnection();
    connections.set(run, account);
    return account;
  } catch {
    throw unavailable();
  }
}

export function closeAccount(run: object) {
  connections.get(run)?.close();
  connections.delete(run);
}

export async function readModels(run: object): Promise<ModelInfo[]> {
  return connection(run).models();
}

export async function readCodexRemaining(run?: object): Promise<number> {
  const owner = run ?? {};
  try {
    return await connection(owner).remaining();
  } finally {
    if (!run) closeAccount(owner);
  }
}
