import { Schema } from "effect";
import type { WireMessage } from "./context.js";

const options = Schema.Struct({
  baseUrl: Schema.optionalKey(Schema.String),
  enabled: Schema.optionalKey(Schema.Boolean),
  allowRemote: Schema.optionalKey(Schema.Boolean),
  renameToolCalls: Schema.optionalKey(Schema.Boolean),
  minContextTokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  minMessageChars: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 2_147_483_647 }))),
});
const compressionResponse = Schema.Struct({
  tokens_saved: Schema.Number,
  messages: Schema.Array(Schema.Struct({
    role: Schema.String,
    content: Schema.Unknown,
    tool_call_id: Schema.optionalKey(Schema.String),
  })),
});

export const hashPattern = /^[a-f0-9]{12,24}$/i;

export function loadOptions(input: unknown) {
  const parsed = Schema.decodeUnknownSync(options)(input);
  const baseUrl = new URL(parsed.baseUrl ?? process.env.HEADROOM_PROXY_URL ?? "http://127.0.0.1:8787");
  if (!["http:", "https:"].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
    throw new Error("Headroom baseUrl must be an HTTP(S) URL without credentials, a query, or a fragment.");
  }
  const blocked = !parsed.allowRemote && !["127.0.0.1", "localhost", "[::1]"].includes(baseUrl.hostname);
  return {
    baseUrl: baseUrl.href.replace(/\/+$/, ""),
    blocked,
    enabled: parsed.enabled ?? true,
    renameToolCalls: parsed.renameToolCalls ?? true,
    minContextTokens: parsed.minContextTokens ?? 20_000,
    minMessageChars: parsed.minMessageChars ?? 2_000,
    timeoutMs: parsed.timeoutMs ?? 20_000,
  };
}

export function createSidecar(config: ReturnType<typeof loadOptions>, stop: AbortSignal) {
  async function request(path: string, options?: { body?: object; signal?: AbortSignal }): Promise<Response> {
    if (config.blocked) throw new Error("Headroom remote URL is blocked. Set allowRemote to opt in.");
    const signals = [stop, AbortSignal.timeout(config.timeoutMs)];
    if (options?.signal) signals.push(options.signal);
    const response = await fetch(`${config.baseUrl}${path}`, {
      method: options?.body ? "POST" : "GET",
      headers: options?.body ? { "content-type": "application/json", "x-headroom-stack": "opencode-extension" } : undefined,
      body: options?.body ? JSON.stringify(options.body) : undefined,
      redirect: "error",
      signal: AbortSignal.any(signals),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (path.startsWith("/v1/retrieve/") && response.status === 404) {
        throw new Error("Headroom could not find that original. The retrieval entry may have expired.");
      }
      throw new Error(`Headroom responded with HTTP ${response.status}.`);
    }
    return response;
  }

  return {
    async compress(messages: readonly WireMessage[], model: string) {
      const response = await request("/v1/compress", { body: { messages, model } });
      return Schema.decodeUnknownSync(compressionResponse)(await response.json());
    },
    async retrieve(input: string, signal: AbortSignal): Promise<string> {
      const hash = input.trim().toLowerCase();
      if (!hashPattern.test(hash)) throw new Error("Expected a 12–24 character hexadecimal Headroom hash.");
      const data: unknown = await (await request(`/v1/retrieve/${hash}`, { signal })).json();
      if (typeof data === "string") return data;
      if (data && typeof data === "object" && "original_content" in data && typeof data.original_content === "string") {
        return data.original_content;
      }
      return JSON.stringify(data, null, 2);
    },
    async health(): Promise<void> {
      const response = await request("/health");
      await response.body?.cancel();
    },
    async stats(): Promise<string> {
      return JSON.stringify(await (await request("/stats")).json(), null, 2).slice(0, 4000);
    },
  };
}

export type CompressionResponse = Awaited<ReturnType<ReturnType<typeof createSidecar>["compress"]>>;
