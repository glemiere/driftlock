import { describe, expect, it, jest } from "@jest/globals";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { readCodexRemaining, closeAccount, readModels } from "../src/core/utils/codex-limits";

jest.mock("node:child_process", () => ({ spawn: jest.fn() }));

function start(owner?: object) {
  const server = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(),
    kill: jest.fn((_signal?: string) => true),
  });
  const requests: unknown[] = [];
  server.stdin.on("data", chunk => requests.push(JSON.parse(chunk.toString())));
  jest.mocked(spawn).mockReturnValueOnce(server as unknown as ChildProcess);
  const result = readCodexRemaining(owner);
  const reply = (message: unknown) => server.stdout.write(JSON.stringify(message) + "\n");
  const init = () => reply({ id: 1, result: { userAgent: "test" } });
  return { server, requests, result, reply, init };
}

function check(payload: unknown) {
  const { result, init, reply } = start();
  init();
  reply({ id: 2, result: payload });
  return result;
}

const codex = { limitId: "codex", primary: { usedPercent: 12 }, secondary: { usedPercent: 80 } };

describe("readCodexRemaining", () => {
  it("negotiates stdio, ignores notifications and reads the tightest Codex window", async () => {
    const { server, requests, result } = start();
    expect(spawn).toHaveBeenCalledWith(process.execPath, [
      expect.stringMatching(/@openai[\\/]codex[\\/]bin[\\/]codex\.js$/), "app-server", "--stdio",
    ], expect.objectContaining({ stdio: ["pipe", "pipe", "ignore"] }));
    expect(requests).toMatchObject([{ method: "initialize", id: 1 }]);
    server.stdout.write('{"id":1,"res');
    server.stdout.write('ult":{}}\n{"method":"account/rateLimits/updated","params":{}}\n');
    expect(requests.slice(1)).toMatchObject([
      { method: "initialized" }, { method: "account/rateLimits/read", id: 2 },
    ]);
    server.stdout.write(JSON.stringify({ id: 2, result: {
      ordinaryUsageAllowed: null,
      rateLimitsByLimitId: { codex, other: { primary: { usedPercent: 100 } } },
    } }) + "\n");
    await expect(result).resolves.toBe(20);
    expect(server.stdin.writableEnded).toBe(true);
    expect(server.kill).toHaveBeenCalled();
  });

  it("supports single windows, a legacy bucket and explicit usage blocks", async () => {
    await expect(check({ rateLimits: { primary: { usedPercent: 0 } } })).resolves.toBe(100);
    await expect(check({ rateLimits: { secondary: { usedPercent: 25 } } })).resolves.toBe(75);
    await expect(check({ rateLimits: codex, ordinaryUsageAllowed: false })).resolves.toBe(0);
    await expect(check({ rateLimits: { ...codex, spendControlReached: true } })).resolves.toBe(0);
    await expect(check({ rateLimits: { ...codex, rateLimitReachedType: "rate_limit_reached" } })).resolves.toBe(0);
  });

  it.each([
    {}, { rateLimits: { primary: null, secondary: null } },
    { rateLimits: { ...codex, limitId: "other" } },
    { rateLimits: { ...codex, primary: { usedPercent: -1 } } },
    { rateLimits: { ...codex, secondary: { usedPercent: 101 } } },
    { rateLimits: { ...codex, secondary: { usedPercent: "80" } } },
    { rateLimits: { ...codex, rateLimitReachedType: 1 } },
    { rateLimitsByLimitId: { other: codex } },
    { rateLimitsByLimitId: { codex }, rateLimits: { ...codex, secondary: null } },
  ])("rejects missing, unsupported or ambiguous rate limits %#", async payload => {
    await expect(check(payload)).rejects.toThrow(/Cannot verify/);
  });

  it("keeps account and process error details out of diagnostics", async () => {
    for (const cause of ["rpc", "spawn", "malformed", "eof"]) {
      const { server, result, reply } = start();
      if (cause === "rpc") reply({ id: 1, error: { message: "private-data" } });
      if (cause === "spawn") server.emit("error", new Error("private-data"));
      if (cause === "malformed") server.stdout.write("private-data\n");
      if (cause === "eof") server.emit("close", 1);
      await expect(result).rejects.toThrow(/^Cannot verify (?!.*private-data)/);
      expect(server.stdin.writableEnded).toBe(true);
    }
  });

  it("bounds a stalled server and escalates termination if necessary", async () => {
    jest.useFakeTimers();
    try {
      const { result, server, init } = start();
      init();
      jest.advanceTimersByTime(15_000);
      await expect(result).rejects.toThrow(/Timed out/);
      jest.advanceTimersByTime(1000);
      expect(server.kill).toHaveBeenCalledWith("SIGKILL");
    } finally {
      jest.useRealTimers();
    }
  });
});

it("shares one connection across fresh reserve checks and paginated model discovery", async () => {
  const run = {};
  const { requests, reply, init, result, server } = start(run);
  init();
  reply({ id: 2, result: { rateLimits: codex } });
  expect(await result).toBe(20);
  const models = readModels(run);
  expect(requests.at(-1)).toMatchObject({ id: 3, method: "model/list", params: { includeHidden: true } });
  reply({ id: 3, result: { data: [{ id: "one", model: "one", hidden: true }], nextCursor: "next" } });
  await Promise.resolve();
  expect(requests.at(-1)).toMatchObject({ id: 4, method: "model/list", params: { cursor: "next" } });
  reply({ id: 4, result: { data: [{ id: "two", model: "two", supportedReasoningEfforts: [
    { reasoningEffort: "low" }, { reasoningEffort: "high" },
  ] }], nextCursor: null } });
  expect(await models).toEqual([{ id: "one", model: "one", efforts: [] }, { id: "two", model: "two", efforts: ["low", "high"] }]);

  reply({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", primary: { usedPercent: 95 } } } });
  const next = readCodexRemaining(run);
  expect(requests.at(-1)).toMatchObject({ id: 5, method: "account/rateLimits/read" });
  reply({ id: 5, result: { rateLimits: codex } });
  expect(await next).toBe(5);
  expect(server.kill).not.toHaveBeenCalled();
  expect(spawn).toHaveBeenCalledTimes(1);
  closeAccount(run);
  expect(server.kill).toHaveBeenCalledTimes(1);
});

it("never treats a previously good reading as current after disconnect", async () => {
  const run = {};
  const { init, reply, result, server } = start(run);
  init();
  reply({ id: 2, result: { rateLimits: codex } });
  expect(await result).toBe(20);
  server.emit("close", 1);
  await expect(readCodexRemaining(run)).rejects.toThrow(/Cannot verify/);
  closeAccount(run);
});
