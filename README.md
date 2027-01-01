# OpenCode plugins

Bun workspace for OpenCode 2 plugins. Each plugin is a package under `packages/`.

## Develop

```sh
bun install
bun run typecheck
bun run test
```

## Heimdall

`packages/opencode-heimdall` ports the
[`pi-heimdall`](https://github.com/casualjim/pi-mimir/tree/main/packages/pi-heimdall)
guards to OpenCode 2.6.7. It blocks secret-file reads, secret-resolving shell
commands, and commands prohibited by the project’s policy. It redacts shell
output and can delegate shell execution to `heimdall-sandbox`.

To load it for a project, add the plugin directory to `plugins` in
`opencode.jsonc`. This example is relative to the workspace root; use an absolute
path to load the same checkout from another project.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./packages/opencode-heimdall"]
}
```

### Configuration

Heimdall shares Pi’s configuration: generated defaults in
`~/.config/heimdall/default.jsonc`, user settings in
`~/.config/heimdall/config.jsonc`, and project settings in
`.config/heimdall.json` or `.config/heimdall.jsonc`. List guard IDs under
`disabled` to opt out. The secret guard reads environment variable names from
`.env.json` and looks up their values in the environment.

The native sandbox is opt-in. For example, this project policy enables it,
disables command networking, and makes the project writable inside the sandbox:

```jsonc
{
  "sandbox": {
    "enabled": true,
    "network": "none",
    "filesystem": { "writable": ["."] }
  }
}
```

The plugin uses the packaged native binary by default; set
`sandbox.binaryPath` to use a specific binary. The native runtime supports
Linux and macOS. When a command has configured secret values, Heimdall uses
Node.js and buffers its output until it can redact it, including output that
OpenCode records for background jobs.

- `/sandbox` reports session tool status; `/sandbox on` and `/sandbox off`
  change it for that session. Direct user shell commands use the location’s
  configured sandbox setting.
- When an OpenCode file tool is blocked by sandbox policy, `heimdall-allow`
  requests a human approval for that path and operation in the current
  session. Users can also grant it directly with
  `/heimdall-allow <read|write> <local file>`. The approval applies to file
  tools and newly started shell commands in that session. A read grant is
  read-only; a write grant allows reading and writing one existing file.
  Shell approvals require a `heimdall-sandbox` build that supports
  `filesystem.grants`. Secret guards still apply.

## Jujutsu

[`packages/opencode-jj`](packages/opencode-jj/README.md) ports `pi-jj` to
OpenCode 2.6.7: turn checkpoints and rewind, stacked GitHub PRs, and JJ/Git
publish alignment. Use `/jj-checkpoints` for checkpoint actions or `/jj-rewind`
to rewind or fork the conversation with an optional JJ restore.

## Headroom

[`packages/opencode-headroom`](packages/opencode-headroom/README.md) ports
Pi’s tool-output compression to OpenCode. It uses Headroom’s compression API
and keeps model traffic on its normal provider connection.
