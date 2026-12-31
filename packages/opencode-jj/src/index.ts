import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Plugin, Skill } from "@opencode/plugin";
import { Schema } from "effect";
import { buildJjStatus, jjGuidance, publishStatus, statusBaseline } from "./align.js";
import { commands, stackCommand, type CommandName } from "./commands.js";
import type { Interaction, Notice } from "./interaction.js";
import { jjRoot, runJj } from "./jj.js";
import { Jj } from "./rpc.js";
import { JjRuntime, type SessionState } from "./runtime.js";
import { createSettingsStore, settingsFile } from "./settings.js";
import { createJjVcs } from "./vcs.js";
import { createJjWorktree } from "./worktree.js";

type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"];
const skillPath = fileURLToPath(new URL("../skills/jj-stacked-pr/SKILL.md", import.meta.url));

export default Plugin.define({
  id: "jj",
  async setup(ctx) {
    const settings = createSettingsStore(settingsFile(), ctx.options);
    const sessions = new Map<SessionID, Promise<JjRuntime>>();
    const uiSeen = new Map<SessionID, number>();
    const baselines = new Map<SessionID, ReturnType<typeof statusBaseline>>();
    const activeCommands = new Set<string>();
    const queued = new Map<SessionID, { name: CommandName; args: string }[]>();
    const abort = new AbortController();
    const stateKey = (id: string) => `session/${id}/${Buffer.from(ctx.location.directory).toString("base64url")}`;
    const hasTui = (id: SessionID) => Date.now() - (uiSeen.get(id) ?? 0) < 15_000;

    async function getSession(sessionID: SessionID) {
      const info = await ctx.session.get({ sessionID });
      if (info.location.directory !== ctx.location.directory) {
        throw new Error("The session is in a different OpenCode location.");
      }
      return info;
    }

    async function requireIdle(id: SessionID) {
      const session = await getSession(id);
      if (session.time.busy !== undefined && session.time.busy >= (session.time.idle ?? 0)) {
        throw new Error("Wait for the OpenCode session to finish before restoring a JJ checkpoint.");
      }
      return session;
    }

    async function loadState(sessionID: string) {
      // This JSON is written only by this plugin, in its own storage namespace.
      return await ctx.storage.get(stateKey(sessionID)) as SessionState | undefined;
    }

    async function saveState(sessionID: string, state: SessionState) {
      await ctx.storage.set(stateKey(sessionID), Schema.Json.make(JSON.parse(JSON.stringify(state))));
    }

    async function runtime(sessionID: SessionID) {
      const info = await getSession(sessionID);
      let existing = sessions.get(sessionID);
      if (!existing) {
        existing = (async () => {
          const instance = new JjRuntime(info.location.directory, settings, (state) => saveState(sessionID, state), () => requireIdle(sessionID));
          let state = await loadState(sessionID);
          if (!state && info.fork) {
            const parent = await loadState(info.fork.sessionID);
            if (parent) {
              const messages = await ctx.session.context({ sessionID });
              const inherited = new Map(messages.filter((message) => message.type === "user").map((message) => [
                message.metadata?.jjCheckpointOrigin ?? message.id, message.id,
              ]));
              const checkpoints = parent.checkpoints.flatMap((checkpoint) => {
                const entryId = inherited.get(checkpoint.origin ?? checkpoint.entryId);
                return entryId ? [{ ...checkpoint, entryId }] : [];
              });
              state = { checkpoints, lastRestoreOperationId: null, prSnapshot: parent.prSnapshot };
              await saveState(sessionID, state);
            }
          }
          await instance.initialize(state);
          return instance;
        })();
        sessions.set(sessionID, existing);
        void existing.catch(() => { if (sessions.get(sessionID) === existing) sessions.delete(sessionID); });
      }
      return existing;
    }

    async function select(sessionID: SessionID, title: string, choices: string[], signal: AbortSignal) {
      if (signal.aborted) return;
      const form = await ctx.session.form.create({
        sessionID,
        title,
        fields: [{
          key: "choice", type: "string", required: true, custom: false,
          options: choices.map((label, index) => ({ label, value: String(index) })),
        }],
      });
      const input = { sessionID, formID: form.id };
      try {
        // Forms also work from non-TUI OpenCode clients. Check the durable
        // state so that a reply arriving during creation is never missed.
        while (!signal.aborted) {
          const { state } = await ctx.session.form.get(input);
          if (state.status === "answered") {
            const value = state.answer.choice;
            return typeof value === "string" ? choices[Number(value)] : undefined;
          }
          if (state.status === "cancelled") return;
          await delay(250, undefined, { signal });
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        if (signal.aborted) await ctx.session.form.cancel(input).catch(() => {});
      }
    }

    const registration = await ctx.rpc.register(Jj, {
      async status({ sessionID }) {
        const instance = await runtime(sessionID);
        uiSeen.set(sessionID, Date.now());
        if (!baselines.has(sessionID)) baselines.set(sessionID, statusBaseline(instance.directory));
        const status = buildJjStatus(instance.directory, baselines.get(sessionID));
        return status ? { text: status.text, warning: status.warning || status.dirty } : { warning: false };
      },
      async checkpoints({ sessionID }) {
        const instance = await runtime(sessionID);
        return { checkpoints: instance.checkpointChoices(), canUndo: instance.canUndoRewind() };
      },
      async restore({ sessionID, id, after }) {
        const instance = await runtime(sessionID);
        let message = "";
        const ui = interaction(sessionID, false, (text) => { message = text; });
        const ok = await runExclusive(instance.directory, () => instance.restoreCheckpoint(id, after, ui));
        return { ok, message: message || (id === "undo" ? "Rewind undone" : "Restored from JJ checkpoint") };
      },
    });

    function interaction(sessionID: SessionID, interactive: boolean, notify: (text: string, kind: Notice) => void, signal = abort.signal): Interaction {
      const formSignal = AbortSignal.any([signal, abort.signal, AbortSignal.timeout(120_000)]);
      return {
        hasUI: interactive,
        ui: {
          notify,
          setStatus: (key, text) => {
            if (hasTui(sessionID)) void registration.events.emit("progress", { sessionID, key, ...(text === undefined ? {} : { text }) }).catch(() => {});
          },
          copyText: (text) => {
            if (hasTui(sessionID)) void registration.events.emit("copy", { sessionID, text }).catch(() => {});
            else notify(text, "info");
          },
          select: (title, choices) => select(sessionID, title, choices, formSignal),
          confirm: async (title, message) => await select(sessionID, `${title}\n\n${message}`, ["Cancel", "Confirm"], formSignal) === "Confirm",
        },
      };
    }

    async function runExclusive<T>(key: string, run: () => Promise<T>): Promise<T> {
      if (activeCommands.has(key)) throw new Error("A JJ command is already running in this workspace.");
      activeCommands.add(key);
      try {
        return await run();
      } finally {
        activeCommands.delete(key);
      }
    }

    async function runCommand(sessionID: SessionID, name: CommandName, args: string, ui: Interaction) {
      try {
        const instance = await runtime(sessionID);
        await runExclusive(instance.directory, async () => commands[name].run(instance, args, ui));
      } catch (error) {
        ui.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    }

    async function report(sessionID: SessionID, notices: { text: string; kind: Notice }[]) {
      if (!notices.length) return;
      if (hasTui(sessionID)) {
        for (const notice of notices) await registration.events.emit("notice", { sessionID, ...notice });
      } else {
        const text = notices.map((notice) => notice.text).join("\n\n");
        await ctx.session.synthetic({ sessionID, text, description: text, resume: false });
      }
    }

    async function command(sessionID: SessionID, name: CommandName, args: string) {
      const notices: { text: string; kind: Notice }[] = [];
      const visible = hasTui(sessionID);
      const ui = interaction(sessionID, true, (text, kind) => {
        if (visible) void registration.events.emit("notice", { sessionID, text, kind }).catch(() => {});
        else notices.push({ text, kind });
      });
      await runCommand(sessionID, name, args, ui);
      await report(sessionID, notices);
    }

    await ctx.command.transform((editor) => {
      for (const name of Object.keys(commands) as CommandName[]) {
        editor.add({
          name,
          description: commands[name].description,
          execute: ({ sessionID, prompt }) => command(sessionID, name, prompt.text),
        });
      }
    });

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "jj_stack_pr_flow",
        description: "Run JJ stack status, checkpoints, init, plan, publish (dry-run by default), sync, close, or settings. Set queue=true to run after the current agent execution.",
        input: Schema.Struct({
          action: Schema.String,
          remote: Schema.optionalKey(Schema.String),
          dryRun: Schema.optionalKey(Schema.Boolean),
          draft: Schema.optionalKey(Schema.Boolean),
          queue: Schema.optionalKey(Schema.Boolean),
          args: Schema.optionalKey(Schema.String),
        }),
        async execute(input, call) {
          const { sessionID, signal } = call;
          const { name, args, safeDefault } = stackCommand(input);
          const invocation = `/${name}${args ? ` ${args}` : ""}`;
          if (input.queue) {
            const pending = queued.get(sessionID) ?? [];
            pending.push({ name, args });
            queued.set(sessionID, pending);
            return { content: `Queued ${invocation} as follow-up.`, metadata: { action: input.action, command: invocation, mode: "queue", ok: true } };
          }
          const notices: { text: string; kind: Notice }[] = [];
          const interactive = ["jj-init", "jj-pr-publish", "jj-stack-close"].includes(name) && !args.includes("--dry-run");
          const ui = interaction(sessionID, interactive, (text, kind) => notices.push({ text, kind }), signal);
          if (name === "jj-init" && !await ui.ui.confirm("Initialize this repository for JJ?", "Create colocated Jujutsu metadata in this Git repository?")) {
            return { content: "JJ initialization cancelled." };
          }
          await runCommand(sessionID, name, args, ui);
          const result = notices.map(({ text }) => text).join("\n\n");
          return {
            content: `${invocation}${safeDefault ? " (safe default applied: --dry-run)" : ""}${result ? `\n${result}` : ""}`,
            metadata: { action: input.action, command: invocation, mode: "execute", ok: !notices.some(({ kind }) => kind === "error") },
          };
        },
      });
      editor.add({
        name: "jj_vcs",
        description: "Check JJ/Git publish alignment, or request approval to align and push the branch.",
        input: Schema.Struct({
          action: Schema.Literals(["status", "align_push"]),
          branch: Schema.optionalKey(Schema.String),
        }),
        async execute(input, { sessionID, signal }) {
          const instance = await runtime(sessionID);
          if (input.action === "status") return { content: publishStatus(instance.directory).text };
          const notices: string[] = [];
          const ui = interaction(sessionID, true, (text) => notices.push(text), signal);
          await runCommand(sessionID, "jj-align-push", input.branch ?? "", ui);
          return { content: notices.join("\n\n") || "Align and push cancelled." };
        },
      });
    });

    const skill = await readFile(skillPath, "utf8");
    await ctx.skill.transform((editor) => {
      if (editor.get("jj-stacked-pr")) return;
      editor.add({
        id: Skill.ID.make("jj-stacked-pr"),
        name: Skill.Name.make("jj-stacked-pr"),
        description: "Inspect, plan, publish, and sync stacked PRs using Jujutsu.",
        path: Skill.Info.fields.path.make(skillPath),
        content: skill.replace(/^---\n[\s\S]*?\n---\n/, "").trim(),
      });
    });

    const root = await jjRoot(ctx.location.directory);
    if (root) {
      await ctx.vcs.transform((editor) => {
        editor.add(createJjVcs(root));
        editor.default.set("jj");
      });
      const canonical = ctx.location.project.canonical === root ? root : await jjRoot(ctx.location.project.canonical);
      const workspaceHelp = canonical ? await runJj(canonical, ["workspace", "add", "--help"]).catch(() => "") : "";
      if (canonical && workspaceHelp.includes("--colocate")) {
        await ctx.worktree.transform((editor) => {
          editor.add(createJjWorktree(canonical));
        });
      }
    }

    await ctx.session.hook("prompt", (event) => {
      event.metadata = { ...event.metadata, jjCheckpointOrigin: event.messageID };
    });
    await ctx.session.hook("context", async (event) => {
      if (root) {
        if (!event.system.some(({ text }) => text.includes(jjGuidance))) {
          event.system.push({ type: "text", text: jjGuidance });
        }
        const instructions = event.options.claudeCodeInstructions;
        if (typeof instructions === "string" && !instructions.includes(jjGuidance)) {
          event.options.claudeCodeInstructions = [instructions, jjGuidance].filter(Boolean).join("\n\n");
        }
      }
      const { sessionID, messages } = event;
      const origin = [...messages].reverse().find((message) => message.role === "user" && typeof message.metadata?.jjCheckpointOrigin === "string")
        ?.metadata?.jjCheckpointOrigin;
      if (typeof origin !== "string") return;
      try {
        const instance = await runtime(sessionID);
        const transcript = await ctx.session.context({ sessionID });
        const user = transcript.find((message) => message.type === "user" && message.metadata?.jjCheckpointOrigin === origin);
        if (!user) return;
        const ui = interaction(sessionID, hasTui(sessionID), (text, kind) => {
          void registration.events.emit("notice", { sessionID, text, kind }).catch(() => {});
        });
        await instance.offerInit(ui);
        await instance.startCheckpoint(user.id, user.time.created, ui, origin);
      } catch (error) {
        console.warn("JJ could not record a checkpoint:", error);
      }
    });
    await ctx.session.hook("experimental.idle", async ({ sessionID }) => {
      try {
        const instance = await sessions.get(sessionID);
        await instance?.finishCheckpoint(interaction(sessionID, hasTui(sessionID), (text, kind) => {
          void registration.events.emit("notice", { sessionID, text, kind }).catch(() => {});
        }));
      } catch (error) {
        console.warn("JJ could not finalize a checkpoint:", error);
      }
    });

    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted"],
        signal: abort.signal,
      })) {
        const { sessionID } = event.data;
        if (event.type === "session.deleted") {
          sessions.delete(sessionID);
          queued.delete(sessionID);
          uiSeen.delete(sessionID);
          baselines.delete(sessionID);
          if (event.location?.directory === ctx.location.directory) await ctx.storage.remove(stateKey(sessionID));
          continue;
        }
        if (!sessions.has(sessionID) && !queued.has(sessionID)) continue;
        const pending = queued.get(sessionID) ?? [];
        queued.delete(sessionID);
        // A form in one queued command must not block events for other sessions.
        void (async () => {
          if (event.type !== "session.execution.succeeded") {
            const instance = await sessions.get(sessionID);
            await instance?.finishCheckpoint(interaction(sessionID, false, () => {}), event.created);
            return;
          }
          for (const item of pending) await command(sessionID, item.name, item.args);
        })().catch((error) => console.warn("JJ follow-up failed:", error));
      }
    })().catch((error) => { if (!abort.signal.aborted) console.warn("JJ event stream failed:", error); });

    return () => abort.abort();
  },
});
