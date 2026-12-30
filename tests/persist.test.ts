import { jest } from "@jest/globals";
import { nextLocalTime, parseDuration, parseReserve, formatDigest } from "../src/cli/commands/persist";
import { createAuditResult } from "../src/core/orchestrator";
import { TurnBudget } from "../src/core/utils/codex-turn";
import { readCodexRemaining } from "../src/core/utils/codex-limits";
import { selectAuditors } from "../src/core/plan/planner";
import { loadConfig } from "../src/core/config-loader";

jest.mock("../src/core/utils/codex-limits", () => ({ readCodexRemaining: jest.fn() }));

afterEach(() => {
  jest.useRealTimers();
  jest.resetAllMocks();
});

it("accepts named, custom and default auditors, rejects disabled or unknown names", async () => {
  const config = await loadConfig();
  config.auditors.accessibility = { ...config.auditors.quality };
  expect(selectAuditors(config, "security")).toEqual(["security"]);
  expect(selectAuditors(config, "security, accessibility,security")).toEqual(["security", "accessibility"]);
  expect(selectAuditors(config)).toEqual(Object.keys(config.auditors).filter(name => config.auditors[name].enabled));
  expect(() => selectAuditors(config, "security,dependency")).toThrow(/disabled/);
  expect(() => selectAuditors(config, "missing")).toThrow(/Unknown/);
});

it("parses positive durations and percentages and rejects partial input", () => {
  expect(parseDuration("4h")).toBe(14400000);
  expect(parseDuration("1h30m5s")).toBe(5405000);
  expect(parseReserve("20%")).toBe(20);
  for (const bad of ["", "1", "0m", "-10m", "30m1h", "4h later", "9999999999999h"]) {
    expect(() => parseDuration(bad)).toThrow();
  }
  for (const bad of ["0%", "20", "100.5%", "101%", " 20%"]) expect(() => parseReserve(bad)).toThrow();
});

it("chooses the next occurrence of a local clock time, including across month boundaries", () => {
  const now = new Date(2026, 11, 31, 21, 15, 45);
  expect(new Date(nextLocalTime("22:30", now))).toEqual(new Date(2026, 11, 31, 22, 30));
  expect(new Date(nextLocalTime("08:00", now))).toEqual(new Date(2027, 0, 1, 8));
  expect(new Date(nextLocalTime("21:15", now))).toEqual(new Date(2027, 0, 1, 21, 15));
  for (const bad of ["24:00", "09:60", "eod", "12:05:00"]) expect(() => nextLocalTime(bad, now)).toThrow();
});

it("charges cached input exactly once and does not count a denied turn", async () => {
  const budget = new TurnBudget(5, { maxTokens: 25 });
  await budget.beginTurn();
  budget.recordUsage({ input_tokens: 20, cached_input_tokens: 10, output_tokens: 2 });
  expect(budget.exhausted).toBe(false);
  await budget.beginTurn();
  budget.recordUsage({ input_tokens: 3, cached_input_tokens: 0, output_tokens: 0 });
  expect(budget.stopReason).toBe("token_limit");
  await expect(budget.beginTurn()).rejects.toThrow();
  expect(budget.turns).toBe(2);
  expect(readCodexRemaining).not.toHaveBeenCalled();
});

it("rechecks the reserve between turns and stops on the first threshold reading", async () => {
  const budget = new TurnBudget(10, { reserve: 20 });
  jest.mocked(readCodexRemaining).mockResolvedValueOnce(24).mockResolvedValueOnce(20);
  await budget.beginTurn();
  await expect(budget.beginTurn()).rejects.toThrow();
  await expect(budget.beginTurn()).rejects.toThrow();
  expect(readCodexRemaining).toHaveBeenCalledTimes(2);
  expect(budget.stopReason).toBe("reserve_limit");
  expect(budget.turns).toBe(1);
  const result = { ...createAuditResult(), exitReason: budget.stopReason! };
  const digest = formatDigest(result, budget, Date.now(), ["security"], {});
  expect(digest).toContain("24% → 20%");
  expect(digest).toContain("1/10 turns");
});

it("does not start a turn when the deadline passes during a reserve check", async () => {
  jest.useFakeTimers().setSystemTime(1000);
  jest.mocked(readCodexRemaining).mockImplementation(async () => {
    jest.setSystemTime(2000);
    return 99;
  });
  const budget = new TurnBudget(5, { deadline: 2000, reserve: 5 });
  await expect(budget.beginTurn()).rejects.toThrow();
  expect(budget.stopReason).toBe("time_limit");
  expect(budget.turns).toBe(0);
});

it("fails closed when requested usage data is missing", async () => {
  const byQuota = new TurnBudget(10, { reserve: 25 });
  jest.mocked(readCodexRemaining).mockRejectedValueOnce(new Error("unavailable"));
  await expect(byQuota.beginTurn()).rejects.toThrow(/unavailable/);
  expect(byQuota.stopReason).toBe("usage_unavailable");
  expect(byQuota.turns).toBe(0);
  const byTokens = new TurnBudget(10, { maxTokens: 12 });
  byTokens.recordUsage(null);
  await expect(byTokens.beginTurn()).rejects.toThrow(/token counts/);
  expect(byTokens.stopReason).toBe("usage_unavailable");
});
