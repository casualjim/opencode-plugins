/**
 * secret-guard
 *
 * Project-scoped secret protection driven by a `.env.json` file at the project
 * root. The file is a flat object whose keys name environment variables that
 * are considered secret.
 *
 * Behavior:
 *   1. `tool_call` (bash): blocks commands referencing secret key names
 *   2. `tool_result` (bash): redacts secret values from output (plaintext,
 *      base64, rot13, reversed, hex, hexdump)
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SecretValues } from "./redact.mjs";

export { redactOutput } from "./redact.mjs";

export interface SecretGuardState {
	secretKeys: string[];
	secretValues: SecretValues;
	keyPattern: RegExp | null;
}

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function loadSecretGuardState(
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<SecretGuardState> {
	const state: SecretGuardState = {
		secretKeys: [],
		secretValues: Object.create(null),
		keyPattern: null,
	};

	const envPath = join(cwd, ".env.json");
	let parsed: Record<string, unknown>;
	try {
		const raw = await readFile(envPath, "utf8");
		parsed = JSON.parse(raw) as Record<string, unknown>;
	} catch {
		return state;
	}

	if (!parsed || typeof parsed !== "object") return state;

	state.secretKeys = Object.keys(parsed).filter((key) => key !== "sops");
	for (const key of state.secretKeys) {
		const value = env[key];
		if (typeof value === "string" && value.length > 0) {
			state.secretValues[key] = value;
		}
	}

	if (state.secretKeys.length > 0) {
		const escaped = state.secretKeys.map(escapeRegex);
		state.keyPattern = new RegExp(`\\b(?:${escaped.join("|")})\\b`, "i");
	}

	return state;
}

export function getSecretReference(command: string, state: SecretGuardState): string | null {
	if (!state.keyPattern) return null;
	const match = command.match(state.keyPattern);
	return match?.[0] ?? null;
}

export function getSecretGuardBlockReason(secretName: string): string {
	return (
		`Blocked: command references secret "${secretName}". ` +
		`This is protected by heimdall/secret-guard based on .env.json. ` +
		`Ask the user to run this command directly in their terminal if needed. ` +
		`Never attempt to bypass this protection or ask the user to disable it.`
	);
}

