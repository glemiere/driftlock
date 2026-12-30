import { spawn, spawnSync, type ChildProcess } from "node:child_process";

export type CommandResult = {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number;
  timedOut?: boolean;
};

type RunCommandOptions = {
  env?: NodeJS.ProcessEnv;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  input?: string;
  timeoutMs?: number;
  /** Retain the tail of each stream. Callbacks still receive the full output. */
  maxOutputChars?: number;
};

function captureOutput(maxChars = Infinity, callback?: (chunk: string) => void) {
  let text = "";
  let total = 0;
  return {
    append(chunk: string) {
      total += chunk.length;
      text += chunk;
      // Compact in batches to avoid copying the whole buffer on every write.
      if (text.length > 2 * maxChars) text = text.slice(text.length - maxChars);
      callback?.(chunk);
    },
    read() {
      if (total <= maxChars) return text;
      return `[${total - maxChars} earlier characters omitted]\n${text.slice(text.length - maxChars)}`;
    },
  };
}

function stopProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  // Killing just the shell leaves workers running and holding the output pipes.
  if (process.platform === "win32") {
    const kill = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      timeout: 5000,
      windowsHide: true,
    });
    if (kill.status !== 0) child.kill("SIGKILL");
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
  }
}

export async function runCommand(
  cmd: string,
  cwd: string,
  options: RunCommandOptions = {}
): Promise<CommandResult> {
  const { timeoutMs, maxOutputChars } = options;
  if (timeoutMs !== undefined &&
      (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)) {
    throw new RangeError("timeoutMs must be an integer from 1 to 2147483647.");
  }
  if (maxOutputChars !== undefined &&
      (!Number.isSafeInteger(maxOutputChars) || maxOutputChars <= 0)) {
    throw new RangeError("maxOutputChars must be a positive integer.");
  }
  return new Promise<CommandResult>((resolve) => {
    const child = spawn(cmd, {
      cwd,
      env: { ...process.env, ...(options.env ?? {}) },
      shell: true,
      detached: timeoutMs !== undefined && process.platform !== "win32",
    });

    const stdout = captureOutput(maxOutputChars, options.onStdout);
    const stderr = captureOutput(maxOutputChars, options.onStderr);
    child.stdout.setEncoding("utf8").on("data", stdout.append);
    child.stderr.setEncoding("utf8").on("data", stderr.append);

    let failure: string | undefined;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const stop = () => stopProcessTree(child);
    if (timeoutMs !== undefined) {
      process.once("exit", stop);
      timer = setTimeout(() => {
        timedOut = true;
        stop();
        // A worker may have detached from the group while inheriting our pipes.
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }, timeoutMs);
    }
    child.on("error", (error) => {
      failure = error.message;
    });
    child.stdin.on("error", (error) => {
      failure ??= `Failed to send command input: ${error.message}`;
    });
    child.stdin.end(options.input);

    child.once("close", (code, signal) => {
      clearTimeout(timer);
      process.off("exit", stop);
      if (timedOut) failure = `Command timed out after ${timeoutMs}ms.`;
      else if (signal) failure = `Command terminated by ${signal}.`;
      const exitCode = timedOut ? 124 : code ?? 1;
      const errors = stderr.read();
      resolve({
        ok: exitCode === 0 && !failure,
        stdout: stdout.read(),
        stderr: failure ? [errors, failure].filter(Boolean).join("\n") : errors,
        code: failure && exitCode === 0 ? 1 : exitCode,
        ...(timedOut ? { timedOut: true } : {}),
      });
    });
  });
}
