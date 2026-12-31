import { exec } from "./process.js";

export async function jjRoot(directory: string, signal?: AbortSignal) {
  const result = await exec(directory, "jj", ["--no-pager", "root"], signal);
  return result.code === 0 ? result.stdout.trimEnd() : undefined;
}

export async function runJj(directory: string, args: string[], signal?: AbortSignal) {
  const result = await exec(directory, "jj", ["--no-pager", "--color=never", "--quiet", ...args], signal);
  if (result.code !== 0) throw new Error(result.stderr.trim() || `jj ${args[0]} failed`);
  return result.stdout;
}
