// Merged from https://github.com/ProbabilityEngineer/pi-jj-git-align (MIT)
// jj_vcs status/align_push, /jj-ensure, /jj-status, /jj-align-push, AGENTS.md guidance block.
// Renamed from jj-init to jj-ensure to avoid colliding with this package's colocated jj-init.

import { confirmUser, type Interaction } from "./interaction.js";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { exec } from "./process.js";

const disableMarker = ".pi-jujutsu-status-off";
const agentsJjBlockStart = "<!-- pi-jj-git-align:jjtips:start -->";
const agentsJjBlockEnd = "<!-- pi-jj-git-align:jjtips:end -->";
const agentsJjGuidance = `${agentsJjBlockStart}
## Jujutsu Version Control
- Use JJ for local work: \`jj status\`, \`jj diff\`, \`jj log\`, \`jj describe -m "message"\`, \`jj new <bookmark>\`, \`jj op log\`, and \`jj undo\`.
- Do not use Git staged-index workflows: no \`git add\`, \`git commit\`, \`git diff --cached\`, or \`git pull --rebase\`.
- After completing coherent agent-owned work in \`@\`, run \`jj describe -m "message"\`, move the target bookmark to \`@\`, then run \`jj new <bookmark>\` so \`@\` becomes an empty working-copy change and \`@-\` is the completed change.
- Avoid the footgun sequence \`jj new --no-edit\` followed by moving a bookmark to \`@-\` unless you have verified that \`@-\` is actually the completed change.
- Before declaring work pushed or clean, verify publish alignment: \`@\` is empty, \`@-\` is the completed change, the target bookmark plus \`<branch>@git\` and \`<branch>@origin\` point to \`@-\`, Git HEAD is attached to the branch, and \`git status --short --branch\` is clean.
- If \`jj status\` is dirty before you start, treat it as pre-existing user work unless explicitly told to continue it.
- For off-machine backup or publishing, prefer \`/jj-align-push [branch]\`; it can finish dirty described \`@\` by moving the bookmark to \`@\` and creating a fresh empty \`@\` on that bookmark.
${agentsJjBlockEnd}`;

type ChangeCounts = { added: number; modified: number; removed: number };
type RevInfo = {
	changeId: string;
	commitId: string;
	description: string;
	bookmarks: string[];
};

function run(cmd: string, args: string[], cwd: string): string | null {
	try {
		return execFileSync(cmd, args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5000,
		}).trim();
	} catch {
		return null;
	}
}

function runJjRead(args: string[], cwd: string): string | null {
	return run("jj", ["--ignore-working-copy", ...args], cwd);
}

function runGit(args: string[], cwd: string): string | null {
	return run("git", args, cwd);
}

function formatChangeSummary({
	added,
	modified,
	removed,
}: ChangeCounts): string {
	const parts: string[] = [];
	if (added) parts.push(`+${added}`);
	if (modified) parts.push(`~${modified}`);
	if (removed) parts.push(`-${removed}`);
	return parts.length > 0 ? parts.join("") : "clean";
}

function truncate(value: string, max = 44): string {
	return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function parseBookmarkNames(raw: string): string[] {
	return raw
		.split(/[\s,]+/)
		.map((part) => part.trim().replace(/[*:]+$/g, ""))
		.filter(Boolean);
}

function currentGitBranch(cwd: string): string | null {
	return runGit(["branch", "--show-current"], cwd);
}

function alignedRemoteBookmarksByLocal(
	cwd: string,
	commitId: string,
): Map<string, string[]> {
	const raw = runJjRead(["bookmark", "list", "--all"], cwd);
	const byLocal = new Map<string, string[]>();
	if (!raw) return byLocal;

	let localBookmark: string | null = null;
	for (const line of raw.split(/\r?\n/)) {
		const localMatch = line.match(/^(\S+):\s+\S+\s+(\S+)/);
		if (localMatch) {
			localBookmark = localMatch[1];
			continue;
		}

		const remoteMatch = line.match(/^\s+@([^:]+):\s+\S+\s+(\S+)/);
		if (!remoteMatch || !localBookmark) continue;
		const [, remote, remoteCommitId] = remoteMatch;
		if (remote === "git" || !commitId.startsWith(remoteCommitId)) continue;
		const names = byLocal.get(localBookmark) ?? [];
		names.push(`${localBookmark}@${remote}`);
		byLocal.set(localBookmark, names);
	}

	return byLocal;
}

function revInfo(cwd: string, rev: string): RevInfo | null {
	const changeId = runJjRead(
		["log", "-r", rev, "--no-graph", "-T", "change_id.short()"],
		cwd,
	);
	if (changeId === null) return null;
	const commitId =
		runJjRead(["log", "-r", rev, "--no-graph", "-T", "commit_id.short()"], cwd) ??
		"?";
	const rawDescription =
		runJjRead(["log", "-r", rev, "--no-graph", "-T", "description"], cwd) ?? "";
	const description = rawDescription.trim()
		? truncate(rawDescription.trim().split(/\r?\n/)[0])
		: "no desc";
	const localBookmarks = parseBookmarkNames(
		runJjRead(["log", "-r", rev, "--no-graph", "-T", "bookmarks"], cwd) ?? "",
	);
	const alignedRemotes = alignedRemoteBookmarksByLocal(cwd, commitId);
	const bookmarks = Array.from(
		new Set(
			localBookmarks.flatMap((bookmark) => [
				bookmark,
				...(alignedRemotes.get(bookmark) ?? []),
			]),
		),
	);
	return { changeId, commitId, description, bookmarks };
}

function countJjChanges(cwd: string): ChangeCounts {
	const status = runJjRead(["status", "--no-pager"], cwd) ?? "";
	const counts = { added: 0, modified: 0, removed: 0 };
	for (const line of status.split(/\r?\n/)) {
		if (line.startsWith("A ")) counts.added += 1;
		else if (line.startsWith("M ")) counts.modified += 1;
		else if (line.startsWith("R ") || line.startsWith("D "))
			counts.removed += 1;
	}
	return counts;
}

function isDirty(counts: ChangeCounts): boolean {
	return counts.added + counts.modified + counts.removed > 0;
}

function firstBookmark(info: RevInfo | null): string | undefined {
	return info?.bookmarks[0];
}

function resolveTargetBranch(
	cwd: string,
	current: RevInfo | null,
	parked: RevInfo | null,
): string | null {
	const gitBranch = currentGitBranch(cwd)?.trim();
	if (gitBranch) return gitBranch;
	return firstBookmark(current) ?? firstBookmark(parked) ?? null;
}

function sameCommit(left: RevInfo | null, right: RevInfo | null): boolean {
	return Boolean(left && right && left.commitId === right.commitId);
}

function alignmentWarnings(cwd: string, branch: string | null, parked: RevInfo | null, dirty: boolean): string[] {
	const warnings: string[] = [];
	if (dirty) return warnings;
	if (!parked || !branch) return warnings;

	const branchInfo = revInfo(cwd, branch);
	if (branchInfo && !sameCommit(branchInfo, parked)) warnings.push(`${branch}≠@-`);

	const gitBookmark = revInfo(cwd, `${branch}@git`);
	if (gitBookmark && !sameCommit(gitBookmark, parked)) warnings.push(`${branch}@git≠@-`);

	const originBookmark = revInfo(cwd, `${branch}@origin`);
	if (originBookmark && !sameCommit(originBookmark, parked)) warnings.push(`${branch}@origin≠@-`);

	const gitBranch = currentGitBranch(cwd)?.trim();
	if (!gitBranch) warnings.push("git HEAD detached");
	else if (gitBranch !== branch) warnings.push(`git HEAD≠${branch}`);

	return warnings;
}

function isValidBranchName(cwd: string, branch: string): boolean {
	return runGit(["check-ref-format", "--branch", branch], cwd) !== null;
}

export function buildJjStatus(
	cwd: string,
	sessionStart?: { changeId: string; dirty: boolean },
): { text: string; dirty: boolean; warning: boolean } | undefined {
	if (statusDisabled(cwd)) return;
	const current = revInfo(cwd, "@");
	if (!current) return undefined;
	const parked = revInfo(cwd, "@-");
	const counts = countJjChanges(cwd);
	const dirty = isDirty(counts);
	const statusText = formatChangeSummary(counts);
	const currentBookmark = current.bookmarks.join(",");
	const parkedBookmark = parked?.bookmarks.join(",") ?? "";
	const branch = resolveTargetBranch(cwd, current, parked);
	const branchHasBookmark =
		!branch ||
		current.bookmarks.includes(branch) ||
		parked?.bookmarks.includes(branch);
	const bookmarkWarning = !branchHasBookmark;
	const preexistingDirty = Boolean(
		dirty && sessionStart?.dirty && sessionStart.changeId === current.changeId,
	);
	const alignment = alignmentWarnings(cwd, branch, parked, dirty);
	const warningParts = [
		...(bookmarkWarning ? [`bkmrk≠${branch}`] : []),
		...(preexistingDirty ? ["preexisting dirty"] : []),
		...alignment,
	];
	const warningText = warningParts.join(" · ");

	const parkedText = parked
		? `@- ${parkedBookmark || "no bkmrk"} · ${parked.description !== "no desc" ? `"${parked.description}"` : "no desc"}`
		: "@- none";
	const currentText = dirty
		? `@ ${currentBookmark || "no bkmrk"} · ${current.description !== "no desc" ? `"${current.description}"` : "no desc"}`
		: `@ ${currentBookmark || "no bkmrk"}`;

	return {
		text: `${parkedText} · ${currentText} · ${statusText}${warningText ? ` · ${warningText}` : ""}`,
		dirty,
		warning: bookmarkWarning || preexistingDirty || alignment.length > 0,
	};
}

function statusDisabled(cwd: string): boolean {
	return existsSync(join(cwd, disableMarker));
}

function setStatusEnabled(cwd: string, enabled: boolean): string {
	const marker = join(cwd, disableMarker);
	if (enabled) {
		try {
			unlinkSync(marker);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
				throw error;
			}
		}
		return "jj statusline enabled";
	}
	writeFileSync(marker, "disabled\n");
	return "jj statusline disabled";
}

function toggleStatus(cwd: string): string {
	return setStatusEnabled(cwd, statusDisabled(cwd));
}

function ensureAgentsGuidance(cwd: string): string {
	const path = join(cwd, "AGENTS.md");
	const existing = existsSync(path)
		? readFileSync(path, "utf8")
		: "# Agent Instructions\n";
	let next: string;
	if (
		existing.includes(agentsJjBlockStart) &&
		existing.includes(agentsJjBlockEnd)
	) {
		next = existing.replace(
			new RegExp(`${agentsJjBlockStart}[\\s\\S]*?${agentsJjBlockEnd}`),
			agentsJjGuidance,
		);
	} else if (existing.includes("## Jujutsu Version Control")) {
		next = existing.replace(
			/## Jujutsu Version Control[\s\S]*?(?=\n## |\n<!-- END AGENT GUIDANCE -->|$)/,
			agentsJjGuidance,
		);
	} else {
		const suffix = existing.endsWith("\n") ? "" : "\n";
		next = `${existing}${suffix}\n${agentsJjGuidance}\n`;
	}
	if (next !== existing) {
		writeFileSync(path, next);
		return "AGENTS.md JJ guidance updated";
	}
	return "AGENTS.md JJ guidance already current";
}

export function publishStatus(cwd: string): { text: string; ok: boolean; branch: string | null } {
	const current = revInfo(cwd, "@");
	const parked = revInfo(cwd, "@-");
	const counts = countJjChanges(cwd);
	const dirty = isDirty(counts);
	const branch = resolveTargetBranch(cwd, current, parked);
	const warnings = alignmentWarnings(cwd, branch, parked, dirty);
	const lines = [
		"JJ publish alignment",
		`@ dirty: ${dirty ? formatChangeSummary(counts) : "no"}`,
		`@: ${current ? `${current.changeId} ${current.commitId} ${current.bookmarks.join(",") || "no bookmark"}` : "unavailable"}`,
		`@-: ${parked ? `${parked.changeId} ${parked.commitId} ${parked.bookmarks.join(",") || "no bookmark"} ${parked.description}` : "unavailable"}`,
		`branch: ${branch ?? "none"}`,
		`git HEAD: ${currentGitBranch(cwd)?.trim() || "detached"}`,
	];
	if (warnings.length) lines.push(`warnings: ${warnings.join("; ")}`);
	else lines.push("warnings: none");
	const ok = !dirty && Boolean(branch && parked) && warnings.length === 0;
	lines.push(`aligned: ${ok ? "yes" : "no"}`);
	return { text: lines.join("\n"), ok, branch };
}

export function statusBaseline(cwd: string) {
	const current = revInfo(cwd, "@");
	return current ? { changeId: current.changeId, dirty: isDirty(countJjChanges(cwd)) } : undefined;
}

export async function ensureJj(cwd: string, ctx: Interaction) {
	const root = runJjRead(["root"], cwd);
	const gitRoot = runGit(["rev-parse", "--show-toplevel"], cwd);
	if (!root && !gitRoot) {
		ctx.ui.notify("Current directory is not a Git or JJ repo", "warning");
		return;
	}
	const directory = root ?? gitRoot;
	if (!directory) return;
	if (!root) {
		const result = await exec(directory, "jj", ["git", "init", "--colocate", directory]);
		if (result.code !== 0) {
			ctx.ui.notify(result.stderr, "error");
			return;
		}
	}
	ctx.ui.notify(`${root ? "jj already initialized" : "Initialized jj repo (colocated with git)"}\n${ensureAgentsGuidance(directory)}`, "info");
}

export function commandStatus(cwd: string, args: string, ctx: Interaction) {
	const mode = args.trim().toLowerCase();
	const result = mode === "on" || mode === "enable"
		? setStatusEnabled(cwd, true)
		: mode === "off" || mode === "disable"
			? setStatusEnabled(cwd, false)
			: toggleStatus(cwd);
	ctx.ui.notify(result, "info");
}

export async function alignPush(cwd: string, args: string, ctx: Interaction) {
	// Snapshot edits before deciding whether @ or @- is the publish target.
	await exec(cwd, "jj", ["status"]);
	const current = revInfo(cwd, "@");
	const parked = revInfo(cwd, "@-");
	const dirty = isDirty(countJjChanges(cwd));
	const branch = args.trim().split(/\s+/)[0] || resolveTargetBranch(cwd, current, parked);
	if (!branch || !isValidBranchName(cwd, branch)) {
		ctx.ui.notify(branch ? `Invalid Git branch name: ${branch}` : "No Git branch or JJ bookmark found. Provide /jj-align-push <branch>.", "warning");
		return;
	}
	const targetRev = dirty ? "@" : "@-";
	const target = dirty ? current : parked;
	if (!target) {
		ctx.ui.notify(`No JJ ${targetRev} target found for alignment`, "warning");
		return;
	}
	if (!await confirmUser(ctx, "Align and push to GitHub?",
		`Move/create bookmark ${branch} at ${targetRev} ${target.changeId} "${target.description}"${dirty ? `, run jj new ${branch}` : ""}, export/import Git, attach Git HEAD to ${branch}, and run git push origin ${branch}?`)) return;

	await exec(cwd, "jj", ["status"]);
	if (!sameCommit(revInfo(cwd, targetRev), target)) throw new Error("The JJ revision changed while awaiting confirmation; retry the command.");
	const runChecked = async (program: string, parameters: string[]) => {
		const result = await exec(cwd, program, parameters);
		if (result.code !== 0) throw new Error(result.stderr.trim() || `${program} ${parameters.join(" ")} failed`);
	};
	const bookmark = runJjRead(["bookmark", "list", branch], cwd);
	await runChecked("jj", bookmark?.includes(`${branch}:`)
		? ["bookmark", "move", branch, "--to", target.commitId]
		: ["bookmark", "create", branch, "-r", target.commitId]);
	if (dirty) await runChecked("jj", ["new", branch]);
	await runChecked("jj", ["git", "export"]);
	await runChecked("git", ["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
	await runChecked("git", ["push", "origin", branch]);
	await runChecked("jj", ["git", "import"]);
	ctx.ui.notify(`Aligned and pushed ${branch}.\n\n${publishStatus(cwd).text}`, "info");
}
