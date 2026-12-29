/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { Jj } from "./rpc.js";

export default Plugin.define({
  id: "jj",
  setup(context) {
    const rpc = context.client.rpc(Jj);
    const currentSession = () => {
      const route = context.ui.router.current();
      return route.type === "session" ? route.sessionID : undefined;
    };
    const [progress, setProgress] = createSignal<{ sessionID: string; text?: string }>();
    const notify = (message: string, variant: "info" | "warning" | "error" | "success" = "info") => {
      if (message.includes("\n") || message.length > 140) {
        void context.ui.dialog.alert({ title: "Jujutsu", message });
      } else context.ui.toast.show({ message, variant });
    };

    const unsubscribe = [
      rpc.events.on("notice", ({ data }) => {
        if (data.sessionID === currentSession()) notify(data.text, data.kind);
      }),
      rpc.events.on("progress", ({ data }) => { setProgress(data); }),
      rpc.events.on("copy", ({ data }) => {
        if (data.sessionID !== currentSession()) return;
        if (!context.renderer.copyToClipboardOSC52(data.text)) {
          void context.ui.dialog.prompt({ title: "Copy JJ value", value: data.text });
        } else notify("Copied to clipboard", "success");
      }),
    ];
    unsubscribe.push(context.ui.slot({
      prepend: "session.composer.top",
      render(props) {
        const [status, setStatus] = createSignal<{ text?: string; warning: boolean }>();
        createEffect(() => {
          const sessionID = props.sessionID;
          let disposed = false;
          let running = false;
          const refresh = async () => {
            if (running) return;
            running = true;
            try {
              const value = await rpc.status({ sessionID });
              if (!disposed) setStatus(value);
            } catch {
              if (!disposed) setStatus(undefined);
            } finally {
              running = false;
            }
          };
          void refresh();
          const timer = setInterval(() => void refresh(), 5000);
          onCleanup(() => { disposed = true; clearInterval(timer); });
        });
        return (
          <box flexDirection="column">
            <Show when={status()?.text}>
              <text fg={status()?.warning ? context.theme.text.warning : context.theme.text.muted}>{status()?.text}</text>
            </Show>
            <Show when={progress()?.sessionID === props.sessionID && progress()?.text}>
              <text fg={context.theme.text.muted}>{progress()?.text}</text>
            </Show>
          </box>
        );
      },
    }));

    async function conversationBoundary(sessionID: string, id: string, after: boolean) {
      let cursor: string | undefined;
      let laterUser: string | undefined;
      do {
        const page = await context.client.message.list({
          sessionID,
          ...(cursor ? { cursor } : { order: "desc" }),
        });
        for (const message of page.data) {
          if (message.id === id) return after ? laterUser : id;
          if (message.type === "user") laterUser = message.id;
        }
        cursor = page.cursor?.next ?? undefined;
      } while (cursor);
      throw new Error("The checkpoint is no longer in the conversation.");
    }

    async function rewind(sessionID: string) {
      const dialog = context.ui.dialog;
      const { checkpoints, canUndo } = await rpc.checkpoints({ sessionID });
      if (!checkpoints.length && !canUndo) {
        notify("No JJ checkpoints yet");
        return;
      }
      const id = await dialog.select({
        title: "JJ rewind",
        options: [
          ...checkpoints.map((checkpoint) => ({ title: checkpoint.label, value: checkpoint.id })),
          ...(canUndo ? [{ title: "Undo last JJ restore", value: "undo" }] : []),
        ],
      });
      if (!id) return;
      if (id === "undo") {
        if (!await dialog.confirm({ title: "Undo the last JJ restore?", message: "Restore the JJ operation that was active before the last restore." })) return;
        const result = await rpc.restore({ sessionID, id, after: false });
        notify(result.message, result.ok ? "success" : "error");
        return;
      }

      const checkpoint = checkpoints.find((entry) => entry.id === id);
      if (!checkpoint) return;
      const boundary = await dialog.select({
        title: "Select the turn boundary",
        options: [
          { title: "Before the selected prompt", value: "before" },
          { title: "After the selected turn", value: "after", disabled: !checkpoint.hasAfter },
        ],
      });
      if (!boundary) return;
      const action = await dialog.select({
        title: "What should be restored?",
        options: [
          { title: "Restore JJ and rewind conversation", value: "both" },
          { title: "Restore JJ only (keep conversation)", value: "files" },
          { title: "Rewind conversation only (keep files)", value: "chat" },
          { title: "Restore JJ and fork conversation", value: "fork-both" },
          { title: "Fork conversation only (keep files)", value: "fork" },
        ],
      });
      if (!action) return;
      const after = boundary === "after";
      const session = await context.client.session.get({ sessionID });
      if (session.revert) throw new Error("Resolve the currently staged OpenCode revert before starting a JJ rewind.");
      const before = await conversationBoundary(sessionID, id, after);
      if ((action === "both" || action === "chat") && !before) {
        throw new Error("The selected turn is already at the end of the conversation.");
      }
      const affectsFiles = action === "files" || action === "both" || action === "fork-both";
      if (affectsFiles && !await dialog.confirm({
        title: "Restore this JJ checkpoint?",
        message: "The restore changes the working copy and may also restore JJ bookmarks if operation mode is enabled.",
      })) return;

      let staged = false;
      let restored = false;
      try {
        if ((action === "both" || action === "chat") && before) {
          await context.client.session.revert.stage({ sessionID, messageID: before, files: false });
          staged = true;
        }
        if (affectsFiles) {
          const result = await rpc.restore({ sessionID, id, after });
          if (!result.ok) throw new Error(result.message);
          restored = true;
        }
        if (action === "fork" || action === "fork-both") {
          const fork = await context.client.session.fork({ sessionID, ...(before ? { before } : {}) });
          context.ui.router.navigate({ type: "session", sessionID: fork.id });
        } else if (staged) {
          context.data.session.invalidate(sessionID);
          context.data.session.message.invalidate(sessionID);
        }
        notify(staged ? "Conversation rewind staged" : "JJ rewind complete", "success");
      } catch (error) {
        if (restored) {
          const undo = await rpc.restore({ sessionID, id: "undo", after: false });
          if (!undo.ok) throw new Error(`The conversation action failed and JJ could not undo the restore: ${undo.message}`);
        }
        if (staged) await context.client.session.revert.clear({ sessionID });
        throw error;
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "jj.rewind",
        title: "Rewind to a JJ checkpoint",
        group: "Jujutsu",
        palette: true,
        slash: { name: "jj-rewind" },
        enabled: () => currentSession() !== undefined,
        async run() {
          const sessionID = currentSession();
          if (!sessionID) return;
          try {
            await rewind(sessionID);
          } catch (error) {
            notify(error instanceof Error ? error.message : String(error), "error");
          }
        },
      }],
    }));
    return () => { for (const stop of unsubscribe) stop(); };
  },
});
