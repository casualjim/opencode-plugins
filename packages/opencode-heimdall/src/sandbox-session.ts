import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { EffectiveConfig } from "../lib/heimdall-config.js";
import { normalizeSandboxConfig } from "../lib/sandbox/config.js";
import { isDenied, isWritable } from "../lib/sandbox/filesystem-policy.js";
import type { NormalizedSandboxConfig } from "../lib/sandbox/types.js";

export type Operation = "read" | "write";

export function localPath(cwd: string, path: string): string | undefined {
	const local = path.startsWith("local:") ? path.slice("local:".length) : path;
	if (/^[\w.-]{2,}:/.test(local)) return undefined;
	return resolve(cwd, local.replace(/^~(?=\/|$)/, homedir()));
}

function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		const parent = dirname(path);
		return parent === path ? path : join(canonicalPath(parent), basename(path));
	}
}

export class SandboxSessions {
	private readonly modes = new Map<string, boolean>();
	private readonly approvals = new Map<string, Map<string, Operation>>();

	constructor(readonly cwd: string, readonly disabledByOption: boolean) {}

	config(effective: EffectiveConfig, sessionID?: string): NormalizedSandboxConfig {
		const sandbox = normalizeSandboxConfig(effective.config.sandbox);
		const approvals = sessionID ? this.approvals.get(sessionID) : undefined;
		if (approvals?.size) {
			sandbox.policy.filesystem = {
				...sandbox.policy.filesystem,
				grants: Object.fromEntries(approvals),
			};
		}
		return {
			...sandbox,
			enabled: (sessionID ? this.modes.get(sessionID) : undefined) ?? (!this.disabledByOption && sandbox.enabled),
		};
	}

	setMode(sessionID: string, enabled: boolean): void {
		this.modes.set(sessionID, enabled);
	}

	clear(sessionID: string): void {
		this.modes.delete(sessionID);
		this.approvals.delete(sessionID);
	}

	approvalPath(path: string, operation: Operation): string | undefined {
		const absolute = localPath(this.cwd, path);
		if (!path.trim() || absolute === undefined) return;
		try {
			const metadata = statSync(absolute, { throwIfNoEntry: false });
			if (metadata ? !metadata.isFile() : operation === "write") return;
			const target = metadata ? realpathSync(absolute) : canonicalPath(absolute);
			for (const entry of [relative(this.cwd, absolute), relative(canonicalPath(this.cwd), target)]) {
				const root = entry.split("/", 1)[0]!;
				if ([".git", ".agents", ".pi"].includes(root) || root.startsWith(".heimdall-")) return;
			}
			return target;
		} catch {
			return;
		}
	}

	approveResolved(sessionID: string, operation: Operation, target: string): boolean {
		if (this.approvalPath(target, operation) !== target) return false;
		const allowed = this.approvals.get(sessionID) ?? new Map<string, Operation>();
		if (allowed.get(target) !== "write") allowed.set(target, operation);
		this.approvals.set(sessionID, allowed);
		return true;
	}

	blockReason(sessionID: string, sandbox: NormalizedSandboxConfig, path: string, operation: Operation): string | undefined {
		if (!sandbox.enabled) return;
		const absolute = localPath(this.cwd, path);
		if (absolute === undefined) return "Heimdall cannot verify this path on another environment.";
		const canonical = canonicalPath(absolute);
		const fs = sandbox.policy.filesystem;
		const approved = this.approvals.get(sessionID)?.get(canonical);
		const grant = approved && !Object.hasOwn(fs?.virtual ?? {}, canonical) &&
			this.approvalPath(canonical, approved) === canonical ? approved : undefined;
		if (grant === "write" || (grant === "read" && operation === "read")) return;
		const denied = grant === "read" || isDenied(fs, this.cwd, absolute) || isDenied(fs, this.cwd, canonical);
		const writable = operation === "read" ||
			(isWritable(fs, this.cwd, absolute) && isWritable(fs, this.cwd, canonical));
		if (denied || !writable) {
			return `Blocked: ${operation} access to ${JSON.stringify(path)} denied by Heimdall sandbox policy. ` +
				`If needed, request session-scoped approval with heimdall-allow.`;
		}
	}
}
