# OpenCode JJ

OpenCode 2.6.7 port of [`pi-jj`](https://github.com/casualjim/pi-mimir/tree/main/packages/pi-jj).
The server and terminal UI use the same plugin entry in `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-plugins/packages/opencode-jj"]
}
```

Run `bun install` in the workspace first. Install `jj` on the OpenCode server;
stacked PR and publish alignment workflows also use `git` and, for GitHub PRs,
an authenticated `gh` CLI.

## Checkpoints and rewind

Each delivered user turn records a JJ revision, change ID, and operation before
the agent runs. The plugin records the post-turn revision and operation when
the turn finishes. Checkpoints are scoped to the OpenCode session and location
and persist across reloads.

- `/jj-checkpoints` lists checkpoints and offers restore, undo last restore,
  copy revision, and details. `/jj-checkpoints plain` lists them as text.
- `/jj-rewind` opens the terminal picker for before/after turn boundaries.
  Restore JJ, rewind or fork the conversation, or combine the two. This is
  separate from OpenCode's built-in `/undo` and fork actions. For a combined
  rewind, OpenCode stages a conversation-only revert; use `/redo` to cancel
  the conversation revert and **Undo last JJ restore** to undo the JJ portion.
- File mode, the default, restores the working-copy files through
  `jj restore`. Operation mode restores JJ repository state, including
  bookmarks and visible heads, and attempts to fetch the remotes afterward.
  Undo last restore uses the operation ID saved before the restore in either
  mode.

## Commands and tools

| Command | Use |
| --- | --- |
| `/jj-init` | Initialize JJ alongside Git, optionally copy Git identity, and choose a restore mode. The terminal also offers setup on the first prompt by default. |
| `/jj-deinit [full]` | Remove `.jj` after confirmation; `full` also removes `refs/jj/*`. |
| `/jj-ensure` | Set up JJ and install or refresh the JJ guidance block in `AGENTS.md`. |
| `/jj-status [on\|off\|toggle]` | Toggle the JJ status line above the terminal composer. |
| `/jj-stack-status [plain]` | Inspect the current stack, checkpoint, and PR state. |
| `/jj-pr-plan [--remote origin] [plain]` | Inspect branch names, base targets, and proposed publish commands. |
| `/jj-pr-publish [--dry-run] [--draft] [--remote origin]` | Publish bottom-up and create or update PRs after approval. |
| `/jj-pr-sync [--remote origin]` | Refresh PR state and retarget PR bases after merges. |
| `/jj-stack-close [--dry-run] [--keep-bookmarks] [--no-new-change] [--force] [--remote origin]` | Close a completed stack and optionally remove its bookmarks. |
| `/jj-align-push [branch]` | Confirm and align JJ and Git, then push the selected branch to `origin`. |
| `/jj-settings [plain\|reload]` | View, edit, or reload the plugin settings. |

The model can use `jj_stack_pr_flow` and `jj_vcs`. `jj_stack_pr_flow` runs its
action immediately unless `queue: true` is requested, and defaults to dry-run
for publish. The package registers the `jj-stacked-pr` skill in OpenCode.

## Settings

Set defaults in the OpenCode plugin entry's `options`. `/jj-settings` stores
user overrides in `$OPENCODE_CONFIG_DIR/jj.json`, or
`$XDG_CONFIG_HOME/opencode/jj.json` (`~/.config/opencode/jj.json` by default).

| Setting | Default |
| --- | --- |
| `silentCheckpoints` | `false` |
| `maxCheckpoints` | `200` (10–5000) |
| `checkpointListLimit` | `30` (5–200) |
| `promptForInit` | `true` |
| `promptForPublishMode` | `true` |
| `autoSyncOnPublish` | `true` |
| `restoreMode` | `"file"`; also accepts `"operation"` |
