import type { VcsDefinition, VcsDiffInput } from "@opencode/plugin/promise/vcs";
import { Schema } from "effect";
import { runJj } from "./jj.js";

const defaultBase = "trunk()";
const fileChange = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  file: Schema.String,
  status: Schema.Literals(["added", "removed", "modified", "renamed", "copied"]),
})));

function lineCounts(patch: string) {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@ ")) inHunk = true;
    else if (inHunk && line.startsWith("+")) additions++;
    else if (inHunk && line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

export function createJjVcs(directory: string): VcsDefinition {
  const run = (args: string[], signal: AbortSignal) => runJj(directory, args, signal);

  async function changes(
    { mode, base, context, maxOutputBytes }: Pick<VcsDiffInput, "mode" | "base" | "context" | "maxOutputBytes">,
    signal: AbortSignal,
  ) {
    if (maxOutputBytes <= 0) return [];
    // Pin the operation after snapshotting so the file list and patches see the same changes.
    if (mode !== "committed") await run(["log", "--no-graph", "-r", "@", "-T", '""'], signal);
    const operation = await run(["op", "log", "--no-graph", "-n", "1", "-T", "id"], signal);
    const range = mode === "working"
      ? ["-r", "@"]
      : [`--from=${base ?? defaultBase}`, "--to", mode === "committed" ? "@-" : "@"];
    const args = ["--at-operation", operation.trim(), "diff", ...range];
    const entries = await run([...args, "-T", 'json({"file" => path, "status" => status}) ++ "\\n"'], signal);
    const result = [];
    let remaining = maxOutputBytes;
    for (const line of entries.trimEnd().split("\n").filter(Boolean)) {
      const change = fileChange(line);
      const patch = await run([...args, "--git", "--context", String(context), "--", `root-file:${JSON.stringify(change.file)}`], signal);
      const bytes = Buffer.byteLength(patch);
      if (bytes > remaining) break;
      remaining -= bytes;
      const status = change.status === "added" ? "added" : change.status === "removed" ? "deleted" : "modified";
      result.push({ file: change.file, patch, ...lineCounts(patch), status } as const);
    }
    return result;
  }

  return {
    id: "jj",
    name: "Jujutsu",
    async info(_input, { signal }) {
      const current = await run([
        "--ignore-working-copy", "log", "--no-graph", "-n", "1",
        "-r", "coalesce(heads(ancestors(@) & bookmarks()), @)",
        "-T", 'if(local_bookmarks, local_bookmarks.map(|bookmark| bookmark.name()).join(" "), change_id.shortest(8))',
      ], signal);
      return { provider: "jj", branch: { current: current.trim(), default: defaultBase } };
    },
    async base() {
      return { name: defaultBase, ref: defaultBase, source: "default" };
    },
    async branches({ search, limit }, { signal }) {
      const output = await run(["--ignore-working-copy", "bookmark", "list", "-T", 'name ++ "\\0"'], signal);
      const names = [...new Set(output.split("\0").filter(Boolean))];
      return names.filter((name) => !search || name.includes(search)).slice(0, limit);
    },
    async status(_input, { signal }) {
      const files = await changes({ mode: "working", context: 0, maxOutputBytes: Infinity }, signal);
      return files.map(({ file, additions, deletions, status }) => ({ file, additions, deletions, status }));
    },
    diff(input, { signal }) {
      return changes(input, signal);
    },
  };
}
