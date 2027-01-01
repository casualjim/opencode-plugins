import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

type Message = { role: string; content: unknown; tool_call_id?: string };
const hash = "abcdef0123456789abcdef01";
const original = "original fixture line\n".repeat(120);

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No fixture port");
  return `http://127.0.0.1:${address.port}`;
}

async function readMessages(request: IncomingMessage): Promise<Message[]> {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString()).messages;
}

function complete(response: ServerResponse, tool?: { name: string; input: object }) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  function send(delta: object, finish_reason: string | null = null) {
    response.write(`data: ${JSON.stringify({
      id: "chatcmpl-headroom", object: "chat.completion.chunk", model: "fixture", created: 1,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
  }
  send({ role: "assistant" });
  if (tool) {
    send({
      tool_calls: [{
        index: 0, id: `call_${tool.name}`, type: "function",
        function: { name: tool.name, arguments: JSON.stringify(tool.input) },
      }],
    });
  } else send({ content: "fixture complete" });
  send({}, tool ? "tool_calls" : "stop");
  response.end("data: [DONE]\n\n");
}

test("OpenCode compresses request context and keeps its model transport and history separate", { timeout: 45_000 }, async ({ skip }) => {
  const home = await mkdtemp(join(tmpdir(), "opencode-headroom-integration-"));
  const cwd = join(home, "project");
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    OPENCODE_PASSWORD: "fixture-headroom",
  };
  const predictions: { auth: string | undefined; messages: Message[] }[] = [];
  const compression: { auth: string | undefined; messages: Message[] }[] = [];
  let retrieved = 0;
  let offline = false;
  const model = createServer(async (request, response) => {
    if (request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    const messages = await readMessages(request);
    const user = messages.map((message) => message.role).lastIndexOf("user");
    const toolMessages = messages.slice(user + 1).filter((message) => message.role === "tool");
    if (String(messages[user]?.content).startsWith("Read fixture")) {
      predictions.push({ auth: request.headers.authorization, messages });
      if (!toolMessages.length) {
        complete(response, { name: "read", input: { path: join(cwd, "data.txt") } });
        return;
      }
      if (toolMessages.length === 1 && String(toolMessages[0].content).includes(hash)) {
        complete(response, { name: "headroom_retrieve", input: { hash } });
        return;
      }
    }
    complete(response);
  });
  const sidecar = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === `/v1/retrieve/${hash}`) {
      retrieved++;
      response.end(JSON.stringify({ original_content: original }));
    } else if (request.url === "/v1/compress") {
      const messages = await readMessages(request);
      compression.push({ auth: request.headers.authorization, messages });
      if (offline) {
        response.writeHead(503).end("{}");
        return;
      }
      response.end(JSON.stringify({
        tokens_saved: 500,
        messages: messages.map((message) => ({
          ...message,
          content: message.role === "tool" ? `[600 items compressed to 2. Retrieve more: hash=${hash}]` : "sidecar changed this",
        })),
      }));
    } else response.writeHead(404).end("{}");
  });

  try {
    await mkdir(cwd);
    const host = spawnSync("opencode", ["--version"], { cwd, env, encoding: "utf8" });
    if (host.error && "code" in host.error && host.error.code === "ENOENT") return skip();
    expect(host.status, host.stderr).toBe(0);
    const version = /\bv?2\.(\d+)\.(\d+)\b/.exec(host.stdout);
    const minor = Number(version?.[1]);
    if (!version || minor < 6 || (minor === 6 && Number(version[2]) < 7)) return skip();
    const modelUrl = await listen(model);
    const sidecarUrl = await listen(sidecar);
    await writeFile(join(cwd, "data.txt"), original);
    await writeFile(join(cwd, "opencode.json"), JSON.stringify({
      model: "fixture/fixture",
      plugins: [{
        package: fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, ""),
        options: { baseUrl: sidecarUrl, minContextTokens: 0, minMessageChars: 100, timeoutMs: 1000 },
      }],
      providers: {
        fixture: {
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `${modelUrl}/v1`, apiKey: "fixture-provider-key" },
          models: { fixture: { name: "Fixture", capabilities: { tools: true }, limit: { context: 32768, output: 2048 } } },
        },
      },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "fixture", effect: "allow" },
      ],
    }));
    const hostProcess = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd, env, stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(hostProcess, "exit");
    let errors = "";
    hostProcess.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
    const lines = createInterface({ input: hostProcess.stdout });
    try {
      let endpoint: string | undefined;
      for await (const line of lines) {
        endpoint = /http:\/\/127\.0\.0\.1:\d+/.exec(line)?.[0];
        if (endpoint) break;
      }
      if (!endpoint) throw new Error(`OpenCode did not start: ${errors}`);
      async function api(path: string, body?: object) {
        const url = new URL(`${endpoint}/api/${path}`);
        url.searchParams.set("location[directory]", cwd);
        const response = await fetch(url, {
          method: body ? "POST" : "GET",
          headers: {
            authorization: `Basic ${Buffer.from(`opencode:${env.OPENCODE_PASSWORD}`).toString("base64")}`,
            "content-type": "application/json",
          },
          body: body && JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
        });
        const content = await response.text();
        if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${content}\n${errors}`);
        return JSON.parse(content || "null");
      }
      async function prompt(id: string, text: string) {
        await api(`session/${id}/prompt`, { text });
        await api(`experimental/session/${id}/wait`, {});
        return predictions.filter((request) => request.messages.some((message) => message.role === "user" && message.content === text));
      }

      const active = (await api("session", { title: "Headroom active" })).data.id;
      const running = await prompt(active, "Read fixture with compression");
      expect(running.length, JSON.stringify(await api(`session/${active}/message`)).slice(-4000)).toBeGreaterThanOrEqual(3);
      expect(running.every((request) => request.auth === "Bearer fixture-provider-key")).toBe(true);
      expect(JSON.stringify(running)).toContain(`headroom_retrieve\` tool using hash=${hash}`);
      expect(JSON.stringify(running)).not.toContain("sidecar changed this");
      expect(retrieved).toBe(1);
      expect(JSON.stringify(running.at(-1)?.messages)).toContain("original fixture line");
      expect(compression.length).toBeGreaterThan(0);
      expect(compression.every((request) => request.auth === undefined)).toBe(true);
      expect(JSON.stringify(compression)).toContain("pi_tool_result");
      const history = JSON.stringify(await api(`session/${active}/message`));
      expect(history).not.toContain("items compressed to 2");
      expect(history).toContain("original fixture line");

      const disabled = (await api("session", { title: "Headroom disabled" })).data.id;
      await api(`session/${disabled}/command`, { name: "headroom", text: "off" });
      const before = compression.length;
      const uncompressed = await prompt(disabled, "Read fixture with compression off");
      expect(JSON.stringify(uncompressed)).toContain("original fixture line");
      expect(compression).toHaveLength(before);

      offline = true;
      const fallback = (await api("session", { title: "Headroom offline" })).data.id;
      const surviving = await prompt(fallback, "Read fixture with failed compression");
      expect(compression.length).toBeGreaterThan(before);
      expect(JSON.stringify(surviving)).toContain("original fixture line");
      expect(JSON.stringify(await api(`session/${fallback}/message`))).toContain("fixture complete");
    } finally {
      lines.close();
      hostProcess.kill();
      await exited;
    }
  } finally {
    model.close();
    sidecar.close();
    await rm(home, { recursive: true, force: true });
  }
});
