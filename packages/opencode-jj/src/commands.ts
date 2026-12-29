import { alignPush, commandStatus, ensureJj } from "./align.js";
import type { Interaction } from "./interaction.js";
import type { JjRuntime } from "./runtime.js";

type Command = {
  description: string;
  run(runtime: JjRuntime, args: string, interaction: Interaction): Promise<void> | void;
};

export const commands = {
  "jj-init": {
    description: "Initialize a colocated JJ repository",
    run: (runtime, args, ui) => runtime.commandJjInit(args, ui),
  },
  "jj-deinit": {
    description: "Remove JJ metadata (use full to also remove refs/jj/*)",
    run: (runtime, args, ui) => runtime.commandJjDeinit(args, ui),
  },
  "jj-checkpoints": {
    description: "Pick a JJ checkpoint or list checkpoints with plain",
    run: (runtime, args, ui) => runtime.commandJjCheckpoints(args, ui),
  },
  "jj-stack-status": {
    description: "Inspect the current JJ stack and pull requests",
    run: (runtime, args, ui) => runtime.commandJjStackStatus(args, ui),
  },
  "jj-pr-plan": {
    description: "Preview stacked PR publish plan",
    run: (runtime, args, ui) => runtime.commandJjPrPlan(args, ui),
  },
  "jj-pr-publish": {
    description: "Create or update stacked PRs (supports --dry-run and --draft)",
    run: (runtime, args, ui) => runtime.commandJjPrPublish(args, ui),
  },
  "jj-pr-sync": {
    description: "Refresh stacked PRs and retarget their base branches",
    run: (runtime, args, ui) => runtime.commandJjPrSync(args, ui),
  },
  "jj-stack-close": {
    description: "Close the completed stack and optionally remove its bookmarks",
    run: (runtime, args, ui) => runtime.commandJjStackClose(args, ui),
  },
  "jj-settings": {
    description: "View, edit, or reload JJ plugin settings",
    run: (runtime, args, ui) => runtime.commandJjSettings(args, ui),
  },
  "jj-ensure": {
    description: "Set up JJ and refresh the AGENTS.md guidance block",
    run: (runtime, _args, ui) => ensureJj(runtime.directory, ui),
  },
  "jj-status": {
    description: "Toggle the JJ status line (on, off, or toggle)",
    run: (runtime, args, ui) => commandStatus(runtime.directory, args, ui),
  },
  "jj-align-push": {
    description: "Confirm, align the Git branch with JJ, and push it to origin",
    run: (runtime, args, ui) => alignPush(runtime.directory, args, ui),
  },
} satisfies Record<string, Command>;

export type CommandName = keyof typeof commands;

const actions = {
  status: "jj-stack-status",
  checkpoints: "jj-checkpoints",
  init: "jj-init",
  plan: "jj-pr-plan",
  publish: "jj-pr-publish",
  sync: "jj-pr-sync",
  close: "jj-stack-close",
  settings: "jj-settings",
  "settings-reload": "jj-settings",
} satisfies Record<string, CommandName>;

export function stackCommand(input: {
  action: string; remote?: string; dryRun?: boolean; draft?: boolean; args?: string;
}) {
  const action = input.action.trim().toLowerCase();
  if (!Object.hasOwn(actions, action)) {
    throw new Error(`Unsupported action. Use one of: ${Object.keys(actions).join(", ")}.`);
  }
  const name = actions[action as keyof typeof actions];
  const extra = input.args?.trim();
  const remote = input.remote?.trim();
  const dryRun = action === "publish" && (input.dryRun ?? true);
  const args = [
    dryRun && "--dry-run",
    action === "publish" && input.draft && "--draft",
    ["plan", "publish", "sync", "close"].includes(action) && remote && `--remote ${remote}`,
    extra || (action === "settings-reload" ? "reload" : ["checkpoints", "settings"].includes(action) ? "plain" : ""),
  ].filter(Boolean).join(" ");
  return { name, args, safeDefault: action === "publish" && input.dryRun === undefined };
}
