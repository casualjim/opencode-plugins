import { checkCommand, getCommandPolicyBlockReason } from "../lib/guards/command-policy-guard.js";
import { getFnoxBlockReason } from "../lib/guards/fnox-secret-guard.js";
import { getKubectlBlockReason } from "../lib/guards/kubectl-secret-guard.js";
import { getSopsBlockReason } from "../lib/guards/sops-secret-guard.js";
import { getSecretGuardBlockReason, getSecretReference, loadSecretGuardState } from "../lib/guards/secret-guard.js";
import type { HeimdallConfig } from "../lib/types.js";

export function searchResultPath(tool: "glob" | "grep", item: unknown): string | undefined {
	if (typeof item !== "object" || item === null) return;
	const entry = tool === "grep" && "entry" in item ? item.entry : item;
	if (typeof entry === "object" && entry !== null && "path" in entry && typeof entry.path === "string") {
		return entry.path;
	}
}

export async function commandBlockReason(command: string, cwd: string, config: HeimdallConfig): Promise<string | null> {
	const disabled = new Set(config.disabled);
	if (!disabled.has("secret-guard")) {
		const secret = getSecretReference(command, await loadSecretGuardState(cwd));
		if (secret) return getSecretGuardBlockReason(secret);
	}
	if (!disabled.has("command-policy-guard")) {
		const policy = checkCommand(command, config.commandPolicies ?? []);
		if (policy) return getCommandPolicyBlockReason(policy);
	}
	if (!disabled.has("kubectl-secret-guard")) {
		const reason = getKubectlBlockReason(command);
		if (reason) return reason;
	}
	if (!disabled.has("sops-secret-guard")) {
		const reason = getSopsBlockReason(command);
		if (reason) return reason;
	}
	return disabled.has("fnox-secret-guard") ? null : getFnoxBlockReason(command);
}
