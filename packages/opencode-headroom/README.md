# OpenCode Headroom

`@casualjim/opencode-headroom` ports
[`pi-headroom`](https://github.com/casualjim/pi-mimir/tree/main/packages/pi-headroom)
to OpenCode 2. It only replaces eligible tool-result text in the context sent to
the model. The original remains in OpenCode’s history.

## Use the plugin

Run a local Headroom service that exposes `/v1/compress` and `/v1/retrieve/<hash>`.
The plugin defaults to `http://127.0.0.1:8787`. The Headroom CLI calls this service
`headroom proxy`, but OpenCode uses it only for compression and retrieval.
OpenCode sends model requests and provider credentials directly to your
configured provider.

Add the plugin to `plugins` in `opencode.jsonc`. This path is relative to the
workspace root. Use an absolute path to load the checkout from another project.
If you previously configured `headroom-opencode` to reroute provider traffic,
remove that entry to use the compression API alone.

```jsonc
{
	"$schema": "https://opencode.ai/config.json",
	"plugins": [{
		"package": "./packages/opencode-headroom",
		"options": { "baseUrl": "http://127.0.0.1:8787" }
	}]
}
```

Use `/headroom` for status, `/headroom on` or `/headroom off` for the current
session, `/headroom health` to check connectivity, and `/headroom stats` to see
service statistics. The model can call `headroom_retrieve` with the hash in a
compression marker to read the original.

## Options

| Option | Default | Behavior |
| --- | --- | --- |
| `baseUrl` | `HEADROOM_PROXY_URL` or `http://127.0.0.1:8787` | Headroom compression service URL. |
| `enabled` | `true` | Default for new sessions. |
| `allowRemote` | `false` | Allow a non-loopback service to receive conversation text and eligible tool output. |
| `minContextTokens` | `20000` | Minimum estimated context size, at four characters per token. |
| `minMessageChars` | `2000` | Minimum text length for a tool result to be eligible. |
| `timeoutMs` | `20000` | Maximum wait for a Headroom request. |
| `renameToolCalls` | `true` | Use the neutral `pi_tool_result` name in the compression request so Headroom can compress results from tools such as `read` and `grep`. Set to `false` to keep Headroom’s tool-name exclusions. |

If compression fails or Headroom returns an unusable response, OpenCode sends
the original context. Compression requests contain user and assistant text and
eligible tool results. They omit system instructions, file attachments, and
provider metadata. Redirects from the compression service are rejected.
