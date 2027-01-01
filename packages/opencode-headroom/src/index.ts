import { createHash } from "node:crypto";
import { Plugin } from "@opencode/plugin";
import { Schema } from "effect";
import { applyEdits, compressionEdits, planCompression, type Edit } from "./context.js";
import { createSidecar, hashPattern, loadOptions } from "./sidecar.js";

const retryDelayMs = 3_000;
const repeatCacheMs = 60_000;

type CompressionState = {
  enabled: boolean;
  working: boolean;
  applied: number;
  estimatedTokensSaved: number;
  recent?: { key: string; expires: number; edits: Edit[] };
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default Plugin.define({
  id: "headroom-context",
  async setup(ctx) {
    const config = loadOptions(ctx.options);
    const abort = new AbortController();
    const sidecar = createSidecar(config, abort.signal);
    const states = new Map<string, CompressionState>();
    let retryAt = 0;
    let availability: "unknown" | "online" | "offline" = "unknown";

    function state(sessionID: string) {
      let current = states.get(sessionID);
      if (!current) {
        current = { enabled: config.enabled, working: false, applied: 0, estimatedTokensSaved: 0 };
        states.set(sessionID, current);
      }
      return current;
    }

    await ctx.session.hook("context", async (context) => {
      if (config.blocked || abort.signal.aborted) return;
      const previous = states.get(context.sessionID);
      if (!(previous?.enabled ?? config.enabled) || previous?.working) return;

      const plan = planCompression(context, config);
      if (!plan) return;
      const current = state(context.sessionID);
      const model = context.model.id;
      const key = createHash("sha256").update(JSON.stringify([model, plan.wire])).digest("hex");
      const now = Date.now();
      if (current.recent?.key === key && current.recent.expires > now) {
        applyEdits(context, plan, current.recent.edits);
        return;
      }
      if (now < retryAt) return;

      current.working = true;
      try {
        const response = await sidecar.compress(plan.wire, model);
        availability = "online";
        retryAt = 0;
        if (!current.enabled || abort.signal.aborted || states.get(context.sessionID) !== current) return;
        const edits = compressionEdits(plan, response);
        applyEdits(context, plan, edits);
        current.recent = { key, expires: Date.now() + repeatCacheMs, edits };
        current.applied += edits.length;
        current.estimatedTokensSaved += edits.reduce((tokens, edit) => tokens + edit.tokensSaved, 0);
      } catch {
        availability = "offline";
        retryAt = Date.now() + retryDelayMs;
      } finally {
        current.working = false;
      }
    });

    await ctx.tool.transform((editor) => editor.add({
      name: "headroom_retrieve",
      description: "Retrieve the full original of a Headroom-compressed tool result. Use the exact hash from its retrieval marker.",
      input: Schema.Struct({ hash: Schema.String.check(Schema.isPattern(hashPattern)) }),
      options: { codemode: false },
      async execute({ hash }, { signal }) {
        try {
          return { content: await sidecar.retrieve(hash, signal) };
        } catch (error) {
          return { content: `Headroom retrieval failed: ${describeError(error)}` };
        }
      },
    }));

    await ctx.command.transform((editor) => editor.add({
      name: "headroom",
      description: "Show Headroom compression status. Usage: /headroom [on|off|status|health|stats]",
      async execute({ sessionID, prompt }) {
        const action = prompt.text.trim().toLowerCase() || "status";
        const current = state(sessionID);
        let text: string;
        if (action === "on" || action === "off") {
          current.enabled = action === "on";
          current.recent = undefined;
          text = `Headroom compression is ${current.enabled ? "on" : "off"} for this session.`;
          if (current.enabled && config.blocked) text += " The configured remote URL is blocked.";
        } else if (action === "health" || action === "stats") {
          try {
            if (action === "health") {
              await sidecar.health();
              availability = "online";
              retryAt = 0;
              text = `Headroom compression service is reachable at ${config.baseUrl}.`;
            } else {
              text = `Headroom service statistics:\n${await sidecar.stats()}`;
            }
          } catch (error) {
            text = `Headroom ${action} failed: ${describeError(error)}`;
          }
        } else if (action === "status") {
          text = [
            `Headroom compression is ${current.enabled ? "on" : "off"} for this session.`,
            `Service: ${config.blocked ? "remote URL blocked" : availability} (${config.baseUrl}).`,
            `Compressed tool results: ${current.applied}. Estimated tokens saved: ${current.estimatedTokensSaved}.`,
          ].join("\n");
        } else {
          text = "Usage: /headroom [on|off|status|health|stats]";
        }
        await ctx.session.synthetic({ sessionID, text, description: text, resume: false });
      },
    }));

    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: abort.signal })) {
        states.delete(event.data.sessionID);
      }
    })().catch(() => {});
    return () => {
      abort.abort();
      states.clear();
    };
  },
});
