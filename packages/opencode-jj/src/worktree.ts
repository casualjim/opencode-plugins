import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Worktree } from "@opencode/plugin";
import type { WorktreeDefinition } from "@opencode/plugin/promise/worktree";
import { Schema } from "effect";
import { jjRoot, runJj } from "./jj.js";
import { exec } from "./process.js";

const markerFile = (directory: string) => join(directory, ".jj", "casualjim-opencode-worktree.json");
const decodeMarker = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  version: Schema.Literal(1),
  name: Schema.String,
  directory: Schema.String,
  canonical: Schema.String,
  initialCommit: Schema.String,
})));
const decodeWorkspace = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  name: Schema.String,
  root: Schema.NullOr(Schema.String),
})));

async function workspaceEntries(directory: string, signal?: AbortSignal) {
  const output = await runJj(directory, [
    "--ignore-working-copy", "workspace", "list",
    "-T", 'json({"name" => name, "root" => root}) ++ "\\n"',
  ], signal);
  return output.trimEnd().split("\n").filter(Boolean).map((line) => decodeWorkspace(line));
}

async function workingCommit(directory: string, signal?: AbortSignal) {
  return (await runJj(directory, ["log", "--no-graph", "-r", "@", "-T", "commit_id"], signal)).trim();
}

async function ownedWorkspace(directory: string, canonical: string) {
  try {
    const marker = decodeMarker(await readFile(markerFile(directory), "utf8"));
    if (marker.directory === directory && marker.canonical === canonical) return marker;
  } catch {
    // Missing or unreadable metadata doesn't establish ownership.
  }
  return undefined;
}

export function createJjWorktree(canonical: string): WorktreeDefinition {
  return {
    id: "opencode-jj",
    async create({ directory, sourceDirectory, branch }, { signal }) {
      const destination = join(await realpath(dirname(directory)), basename(directory));
      const name = `opencode-${randomUUID()}`;
      const revision = branch ? [`--revision=${branch}`] : [];
      signal.throwIfAborted();
      // Finish recording ownership once JJ changes the shared workspace registry.
      await runJj(sourceDirectory, ["workspace", "add", "--colocate", "--name", name, ...revision, "--", destination]);
      const initialCommit = await workingCommit(destination);
      await writeFile(markerFile(destination), JSON.stringify({
        version: 1, name, directory: destination, canonical, initialCommit,
      }), { flag: "wx" });
      return { directory: destination };
    },
    async list(sourceDirectory, { signal }) {
      if (!await jjRoot(sourceDirectory, signal)) return [];
      const entries = await workspaceEntries(sourceDirectory, signal);
      const managed = [];
      for (const { name, root } of entries) {
        if (!root || root === canonical) continue;
        if ((await ownedWorkspace(root, canonical))?.name === name) {
          managed.push({ directory: root, type: "worktree" } as const);
        }
      }
      return [{ directory: canonical, type: "root" }, ...managed];
    },
    async remove({ directory, force }, { signal }) {
      const target = resolve(directory);
      if (!(await lstat(target)).isDirectory() || (await realpath(target)) !== target || target === canonical) {
        throw new Error("Refusing to remove a symlink or the original JJ checkout");
      }
      const marker = await ownedWorkspace(target, canonical);
      const entries = await workspaceEntries(canonical, signal);
      const registered = entries.find((entry) => entry.root === target || entry.name === marker?.name);
      if (!marker || (registered && (registered.name !== marker.name || registered.root !== target))) {
        throw new Error("This JJ workspace is not managed by OpenCode");
      }
      if (!force) {
        if (!registered || await workingCommit(target, signal) !== marker.initialCommit) {
          throw new Worktree.OperationError({ message: "The JJ workspace has changed", forceRequired: true });
        }
        const untracked = await exec(target, "git", ["ls-files", "--others", "-z", "--", ".", ":(exclude,top).jj"], signal);
        if (untracked.code !== 0) throw new Error(untracked.stderr.trim() || "Could not check for untracked workspace files");
        if (untracked.stdout) {
          throw new Worktree.OperationError({ message: "The JJ workspace contains untracked or ignored files", forceRequired: true });
        }
      }
      signal.throwIfAborted();
      if (registered) await runJj(canonical, ["--ignore-working-copy", "workspace", "forget", "--", marker.name]);
      await rm(target, { recursive: true, force: true });
    },
  };
}
