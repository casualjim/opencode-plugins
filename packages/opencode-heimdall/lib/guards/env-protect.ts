/**
 * env-protect
 *
 * Blocks `read` tool calls that target `.env` files.
 * Allows through example/template variants (.env.example, .env.sample, etc.)
 */

import { basename } from "node:path";

const EXAMPLE_SUFFIXES = ["example", "sample", "template", "dist", "defaults"];

function isExampleVariant(name: string): boolean {
	const lower = name.toLowerCase();
	return EXAMPLE_SUFFIXES.some(
		(suffix) => lower.endsWith(`.${suffix}`) || lower.includes(`.${suffix}.`),
	);
}

export function isDotenvPath(rawPath: string): boolean {
	const path = rawPath.replace(/^@/, "");
	const name = basename(path).toLowerCase();

	// fnox is a secrets manager (sops-like); its project files hold secret
	// values/refs. Cover both bare and dot-prefixed variants: fnox.toml,
	// .fnox.toml, fnox.<profile>.toml, .fnox.local.toml, ...
	if (name === "fnox.toml" || name === ".fnox.toml") return true;
	if (
		(name.startsWith("fnox.") || name.startsWith(".fnox.")) &&
		name.endsWith(".toml")
	)
		return true;

	if (name === ".env" || name === ".envrc") return true;
	if (name.startsWith(".env.")) return !isExampleVariant(name);
	if (name.endsWith(".env")) return !isExampleVariant(name);

	return false;
}

export function getEnvProtectBlockReason(path: string): string {
	return `Blocked: reading dotenv or fnox file ${JSON.stringify(path)} is forbidden by heimdall/env-protect.`;
}
