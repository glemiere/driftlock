import { describe, expect, it } from "@jest/globals";
import { promises as fs } from "node:fs";
import os from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import path from "path";
import { runCommand } from "../src/core/utils/run-commands";
import { checkQualityGateDisabled } from "../src/core/quality/quality-gate";

const cwd = path.resolve(__dirname, "..");

describe("runCommand", () => {
  it("returns ok on success", async () => {
    const result = await runCommand('node -e "console.log(\\"hi\\")"', cwd);
    expect(result.ok).toBe(true);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("hi");
  });

  it("returns failure metadata on non-zero exit", async () => {
    const result = await runCommand('node -e "process.exit(2)"', cwd);
    expect(result.ok).toBe(false);
    expect(result.code).toBe(2);
  });

  it("supports stdin input", async () => {
    const result = await runCommand("cat", cwd, { input: "hello" });
    expect(result.ok).toBe(true);
    expect(result.stdout.trim()).toBe("hello");
  });

  it("sends EOF when no input is supplied", async () => {
    const result = await runCommand("cat", cwd, { timeoutMs: 1000 });
    expect(result).toEqual({ ok: true, code: 0, stdout: "", stderr: "" });
  });

  it("keeps separate tails while streaming all output", async () => {
    let streamed = "";
    const result = await runCommand(
      `node -e "process.stdout.write('x'.repeat(400000)+'end'); process.stderr.write('other')"`,
      cwd,
      { maxOutputChars: 8, onStdout: (chunk) => (streamed += chunk) }
    );
    expect(result.ok).toBe(true);
    expect(result.stdout).toBe("[399995 earlier characters omitted]\nxxxxxend");
    expect(result.stderr).toBe("other");
    expect(streamed).toHaveLength(400003);
  });

  it("decodes UTF-8 sequences split across writes", async () => {
    const result = await runCommand(
      `node -e "process.stdout.write(Buffer.from([226])); setTimeout(() => process.stdout.write(Buffer.from([130,172])), 50)"`,
      cwd
    );
    expect(result.stdout).toBe("€");
  });

  it("reports spawn errors without leaking the timeout", async () => {
    const result = await runCommand("cat", path.join(cwd, "not-a-directory", "missing"), {
      timeoutMs: 10000,
    });
    expect(result.ok).toBe(false);
    expect(result.stderr).toMatch(/ENOENT/);
  });

  it("times out the entire shell group, including a worker that ignores SIGTERM", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "driftlock-command-"));
    try {
      const result = await runCommand(
        `node -e "process.on('SIGTERM',()=>{}); console.log('started'); setTimeout(() => require('fs').writeFileSync('late',''), 800)" & wait`,
        dir,
        { timeoutMs: 500 }
      );
      expect(result).toMatchObject({ ok: false, code: 124, timedOut: true });
      expect(result.stdout).toContain("started");
      expect(result.stderr).toContain("timed out after 500ms");
      await sleep(900);
      expect(await fs.readdir(dir)).toEqual([]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("checkQualityGateDisabled", () => {
  it("short-circuits when validation is disabled", () => {
    const result = checkQualityGateDisabled({
      build: { enabled: false },
      lint: { enabled: false },
      test: { enabled: false },
    });

    expect(result?.ok).toBe(true);
    expect(result?.attempts).toBe(0);
    expect(result?.summary).toMatch(/disabled/i);
  });

  it("returns null when any gate is enabled", () => {
    const result = checkQualityGateDisabled({
      build: { enabled: true },
      lint: { enabled: false },
      test: { enabled: false },
    });

    expect(result).toBeNull();
  });
});
