import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";
import { expect, test } from "vitest";

const version = spawnSync("opencode", ["--version"], { encoding: "utf8" });
const supportsIntegration = process.platform !== "win32" && /\bv?2\.6\.7\b/.test(version.stdout ?? "");
const script = spawnSync("script", ["--version"]);
const testSecret = "fixture-secret-value";

interface Call {
	name: string;
	input: Record<string, unknown>;
}

const guardedCalls: Call[] = [
	{ name: "read", input: { path: ".env" } },
	{ name: "read", input: { path: "private/note.txt" } },
	{ name: "write", input: { path: "out.txt", content: "fixture" } },
	{ name: "shell", input: { command: "printf available" } },
	{ name: "shell", input: { command: "printf blocked-command" } },
	{ name: "shell", input: { command: "printf FIXTURE_SECRET" } },
];

function fixtureCalls(prompt: string, previousResults: number): Call[] {
	if (prompt === "guarded calls") return previousResults === 0 ? guardedCalls : [];
	if (prompt === "sandbox toggle") {
		return previousResults === 0 ? [{ name: "shell", input: { command: "printf '%s-%s' local toggled-output" } }] : [];
	}
	if (prompt === "approval") {
		if (previousResults === 0) return [{
			name: "heimdall-allow",
			input: { path: "private/note.txt", operation: "read", reason: "local test fixture" },
		}];
		if (previousResults === 1) return [
			{ name: "read", input: { path: "private/note.txt" } },
			{ name: "shell", input: { command: "cat private/note.txt" } },
		];
	}
	if (prompt === "Code Mode shell" && previousResults === 0) return [{
		name: "execute",
		input: { code: 'return await tools.shell({ command: "cat private/note.txt" });' },
	}];
	if (prompt === "Code Mode command policy" && previousResults === 0) return [{
		name: "execute",
		input: { code: 'return await tools.shell({ command: "printf policy-fixture" });' },
	}];
	return [];
}

function fixtureProvider(requests: string[]) {
	return createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const payload = Buffer.concat(chunks).toString();
		requests.push(payload);
		const { messages = [] }: { messages?: Array<{ role: string; content?: unknown }> } = JSON.parse(payload);
		const user = messages.filter((message) => message.role === "user").at(-1);
		const previous = messages.filter((message) => message.role === "tool").length;
		const calls = fixtureCalls(String(user?.content ?? ""), previous);
		response.writeHead(200, { "content-type": "text/event-stream" });
		const send = (delta: object, finish: string | null = null) => response.write(`data: ${JSON.stringify({
			id: "chatcmpl-fixture",
			object: "chat.completion.chunk",
			model: "fixture",
			created: 1,
			choices: [{ index: 0, delta, finish_reason: finish }],
		})}\n\n`);
		send({ role: "assistant" });
		for (const [index, call] of calls.entries()) {
			send({ tool_calls: [{
				index,
				id: `call_fixture_${previous + index}`,
				type: "function",
				function: { name: call.name, arguments: JSON.stringify(call.input) },
			}] });
		}
		if (calls.length === 0) send({ content: "fixture complete" });
		send({}, calls.length > 0 ? "tool_calls" : "stop");
		response.end("data: [DONE]\n\n");
	});
}

async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
	const deadline = Date.now() + 8_000;
	while (Date.now() < deadline) {
		const result = await read();
		if (result !== undefined) return result;
		await setTimeout(50);
	}
	throw new Error("OpenCode fixture did not reach the expected state");
}

test.skipIf(!supportsIntegration).each([
	{ mode: "direct tools", codeMode: false },
	{ mode: "Code Mode", codeMode: true },
])("Heimdall enforces policy through OpenCode 2.6.7 ($mode)", { timeout: 30_000 }, async ({ codeMode }) => {
	const home = mkdtempSync(join(tmpdir(), "opencode-heimdall-integration-"));
	const cwd = join(home, "project");
	const requests: string[] = [];
	const provider = fixtureProvider(requests);
	const listening = once(provider, "listening");
	provider.listen(0, "127.0.0.1");
	await listening;
	const providerAddress = provider.address();
	if (!providerAddress || typeof providerAddress === "string") throw new Error("Missing provider port");

	mkdirSync(join(cwd, ".config"), { recursive: true });
	mkdirSync(join(cwd, "private"));
	writeFileSync(join(cwd, "private/note.txt"), "private-file-marker");
	const privateNote = realpathSync(join(cwd, "private/note.txt"));
	writeFileSync(join(cwd, ".env"), "env-file-marker");
	writeFileSync(join(cwd, ".env.json"), JSON.stringify({ FIXTURE_SECRET: true }));
	const invocationLog = join(home, "invoked.jsonl");
	const sandbox = join(home, "record-policy");
	writeFileSync(sandbox, [
		"#!/bin/sh",
		'policy=$(cat)',
		'printf "%s\\n" "$policy" >> "$FIXTURE_INVOCATIONS"',
		'printf "sandboxed %s\\n" "$FIXTURE_SECRET"',
		"",
	].join("\n"), { mode: 0o700 });
	writeFileSync(join(cwd, ".config/heimdall.json"), JSON.stringify({
		sandbox: {
			enabled: true,
			binaryPath: sandbox,
			filesystem: { deny: ["private"], writable: ["src"], grants: { [privateNote]: "write" } },
		},
		commandPolicies: [{ name: "fixture-policy", blocked: ["printf", "policy-fixture"], message: "Fixture command policy denied this command." }],
	}));
	writeFileSync(join(cwd, "opencode.json"), JSON.stringify({
		plugins: [resolve(import.meta.dirname, "..")],
		model: "fixture/fixture",
		providers: {
			fixture: {
				package: "@opencode/ai/providers/openai-compatible",
				settings: { baseURL: `http://127.0.0.1:${providerAddress.port}/v1`, apiKey: "fixture" },
				models: { fixture: { name: "Fixture", capabilities: { tools: true }, limit: { context: 32768, output: 2048 } } },
			},
		},
		permissions: [
			{ action: "execute", resource: "*", effect: codeMode ? "allow" : "deny" },
			{ action: "shell", resource: "printf blocked-command", effect: "deny" },
		],
		policies: [
			{ action: "provider.use", resource: "*", effect: "deny" },
			{ action: "provider.use", resource: "fixture", effect: "allow" },
		],
	}));

	const password = "local-heimdall-test";
	const env = {
		...process.env,
		HOME: home,
		XDG_CONFIG_HOME: join(home, "config"),
		XDG_DATA_HOME: join(home, "data"),
		XDG_CACHE_HOME: join(home, "cache"),
		XDG_STATE_HOME: join(home, "state"),
		OPENCODE_PASSWORD: password,
		FIXTURE_SECRET: testSecret,
		FIXTURE_INVOCATIONS: invocationLog,
	};
	const server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
		cwd,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const exited = once(server, "exit");
	let errors = "";
	server.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
	const lines = createInterface({ input: server.stdout });

	try {
		let endpoint: string | undefined;
		for await (const line of lines) {
			endpoint = /http:\/\/127\.0\.0\.1:\d+/.exec(line)?.[0];
			if (endpoint) break;
		}
		if (!endpoint) throw new Error(`OpenCode failed to start: ${errors}`);
		const location = new URLSearchParams({ "location[directory]": cwd });
		const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
		async function api<T>(path: string, input?: object): Promise<T> {
			const response = await fetch(`${endpoint}/api/${path}?${location}`, {
				method: input ? "POST" : "GET",
				headers: { authorization: auth, "content-type": "application/json" },
				body: input ? JSON.stringify(input) : undefined,
				signal: AbortSignal.timeout(10_000),
			});
			const text = await response.text();
			if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${text}`);
			return JSON.parse(text || "null");
		}
		const createSession = async () => (await api<{ data: { id: string } }>("session", { title: "Heimdall fixture" })).data;
		const prompt = (id: string, text: string) => api(`session/${id}/prompt`, { text });
		const wait = (id: string) => api(`experimental/session/${id}/wait`, {});
		const messages = async (id: string) => JSON.stringify(await api(`session/${id}/message`));
		const invocations = () => readFileSync(invocationLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));

		if (codeMode) {
			const approval = await createSession();
			await api(`session/${approval.id}/command`, { name: "heimdall-allow", text: "read private/note.txt" });
			await prompt(approval.id, "Code Mode shell");
			await wait(approval.id);
			expect(await messages(approval.id)).toContain("sandboxed [REDACTED]");
			expect(invocations()).toMatchObject([{
				command: ["bash", "-c", "cat private/note.txt"],
				filesystem: { grants: { [privateNote]: "read" } },
			}]);
			const unapproved = await createSession();
			await prompt(unapproved.id, "Code Mode shell");
			await wait(unapproved.id);
			expect(invocations()).toHaveLength(2);
			expect(invocations()[1].filesystem.grants).toBeUndefined();
			const guarded = await createSession();
			await prompt(guarded.id, "Code Mode command policy");
			await wait(guarded.id);
			expect(await messages(guarded.id)).toContain("Fixture command policy denied this command.");
			expect(invocations()).toHaveLength(2);
			return;
		}

		const guarded = await createSession();
		await prompt(guarded.id, "guarded calls");
		await wait(guarded.id);
		const transcript = await messages(guarded.id);
		expect(transcript).toContain("env-protect");
		expect(transcript).toContain("denied by Heimdall sandbox policy");
		expect(transcript).toContain("references secret");
		expect(transcript).toContain("sandboxed [REDACTED]");
		expect(transcript).not.toContain(testSecret);
		expect(requests.join("\n")).not.toMatch(/private-file-marker|env-file-marker|fixture-secret-value/);
		expect(invocations().map(({ command }) => command)).toEqual([["bash", "-c", "printf available"]]);
		expect(invocations()[0].filesystem.grants).toBeUndefined();

		if (script.status === 0) {
			const terminal = spawn("script", ["-q", "-e", "-c",
				`stty rows 36 cols 120 && exec opencode --server ${endpoint} --session ${guarded.id}`, "/dev/null"],
			{ cwd, env: { ...env, TERM: "xterm-256color" }, stdio: ["pipe", "pipe", "pipe"] });
			const stopped = once(terminal, "exit");
			let screen = "";
			const visibleText = () => screen.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
			const displays = (text: string) => visibleText().replace(/\s+/g, "").includes(text.replace(/\s+/g, ""));
			terminal.stdout.setEncoding("utf8").on("data", (chunk: string) => { screen += chunk; });
			terminal.stderr.setEncoding("utf8").on("data", (chunk: string) => { screen += chunk; });
			try {
				await until(async () => displays("fixture complete") ? true : undefined);
				terminal.stdin.write("/sandbox status");
				await setTimeout(200);
				terminal.stdin.write("\r");
				await until(async () => displays("Heimdall sandbox is on for this session’s tools.") ? true : undefined);
			} catch (error) {
				throw new Error(`OpenCode TUI did not show /sandbox status: ${visibleText().slice(-3000)}`, { cause: error });
			} finally {
				terminal.kill();
				await stopped;
			}
		}

		const toggle = await createSession();
		await api(`session/${toggle.id}/command`, { name: "sandbox", text: "off" });
		await prompt(toggle.id, "sandbox toggle");
		await wait(toggle.id);
		expect(await messages(toggle.id)).toContain("local-toggled-output");
		expect(invocations()).toHaveLength(1);

		const approval = await createSession();
		await prompt(approval.id, "approval");
		const permission = await until(async () => {
			const result = await api<{ data: Array<{ id: string; action: string }> }>(`session/${approval.id}/permission`);
			return result.data.find((item) => item.action === "heimdall.allow");
		});
		await api(`session/${approval.id}/permission/${permission.id}/reply`, { decision: "once" });
		await wait(approval.id);
		expect(await messages(approval.id)).toContain("private-file-marker");
		expect(invocations().at(-1)).toMatchObject({
			command: ["bash", "-c", "cat private/note.txt"],
			filesystem: { grants: { [privateNote]: "read" } },
		});

		const { data: background } = await api<{ data: { id: string } }>("shell", { command: "printf background-fixture", cwd });
		const recordedOutput = await until(async () => {
			const output = JSON.stringify(await api(`shell/${background.id}/output`));
			return output.includes("sandboxed [REDACTED]") ? output : undefined;
		});
		expect(recordedOutput).not.toContain(testSecret);
		expect(invocations().at(-1).filesystem.grants).toBeUndefined();
	} finally {
		lines.close();
		server.kill();
		provider.closeAllConnections();
		provider.close();
		await exited;
		rmSync(home, { recursive: true, force: true });
	}
});
