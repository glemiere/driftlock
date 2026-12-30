import { execFile } from "node:child_process";

// Keep paths, branch names and model output out of the shell. Buffering bytes
// through execFile also preserves filenames across UTF-8 stream boundaries.
export function runGitTool(tool: "git" | "gh", cwd: string, args: string[], index?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      tool,
      args,
      {
        cwd,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, ...(index && { GIT_INDEX_FILE: index }), GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
      },
      (error, stdout, stderr) => {
        if (error) {
          const reason = error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
            ? "Output exceeded the 64 MiB limit."
            : stderr.trim() || stdout.trim() || error.message;
          reject(new Error(`${tool} ${args[0]} failed: ${reason}`));
          return;
        }
        resolve(stdout);
      }
    );
    child.stdin?.end();
  });
}

export function git(cwd: string, args: string[]): Promise<string> {
  return runGitTool("git", cwd, args);
}
