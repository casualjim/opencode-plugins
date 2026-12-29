import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { buildSandboxPolicy, normalizeSandboxConfig } from "../lib/sandbox/config.js";
import { prepareSandboxShell, resolveHeimdallSandboxBinary } from "../lib/sandbox/runtime.js";
import type { HeimdallConfig } from "../lib/types.js";
import { SandboxSessions, type Operation } from "../src/sandbox-session.js";

let cwd: string;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "opencode-heimdall-test-")); });
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function effective(sandbox: HeimdallConfig["sandbox"]) {
	return { config: { sandbox }, defaultConfigPath: "", userConfigPath: undefined, projectConfigPath: undefined, migrationErrors: [] };
}

describe("native sandbox policy", () => {
	test("defaults to disabled without hidden paths in the normalized policy", () => {
		const config = normalizeSandboxConfig();
		expect(config.enabled).toBe(false);
		expect(config.policy.filesystem?.deny).toBeUndefined();
	});

	test("keeps plugin-local settings outside the native policy", () => {
		const config = normalizeSandboxConfig({
			enabled: false,
			binaryPath: "/custom/heimdall-sandbox",
			useDefaultFilesystemDeny: false,
			network: "host",
			proc: "default",
			env: { deny: ["GITHUB_TOKEN"] },
			filesystem: { writable: ["."] },
			gpgAgent: true,
		});
		expect(config.enabled).toBe(false);
		expect(config.binaryPath).toBe("/custom/heimdall-sandbox");
		expect(config.policy).toEqual({
			network: "host",
			proc: "default",
			env: { deny: ["GITHUB_TOKEN"] },
			filesystem: { writable: ["."] },
			gpgAgent: true,
		});
	});

	test("does not forward fields removed from the old policy", () => {
		const config = normalizeSandboxConfig({
			enabled: true,
			networkAccess: false,
			writableRoots: ["."],
			systemPaths: ["/usr"],
			etcReal: ["/etc/hosts"],
			etcSynthetic: { "/etc/passwd": "synthetic" },
			envAllowlist: ["PATH"],
			extraReadPaths: ["/opt"],
		});
		expect(config).toEqual({ enabled: true, policy: { filesystem: {} } });
	});

	test("combines native fields with the runtime command", () => {
		const policy = {
			network: "host",
			proc: "default",
			env: { deny: ["GITHUB_TOKEN"] },
			filesystem: {
				deny: ["**/.env*", "!**/.env.example"],
				writable: ["."],
				virtual: { "/etc/hosts": "127.0.0.1 localhost\n" },
			},
			gpgAgent: true,
		};
		const config = normalizeSandboxConfig({ ...policy, enabled: true, binaryPath: "/custom/heimdall-sandbox" });
		expect(buildSandboxPolicy(config, cwd, "printf hello")).toEqual({
			...policy, cwd, command: ["bash", "-c", "printf hello"], stdio: "piped",
		});
	});

	test("migrates the legacy filesystem fields in memory and on disk", () => {
		const path = join(cwd, "heimdall.json");
		const sandbox = { enabled: true, paths: {
			"~/github": { mode: "write" },
			"~/.ssh": { mode: "deny" },
			"~/Private": { mode: "deny" },
			"~/public": { mode: "read" },
		} };
		writeFileSync(path, JSON.stringify({ sandbox }));
		const filesystem = { deny: ["~/.ssh", "~/Private"], writable: ["~/github"] };
		expect(normalizeSandboxConfig(sandbox, path).policy.filesystem).toEqual(filesystem);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ sandbox: { enabled: true, filesystem } });
	});

	test("keeps the explicit filesystem config even if legacy paths exist", () => {
		const filesystem = { deny: ["~/new"], writable: ["."] };
		expect(normalizeSandboxConfig({
			enabled: true,
			paths: { "~/old": { mode: "deny" } },
			filesystem,
		}).policy.filesystem).toEqual(filesystem);
	});
});

describe("OpenCode shell launcher", () => {
	test("prefers an explicit native binary", () => {
		expect(resolveHeimdallSandboxBinary("/custom/heimdall-sandbox")).toEqual({
			binaryPath: "/custom/heimdall-sandbox", found: true, source: "config",
		});
	});

	test("resolves the packaged runtime before PATH", () => {
		const result = resolveHeimdallSandboxBinary();
		expect(result).toMatchObject({ found: true, source: "npm" });
		expect(result.binaryPath).toContain("@casualjim/heimdall-sandbox");
	});

	test("uses the exec --policy - interface without rewriting the command", () => {
		const binaryPath = join(cwd, "record-sandbox-policy");
		writeFileSync(binaryPath, "#!/bin/sh\nprintf '%s\\n' \"$@\"\npwd -P\ncat\n", { mode: 0o700 });
		const command = "printf hello";
		const invocation = { cwd, command, shell: "/bin/sh", env: {} };
		const config = normalizeSandboxConfig({ enabled: true, binaryPath, network: "none", filesystem: { writable: ["."] } });

		prepareSandboxShell(invocation, config, cwd);
		expect(invocation.command).toBe(command);

		const result = spawnSync(invocation.shell, ["-c", invocation.command], { cwd, env: invocation.env, encoding: "utf8" });
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
		const [exec, option, stdin, workdir, document] = result.stdout.trimEnd().split("\n");
		expect([exec, option, stdin]).toEqual(["exec", "--policy", "-"]);
		const { cwd: _cwd, ...policy } = buildSandboxPolicy(config, cwd, command);
		expect(workdir).toBe(realpathSync(cwd));
		expect(JSON.parse(document!)).toEqual(policy);
	});

	test("reports a missing binary instead of executing on the host", () => {
		const config = normalizeSandboxConfig({ enabled: true, binaryPath: join(cwd, "missing") });
		const invocation = { cwd, command: "printf hello", shell: "/bin/sh", env: {} };
		expect(() => prepareSandboxShell(invocation, config, cwd)).toThrow("Cannot launch heimdall sandbox");
	});

	test("preserves the selected host shell and environment when disabled", () => {
		const invocation = { cwd, command: "printf hello", shell: "/bin/zsh", env: { TERM: "dumb" } };
		const original = structuredClone(invocation);
		prepareSandboxShell(invocation, normalizeSandboxConfig({ enabled: false }), cwd);
		expect(invocation).toEqual(original);
	});
});

describe("OpenCode filesystem and session controls", () => {
	interface FileCase {
		name: string;
		sandbox?: HeimdallConfig["sandbox"];
		path: string;
		operation?: Operation;
		denied: boolean;
	}

	const cases: FileCase[] = [
		{ name: "denied read", path: "~/Private/note.txt", sandbox: { filesystem: { deny: ["~/Private"] } }, denied: true },
		{ name: "no implicit deny", path: "~/.ssh/example", denied: false },
		{ name: "allowed read", path: "./src/index.ts", sandbox: { filesystem: { writable: ["."] } }, denied: false },
		{ name: "default read-only", path: "./src/index.ts", operation: "write", denied: true },
		{ name: "allowed write", path: "./src/index.ts", operation: "write", sandbox: { filesystem: { writable: ["."] } }, denied: false },
		{ name: "non-writable path", path: "./README.md", operation: "write", sandbox: { filesystem: { writable: ["src"] } }, denied: true },
		{ name: "deny precedes writable", path: "./private/note.txt", operation: "write", sandbox: { filesystem: { deny: ["private"], writable: ["."] } }, denied: true },
		{ name: "disabled sandbox", path: "./anywhere", operation: "write", sandbox: { enabled: false }, denied: false },
		{ name: "deny glob", path: "./.env.production", sandbox: { filesystem: { deny: ["**/.env*"] } }, denied: true },
		{ name: "negated glob", path: "./.env.example", sandbox: { filesystem: { deny: ["**/.env*", "!**/.env.example"] } }, denied: false },
		{ name: "absolute deny", path: "~/.config/other/data", sandbox: { filesystem: { deny: ["~/.config", "!~/.config/heimdall"] } }, denied: true },
		{ name: "negated absolute deny", path: "~/.config/heimdall/config.json", sandbox: { filesystem: { deny: ["~/.config", "!~/.config/heimdall"] } }, denied: false },
		{ name: "a negated absolute path does not cancel unrelated glob rules", path: "./fnox.toml", sandbox: { filesystem: { deny: ["fnox.*", "!~/.docker"] } }, denied: true },
		{ name: "negated absolute patterns stay out of glob matching", path: "~/.docker/config.json", sandbox: { filesystem: { deny: ["fnox.*", "!~/.docker"] } }, denied: false },
	];

	test.each(cases)("$name", ({ sandbox, path, operation = "read", denied }) => {
		const sessions = new SandboxSessions(cwd, false);
		const config = sessions.config(effective({ enabled: true, ...sandbox }), "session");
		expect(Boolean(sessions.blockReason("session", config, path, operation))).toBe(denied);
	});

	test("rereads deny and writable fragments on the next call", () => {
		const sessions = new SandboxSessions(cwd, false);
		const config = sessions.config(effective({ enabled: true }), "session");
		expect(sessions.blockReason("session", config, "notes.txt", "read")).toBeUndefined();
		expect(sessions.blockReason("session", config, "src/index.ts", "write")).toContain("denied");
		writeFileSync(join(cwd, ".heimdall-deny"), "# comment\n\nnotes.txt\n");
		writeFileSync(join(cwd, ".heimdall-write"), "src/**\n");
		expect(sessions.blockReason("session", config, "notes.txt", "read")).toContain("denied");
		expect(sessions.blockReason("session", config, "src/index.ts", "write")).toBeUndefined();
		expect(sessions.blockReason("session", config, "README.md", "write")).toContain("denied");
	});

	test("session toggles do not affect other sessions", () => {
		const sessions = new SandboxSessions(cwd, false);
		const config = effective({ enabled: true, filesystem: { deny: ["private"] } });
		sessions.setMode("one", false);
		expect(sessions.blockReason("one", sessions.config(config, "one"), "private/note.txt", "read")).toBeUndefined();
		expect(sessions.config(config, "two").enabled).toBe(true);
		sessions.setMode("one", true);
		expect(sessions.blockReason("one", sessions.config(config, "one"), "private/note.txt", "read")).toContain("denied");
	});

	test("explicitly enables a sandbox disabled by default or by the plugin option", () => {
		const sessions = new SandboxSessions(cwd, true);
		expect(sessions.config(effective({ enabled: true })).enabled).toBe(false);
		sessions.setMode("one", true);
		expect(sessions.config(effective({ enabled: false }), "one").enabled).toBe(true);
		expect(sessions.config(effective({ enabled: true }), "two").enabled).toBe(false);
	});

	test("an approval covers only the requested operation, path, and session", () => {
		const sessions = new SandboxSessions(cwd, false);
		const path = "~/Private/note.txt";
		const target = sessions.approvalPath(path, "read")!;
		const filesystem = { deny: ["~/Private"], grants: { [target]: "write" } };
		const policy = effective({ enabled: true, filesystem });
		const config = sessions.config(policy);
		expect(config.policy.filesystem).toEqual({ deny: ["~/Private"] });
		expect(sessions.blockReason("one", config, path, "read")).toContain("heimdall-allow");
		expect(sessions.approveResolved("one", "read", target)).toBe(true);
		expect(sessions.blockReason("one", config, path, "read")).toBeUndefined();
		expect(sessions.blockReason("one", config, path, "write")).toContain("denied");
		expect(sessions.blockReason("two", config, path, "read")).toContain("denied");
		expect(sessions.blockReason("one", config, "~/Private/other.txt", "read")).toContain("denied");
		const approved = sessions.config(policy, "one");
		expect(approved.policy.filesystem?.grants).toEqual({ [target]: "read" });
		expect(sessions.blockReason("two", approved, path, "read")).toContain("denied");
		expect(sessions.config(policy, "two").policy.filesystem?.grants).toBeUndefined();
		sessions.clear("one");
		expect(sessions.blockReason("one", approved, path, "read")).toContain("denied");
	});
});
