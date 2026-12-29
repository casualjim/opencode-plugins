import { constants, accessSync, existsSync } from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSandboxPolicy } from "./config.js";
import type { NormalizedSandboxConfig } from "./types.js";

export const MISSING_BINARY_MESSAGE =
	"heimdall sandbox: heimdall-sandbox binary not found on PATH. " +
	"Install it with Homebrew from the casualjim tap, install @casualjim/heimdall-sandbox with npm, " +
	"or run via npx @casualjim/heimdall-sandbox. You can also set sandbox.binaryPath.";

export interface SandboxBinaryResolution {
	binaryPath: string;
	found: boolean;
	source: "config" | "npm" | "path" | "default";
}

export function resolveHeimdallSandboxBinary(configuredBinaryPath?: string): SandboxBinaryResolution {
	if (configuredBinaryPath?.trim()) {
		return { binaryPath: configuredBinaryPath.trim(), found: true, source: "config" };
	}

	try {
		const candidate = fileURLToPath(import.meta.resolve("@casualjim/heimdall-sandbox/bin/heimdall-sandbox.js"));
		if (existsSync(candidate)) return { binaryPath: candidate, found: true, source: "npm" };
	} catch {
		// Wrapper package not installed with this extension.
	}

	for (const pkg of [
		"@casualjim/heimdall-sandbox-darwin-arm64",
		"@casualjim/heimdall-sandbox-linux-x64",
		"@casualjim/heimdall-sandbox-linux-arm64",
	]) {
		try {
			const candidate = fileURLToPath(import.meta.resolve(`${pkg}/bin/heimdall-sandbox`));
			if (existsSync(candidate)) return { binaryPath: candidate, found: true, source: "npm" };
		} catch {
			// Platform package not installed or not directly resolvable from this extension.
		}
	}

	const binaryName = "heimdall-sandbox";
	const pathEnv = process.env.PATH ?? "";
	for (const dir of pathEnv.split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, binaryName);
		if (existsSync(candidate)) return { binaryPath: candidate, found: true, source: "path" };
	}

	return { binaryPath: binaryName, found: false, source: "default" };
}

interface ShellInvocation {
	command: string;
	cwd: string;
	shell: string;
	env: NodeJS.ProcessEnv;
}

const sandboxShell = fileURLToPath(new URL("../../bin/bash", import.meta.url));

export function prepareRedactingShell(invocation: ShellInvocation, secretKeys: string[]): void {
	if (secretKeys.length === 0) return;
	const shell = basename(invocation.shell);
	if (!["bash", "dash", "sh", "zsh"].includes(shell)) {
		throw new Error(`Heimdall shell output redaction does not support ${JSON.stringify(shell)}.`);
	}
	if (invocation.shell !== sandboxShell) {
		delete invocation.env.HEIMDALL_SANDBOX_BINARY;
		delete invocation.env.HEIMDALL_SANDBOX_POLICY;
		delete invocation.env.HEIMDALL_SANDBOX_COMMAND;
		invocation.env.HEIMDALL_HOST_SHELL = invocation.shell;
		invocation.shell = fileURLToPath(new URL(`../../bin/${shell}`, import.meta.url));
	}
	invocation.env.HEIMDALL_REDACT_KEYS = JSON.stringify(secretKeys);
}

export function prepareSandboxShell(
	invocation: ShellInvocation,
	config: NormalizedSandboxConfig,
	defaultCwd: string,
): void {
	if (!config.enabled) return;

	const binary = resolveHeimdallSandboxBinary(config.binaryPath);
	if (!binary.found) throw new Error(MISSING_BINARY_MESSAGE);

	const binaryPath = resolve(defaultCwd, binary.binaryPath);
	try {
		accessSync(binaryPath, constants.X_OK);
		accessSync(sandboxShell, constants.X_OK);
	} catch (cause) {
		throw new Error(`Cannot launch heimdall sandbox with binary ${JSON.stringify(binaryPath)}.`, { cause });
	}

	// Preserve the original command for OpenCode's permission scanner and history.
	// The launcher is named bash so OpenCode selects the same syntax the policy executes.
	// OpenCode resolves the requested working directory after this hook.
	// The native sandbox inherits the actual working directory of the launcher.
	const { cwd: _cwd, ...policy } = buildSandboxPolicy(config, defaultCwd, invocation.command);
	invocation.shell = sandboxShell;
	delete invocation.env.HEIMDALL_HOST_SHELL;
	delete invocation.env.HEIMDALL_REDACT_KEYS;
	invocation.env.HEIMDALL_SANDBOX_BINARY = binaryPath;
	invocation.env.HEIMDALL_SANDBOX_POLICY = JSON.stringify(policy);
	invocation.env.HEIMDALL_SANDBOX_COMMAND = invocation.command;
}
