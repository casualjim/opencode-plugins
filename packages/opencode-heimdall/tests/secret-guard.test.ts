import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { loadSecretGuardState, redactOutput } from "../lib/guards/secret-guard.js";
import type { HeimdallConfig } from "../lib/types.js";
import { commandBlockReason } from "../src/guards.js";

let cwd: string;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "opencode-secret-guard-")); });
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const value = "fixture-value";
const secret = { TEST_TOKEN: value };
const assignment = `TEST_TOKEN=${value}`;

test.each([
	{ format: "plaintext value", text: value },
	{ format: "plaintext assignment", text: assignment },
	{ format: "base64 assignment", text: Buffer.from(assignment).toString("base64") },
	{ format: "base64 assignment with newline", text: Buffer.from(`${assignment}\n`).toString("base64") },
	{ format: "ROT13 assignment", text: "GRFG_GBXRA=svkgher-inyhr" },
	{ format: "reversed assignment", text: assignment.split("").reverse().join("") },
	{ format: "hex assignment", text: Buffer.from(assignment).toString("hex") },
	{ format: "multiline hexdump", text: "00000000  |TEST_TOKEN=fix|\n0000000e  |ture-value|" },
])("redacts a $format", ({ text }) => {
	expect(redactOutput(text, secret)).toBe("[REDACTED]");
});

test("leaves unrelated output intact and redacts obvious credential assignments", () => {
	expect(redactOutput("job finished", secret)).toBe("job finished");
	expect(redactOutput("OTHER_TOKEN=example", {})).toBe("OTHER_TOKEN=[REDACTED]");
});

test("reads secret names but obtains values only from the supplied environment", async () => {
	writeFileSync(join(cwd, ".env.json"), '{"TEST_TOKEN":"ignored value","sops":{}}');
	const state = await loadSecretGuardState(cwd, secret);
	expect(state.secretKeys).toEqual(["TEST_TOKEN"]);
	expect(state.secretValues).toEqual(secret);
});

test.each([
	{ guard: "secret-guard", command: "printf TEST_TOKEN" },
	{ guard: "command-policy-guard", command: "cargo test" },
	{ guard: "kubectl-secret-guard", command: "kubectl get secrets" },
	{ guard: "sops-secret-guard", command: "sops decrypt fixture.yaml" },
	{ guard: "fnox-secret-guard", command: "fnox get FIXTURE" },
])("enforces and honors opt-out for $guard", async ({ guard, command }) => {
	writeFileSync(join(cwd, ".env.json"), '{"TEST_TOKEN":true}');
	const config: HeimdallConfig = {
		commandPolicies: [{ name: "use-mise", blocked: ["cargo", "test"], message: "Use mise test." }],
	};
	expect(await commandBlockReason(command, cwd, config)).toContain(guard);
	expect(await commandBlockReason(command, cwd, { ...config, disabled: [guard] })).toBeNull();
});
