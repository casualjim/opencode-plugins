import { Plugin, Tool } from "@opencode/plugin/effect";
import { Context, Effect, Schema, Stream } from "effect";
import { getEnvProtectBlockReason, isDotenvPath } from "../lib/guards/env-protect.js";
import { loadSecretGuardState, redactOutput } from "../lib/guards/secret-guard.js";
import { loadEffectiveConfig, readEffectiveConfig, type EffectiveConfig } from "../lib/heimdall-config.js";
import { prepareRedactingShell, prepareSandboxShell } from "../lib/sandbox/runtime.js";
import { commandBlockReason, searchResultPath } from "./guards.js";
import { SandboxSessions } from "./sandbox-session.js";

const ShellSession = Context.Reference<string | undefined>("heimdall/shell-session", { defaultValue: () => undefined });
const approveAction = "heimdall.allow";

export default Plugin.define({
	id: "heimdall",
	effect: Effect.fn("heimdall")(function* (ctx) {
		const cwd = ctx.location.directory;
		const sessions = new SandboxSessions(cwd, ctx.options.noSandbox === true);
		const startup = yield* Effect.sync(() => loadEffectiveConfig(cwd));
		for (const warning of startup.migrationErrors) yield* Effect.logWarning(warning);

		const configs = new Map<string, EffectiveConfig>();
		const effective = (sessionID?: string): EffectiveConfig => {
			if (!sessionID) return startup;
			const existing = configs.get(sessionID);
			if (existing) return existing;
			const config = readEffectiveConfig(cwd);
			configs.set(sessionID, config);
			return config;
		};

		yield* ctx.tool.hook("execute.before", (event) => Effect.gen(function* () {
			const input = event.input;
			if (typeof input !== "object" || input === null) return;

			const { config } = effective(event.sessionID);
			if (event.tool === "read" && !config.disabled?.includes("env-protect") &&
				"path" in input && typeof input.path === "string" && isDotenvPath(input.path)) {
				return yield* new Tool.Error({ message: getEnvProtectBlockReason(input.path) });
			}
			if (event.tool === "shell" && "command" in input && typeof input.command === "string") {
				const command = input.command;
				const reason = yield* Effect.promise(() => commandBlockReason(command, cwd, config));
				if (reason) return yield* new Tool.Error({ message: reason });
			}
		}));

		yield* ctx.tool.hook("execute.after", (event) => Effect.gen(function* () {
			if (event.status === "completed" && (event.tool === "grep" || event.tool === "glob")) {
				const state = effective(event.sessionID);
				const sandbox = sessions.config(state, event.sessionID);
				const protectEnv = !state.config.disabled?.includes("env-protect");
				const tool = event.tool;
				const output = event.result.output;
				if ((!sandbox.enabled && !protectEnv) || !Array.isArray(output)) return;
				const visible = output.filter((item) => {
					const path = searchResultPath(tool, item);
					return path !== undefined && !(protectEnv && isDotenvPath(path)) &&
						!sessions.blockReason(event.sessionID, sandbox, path, "read");
				});
				if (visible.length !== output.length) {
					event.result = {
						output: visible,
						content: visible.length
							? `${visible.map((item) => JSON.stringify(item)).join("\n")}\nSome results were withheld by Heimdall.`
							: "No results available. Heimdall withheld results from protected files.",
						metadata: { withheld: output.length - visible.length },
					};
				}
				return;
			}
			if (event.tool !== "shell" || effective(event.sessionID).config.disabled?.includes("secret-guard")) return;
			const { secretValues } = yield* Effect.promise(() => loadSecretGuardState(cwd));
			const redact = (text: string) => redactOutput(text, secretValues);
			if (event.status === "error") {
				Object.assign(event.error, { message: redact(event.error.message) });
				return;
			}

			const { content, output } = event.result;
			event.result = {
				...event.result,
				content: typeof content === "string"
					? redact(content)
					: content?.map((part) => part.type === "text" ? { ...part, text: redact(part.text) } : part),
				output: typeof output === "object" && output !== null &&
					"output" in output && typeof output.output === "string"
					? { ...output, output: redact(output.output) }
					: output,
			};
		}));

		yield* ctx.permission.hook("evaluate", (event) => Effect.sync(() => {
			if (event.action === approveAction) {
				event.effect = "ask";
				event.message = "Allow this Heimdall filesystem access for this session?";
				return;
			}
			if (event.action !== "read" && event.action !== "edit") return;

			const state = effective(event.sessionID);
			const sandbox = sessions.config(state, event.sessionID);
			for (const path of event.resources) {
				const reason = event.action === "read" && !state.config.disabled?.includes("env-protect") && isDotenvPath(path)
					? getEnvProtectBlockReason(path)
					: sessions.blockReason(event.sessionID, sandbox, path, event.action === "read" ? "read" : "write");
				if (reason) {
					event.effect = "deny";
					event.message = reason;
					return;
				}
			}
		}));

		yield* ctx.shell.hook("create.before", (event) => Effect.gen(function* () {
			const sessionID = yield* ShellSession;
			const state = effective(sessionID);
			prepareSandboxShell(event, sessions.config(state, sessionID), cwd);
			if (!state.config.disabled?.includes("secret-guard")) {
				const { secretValues } = yield* Effect.promise(() => loadSecretGuardState(cwd, event.env));
				prepareRedactingShell(event, Object.keys(secretValues));
			}
		}));

		yield* ctx.tool.transform((editor) => {
			// Pass session identity to the shell hook without replacing the host's
			// permission scan, durable wait, cancellation, or background handling.
			editor.update("shell", (tool) => {
				const execute = tool.execute;
				const phases = Tool.durablePhases(execute);
				tool.execute = phases
					? Tool.durable({
						...phases,
						start: (input, call) => Effect.provideService(phases.start(input, call), ShellSession, call.sessionID),
					})
					: (input, call) => Effect.provideService(execute(input, call), ShellSession, call.sessionID);
			});

			editor.add({
				name: "heimdall-allow",
				description: "Request user approval for one file blocked by Heimdall. Write approval includes reading the file.",
				input: Schema.Struct({
					path: Schema.String,
					operation: Schema.Literals(["read", "write"]),
					reason: Schema.optionalKey(Schema.String),
				}),
				execute: (input, call) => Effect.gen(function* () {
					const state = effective(call.sessionID);
					const sandbox = sessions.config(state, call.sessionID);
					const target = sessions.approvalPath(input.path, input.operation);
					if (!state.config.disabled?.includes("env-protect") &&
						(isDotenvPath(input.path) || (target !== undefined && isDotenvPath(target)))) {
						return yield* new Tool.Error({ message: getEnvProtectBlockReason(input.path) });
					}
					if (!sessions.blockReason(call.sessionID, sandbox, input.path, input.operation)) {
						return { content: "No Heimdall approval is needed for this path and operation." };
					}
					if (target === undefined || Object.hasOwn(sandbox.policy.filesystem?.virtual ?? {}, target)) {
						return yield* new Tool.Error({ message: "Heimdall can only approve local file paths; write approval requires an existing file." });
					}
					yield* ctx.permission.assert({
						sessionID: call.sessionID,
						agent: call.agent,
						source: { type: "tool", messageID: call.messageID, id: call.id },
						action: approveAction,
						resources: [`${input.operation}:${target}`],
						save: [],
						metadata: { reason: input.reason },
					});
					if (!sessions.approveResolved(call.sessionID, input.operation, target)) {
						return yield* new Tool.Error({ message: "The approved file path changed before Heimdall could apply the approval." });
					}
					return { content: `Approved for this session: ${input.operation} access to ${input.path}.` };
				}),
			});
		});

		yield* ctx.command.transform((editor) => {
			editor.add({
				name: "sandbox",
				description: "Show Heimdall sandbox status, or use /sandbox on|off for this session.",
				execute: ({ sessionID, prompt }) => Effect.gen(function* () {
					const mode = prompt.text.trim().toLowerCase();
					if (mode === "on" || mode === "off") sessions.setMode(sessionID, mode === "on");
					const sandbox = sessions.config(effective(sessionID), sessionID);
					const text = `Heimdall sandbox is ${sandbox.enabled ? "on" : "off"} for this session’s tools.`;
					yield* ctx.session.synthetic({
						sessionID,
						text,
						description: text,
						resume: false,
					});
				}),
			});
			editor.add({
				name: "heimdall-allow",
				description: "Approve a path for this session. Usage: /heimdall-allow <read|write> <path>",
				execute: ({ sessionID, prompt }) => Effect.gen(function* () {
					const match = /^(read|write)\s+(.+)$/.exec(prompt.text.trim());
					const operation = match?.[1];
					const path = match?.[2];
					const state = effective(sessionID);
					const sandbox = sessions.config(state, sessionID);
					let approved = false;
					if (sandbox.enabled && path && (operation === "read" || operation === "write")) {
						const target = sessions.approvalPath(path, operation);
						approved = target !== undefined &&
							(state.config.disabled?.includes("env-protect") || (!isDotenvPath(path) && !isDotenvPath(target))) &&
							!Object.hasOwn(sandbox.policy.filesystem?.virtual ?? {}, target) &&
							sessions.approveResolved(sessionID, operation, target);
					}
					yield* ctx.session.synthetic({
						sessionID,
						text: approved
							? `Approved for this session: ${operation} access to ${path}.`
							: "No access granted. With Heimdall enabled, use /heimdall-allow <read|write> <local file>. Write approval requires an existing file.",
						resume: false,
					});
				}),
			});
		});

		yield* ctx.event.subscribe({ types: ["session.deleted"] }).pipe(
			Stream.runForEach((event) => Effect.sync(() => {
				configs.delete(event.data.sessionID);
				sessions.clear(event.data.sessionID);
			})),
			Effect.catch((error) => Effect.logWarning("Heimdall could not watch for deleted sessions", error)),
			Effect.forkScoped,
		);
	}),
});
