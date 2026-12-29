import { execFile } from "node:child_process";

export function exec(directory: string, program: string, args: string[], signal?: AbortSignal) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(program, args, {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120_000,
      signal,
    }, (error, stdout, stderr) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      resolve({
        code: error ? typeof error.code === "number" ? error.code : 1 : 0,
        stdout,
        stderr: stderr || error?.message || "",
      });
    });
  });
}
