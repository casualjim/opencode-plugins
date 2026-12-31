import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const host = spawnSync("opencode", ["--version"], { encoding: "utf8" });
const jj = spawnSync("jj", ["--version"]);
const script = spawnSync("script", ["--version"]);
const supported = process.platform !== "win32" && /\bv?2\.6\.7\b/.test(host.stdout ?? "") && jj.status === 0;

function provider(onRequest: (messages: { role: string; content?: unknown }[]) => void) {
  return createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString()) as {
      messages: { role: string; content?: unknown }[];
    };
    onRequest(messages);
    const lastUser = messages.map(({ role }) => role).lastIndexOf("user");
    const prompt = String(messages[lastUser]?.content);
    let tool: { name: string; input: object } | undefined;
    if (!messages.slice(lastUser + 1).some(({ role }) => role === "tool")) {
      if (prompt.includes("change the file")) tool = { name: "write", input: { path: "state.txt", content: "after the turn\n" } };
      if (prompt.includes("preview the stack")) tool = { name: "jj_stack_pr_flow", input: { action: "publish" } };
      if (prompt.includes("queue JJ settings")) tool = { name: "jj_stack_pr_flow", input: { action: "settings", queue: true } };
      if (prompt.includes("verify alignment")) tool = { name: "jj_vcs", input: { action: "status" } };
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: object, finish_reason: string | null = null) => response.write(`data: ${JSON.stringify({
      id: "chatcmpl-jj", object: "chat.completion.chunk", model: "fixture", created: 1,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    send({ role: "assistant" });
    if (tool) {
      send({ tool_calls: [{
        index: 0, id: "call_fixture_jj", type: "function",
        function: { name: tool.name, arguments: JSON.stringify(tool.input) },
      }] });
    } else send({ content: "fixture complete" });
    send({}, tool ? "tool_calls" : "stop");
    response.end("data: [DONE]\n\n");
  });
}

async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
  const end = Date.now() + 8000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await delay(50);
  } while (Date.now() < end);
  throw new Error("OpenCode fixture did not reach the expected state");
}

test.skipIf(!supported)("OpenCode loads JJ commands, tools, skill, checkpoints and rewind", { timeout: 45_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), "opencode-jj-integration-"));
  const cwd = join(home, "project");
  const standalone = join(home, "standalone");
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    OPENCODE_PASSWORD: "fixture-jj",
    GIT_CONFIG_NOSYSTEM: "1",
    JJ_CONFIG: join(home, "jj.toml"),
    PATH: `${join(home, "bin")}:${process.env.PATH}`,
    GH_FIXTURE: join(home, "pulls.json"),
  };
  const run = (program: string, ...args: string[]) => execFileSync(program, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const remote = join(home, "remote.git");
  await mkdir(cwd);
  await mkdir(join(home, "bin"));
  await writeFile(env.GH_FIXTURE, "[]");
  await writeFile(join(home, "bin", "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const [group, action, ...args] = process.argv.slice(2);
const path = process.env.GH_FIXTURE;
const prs = JSON.parse(fs.readFileSync(path, "utf8"));
const get = (key) => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;
if (group === "auth" && action === "status") process.exit(0);
if (group === "repo" && action === "view") { console.log("main"); process.exit(0); }
if (group === "pr" && action === "list") {
  console.log(JSON.stringify(prs.filter((entry) => entry.headRefName === get("--head"))));
  process.exit(0);
}
if (group === "pr" && action === "create") {
  const number = prs.length + 1;
  const url = "https://example.test/pull/" + number;
  prs.push({ number, url, state: "OPEN", title: get("--title"), headRefName: get("--head"), baseRefName: get("--base"), draft: args.includes("--draft") });
  fs.writeFileSync(path, JSON.stringify(prs));
  console.log(url);
  process.exit(0);
}
if (group === "pr" && action === "edit") {
  const pr = prs.find(({ number }) => number === Number(args[0]));
  if (!pr) process.exit(1);
  pr.baseRefName = get("--base");
  fs.writeFileSync(path, JSON.stringify(prs));
  process.exit(0);
}
throw new Error("Unexpected gh invocation: " + process.argv.slice(2).join(" "));
`, { mode: 0o755 });
  await writeFile(env.JJ_CONFIG, '[user]\nname = "Fixture"\nemail = "fixture@example.com"\n');
  run("git", "init", "-b", "main");
  run("git", "config", "user.name", "Fixture");
  run("git", "config", "user.email", "fixture@example.com");
  await writeFile(join(cwd, "state.txt"), "before the turn\n");
  run("git", "add", "state.txt");
  run("git", "commit", "-m", "base");
  run("git", "init", "--bare", "-b", "main", remote);
  run("git", "remote", "add", "origin", remote);
  run("git", "push", "-u", "origin", "main");
  run("jj", "git", "init", "--colocate");
  run("jj", "describe", "-m", "first change");
  let systemInstructions = "";
  const net = provider((messages) => {
    systemInstructions = messages.filter(({ role }) => role === "system").map(({ content }) => content).join("\n");
  });
  net.listen(0, "127.0.0.1");
  await once(net, "listening");
  const address = net.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  await writeFile(join(cwd, "opencode.json"), JSON.stringify({
    model: "fixture/fixture",
    providers: {
      fixture: {
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: "fixture" },
        models: { fixture: { name: "Fixture", capabilities: { tools: true }, limit: { context: 32768, output: 2048 } } },
      },
    },
    permissions: [{ action: "execute", resource: "*", effect: "deny" }, { action: "write", resource: "*", effect: "allow" }],
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "fixture", effect: "allow" },
    ],
  }));
  await mkdir(join(home, "config", "opencode"), { recursive: true });
  await writeFile(join(home, "config", "opencode", "opencode.json"), JSON.stringify({
    plugins: [fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "")],
  }));
  const settings = join(home, "config", "opencode", "jj.json");
  await writeFile(settings, JSON.stringify({ promptForInit: false, autoSyncOnPublish: false }));
  const server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs", "--log-level", "debug"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(server, "exit");
  let errors = "";
  server.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
  const lines = createInterface({ input: server.stdout });
  try {
    let endpoint: string | undefined;
    for await (const line of lines) {
      endpoint = /http:\/\/127\.0\.0\.1:\d+/.exec(line)?.[0];
      if (endpoint) break;
    }
    if (!endpoint) throw new Error(`OpenCode failed to start: ${errors}`);
    async function api<T>(path: string, input?: object, method = input ? "POST" : "GET", directory = cwd): Promise<T> {
      const url = new URL(`${endpoint}/api/${path}`);
      url.searchParams.set("location[directory]", directory);
      const response = await fetch(url, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`opencode:${env.OPENCODE_PASSWORD}`).toString("base64")}`,
          "content-type": "application/json",
        },
        body: input ? JSON.stringify(input) : undefined,
        signal: AbortSignal.timeout(12_000),
      });
      const body = await response.text();
      if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${body}\n${errors.slice(-3000)}`);
      return JSON.parse(body || "null");
    }
    const sessionID = (await api<{ data: { id: string } }>("session", { title: "JJ fixture" })).data.id;
    const command = (name: string, text = "") => api(`session/${sessionID}/command`, { name, text });
    const messages = async () => JSON.stringify(await api(`session/${sessionID}/message`));
    const pending = async () => JSON.stringify(await api(`session/${sessionID}/inbox`));
    const prompt = async (text: string) => {
      await api(`session/${sessionID}/prompt`, { text });
      await api(`experimental/session/${sessionID}/wait`, {});
    };
    const checkpoints = async (id = sessionID) => api<{ output: { checkpoints: { id: string; hasAfter: boolean }[]; canUndo: boolean } }>("rpc/jj/checkpoints", { input: { sessionID: id } });
    async function answer(title: string, choice: string) {
      const form = await until(async () => {
        const forms = await api<{ data: { id: string; title: string; fields: { options: { label: string; value: string }[] }[] }[] }>(`session/${sessionID}/form`);
        return forms.data.find((entry) => entry.title.includes(title));
      });
      const option = form.fields[0]?.options.find(({ label }) => label.startsWith(choice));
      expect(option, form.title).toBeDefined();
      await api(`session/${sessionID}/form/${form.id}/reply`, { answer: { choice: option?.value } });
    }
    async function confirmedCommand(name: string, args: string, ...answers: [string, string][]) {
      await Promise.all([
        command(name, args),
        (async () => { for (const [title, choice] of answers) await answer(title, choice); })(),
      ]);
    }

    const available = await until(async () => {
      const result = JSON.stringify(await api("command"));
      return result.includes('"jj-checkpoints"') ? result : undefined;
    }).catch(async () => {
      const logDir = join(home, "data", "opencode", "log");
      const log = await (async () => {
        const files = await readdir(logDir);
        return (await Promise.all(files.filter((file) => file.endsWith(".log")).map((file) => readFile(join(logDir, file), "utf8")))).join("\n");
      })().catch(() => "");
      throw new Error(`${JSON.stringify(await api("plugin"))}\n${JSON.stringify(await api("config").catch(String))}\n${errors}\n${log}`);
    });
    for (const name of ["jj-checkpoints", "jj-init", "jj-deinit", "jj-settings", "jj-stack-status", "jj-pr-plan", "jj-pr-publish", "jj-pr-sync", "jj-stack-close", "jj-ensure", "jj-status", "jj-align-push"]) {
      expect(available).toContain(`"${name}"`);
    }
    expect(JSON.stringify(await api("skill"))).toContain("jj-stacked-pr");
    const vcsInfo = await until(async () => {
      const info = await api<{ data: { provider?: string } }>("vcs");
      return info.data.provider === "jj" ? info : undefined;
    });
    expect(vcsInfo).toMatchObject({ data: { branch: { default: "trunk()" } } });
    expect(await api("vcs/base")).toMatchObject({ data: { ref: "trunk()" } });
    run("jj", "bookmark", "create", "jj-review-base", "-r", "@-");
    expect(await api("vcs/branch?search=jj-review&limit=1")).toMatchObject({ data: ["jj-review-base"] });

    const projects = await api<{ id: string; canonical: string }[]>("project");
    const projectID = projects.find(({ canonical }) => canonical === cwd)?.id;
    expect(projectID).toBeDefined();
    const workspace = await api<{ directory: string }>("worktree", {
      projectID, branch: "jj-review-base", name: "jj-fixture", directory: join(home, "worktrees"),
    });
    expect((await lstat(join(workspace.directory, ".git"))).isFile()).toBe(true);
    expect((await lstat(join(workspace.directory, ".jj"))).isDirectory()).toBe(true);
    expect(await readFile(join(workspace.directory, "state.txt"), "utf8")).toBe("before the turn\n");
    await api("worktree/refresh", { projectID });
    expect(await api(`worktree?projectID=${projectID}`)).toContainEqual({
      directory: workspace.directory, strategy: "opencode-jj",
    });
    await writeFile(join(workspace.directory, "state.txt"), "workspace edit\n");
    await api("session", { title: "JJ worktree", location: { directory: workspace.directory } });
    await until(async () => {
      const info = await api<{ data: { provider?: string } }>("vcs", undefined, "GET", workspace.directory);
      return info.data.provider === "jj" ? true : undefined;
    });
    expect(await api("vcs/diff?mode=working", undefined, "GET", workspace.directory)).toMatchObject({
      data: expect.arrayContaining([expect.objectContaining({ file: "state.txt", patch: expect.stringContaining("+workspace edit") })]),
    });
    run("jj", "bookmark", "delete", "jj-review-base");

    const guidanceSession = await api<{ data: { id: string } }>("session", { title: "JJ guidance" });
    await api(`session/${guidanceSession.data.id}/prompt`, { text: "verify automatic JJ guidance" });
    await api(`experimental/session/${guidanceSession.data.id}/wait`, {});
    expect(systemInstructions).toContain('jj commit -m "message"');
    const agentsPath = join(cwd, "AGENTS.md");
    await command("jj-ensure");
    expect(await readFile(agentsPath, "utf8")).toContain('`jj commit -m "message"`');

    await writeFile(agentsPath, `# Project instructions

Keep this project guidance.

<!-- pi-jj-git-align:jjtips:start -->
## Jujutsu Version Control
Finalize changes with jj describe, then move the bookmark and run jj new.
<!-- pi-jj-git-align:jjtips:end -->
`);
    await command("jj-ensure");
    const guidance = await readFile(agentsPath, "utf8");
    expect(guidance).toContain("Keep this project guidance.");
    expect(guidance).toContain('`jj commit -m "message"`');
    expect(guidance).toContain("`jj diff --git`");
    expect(guidance).not.toContain("Finalize changes with jj describe");

    await prompt("change the file");
    expect(await readFile(join(cwd, "state.txt"), "utf8")).toBe("after the turn\n");
    const fileStatus = { file: "state.txt", additions: 1, deletions: 1, status: "modified" };
    expect(await api("vcs/status")).toMatchObject({ data: expect.arrayContaining([fileStatus]) });
    expect(await api("vcs/diff?mode=working")).toMatchObject({
      data: expect.arrayContaining([{ ...fileStatus, patch: expect.stringContaining("+after the turn") }]),
    });
    const checkpoint = await until(async () => {
      const first = (await checkpoints()).output.checkpoints[0];
      return first?.hasAfter ? first : undefined;
    });
    await command("jj-checkpoints", "plain");
    expect(await pending()).toContain("jj checkpoints (1)");
    const restore = (id: string, after = false) => api<{ output: { ok: boolean; message: string } }>("rpc/jj/restore", { input: { sessionID, id, after } });
    await api(`session/${sessionID}/revert/stage`, { messageID: checkpoint.id, files: false });
    expect(await readFile(join(cwd, "state.txt"), "utf8")).toBe("after the turn\n");
    expect((await restore(checkpoint.id)).output).toMatchObject({ ok: true });
    expect(await readFile(join(cwd, "state.txt"), "utf8")).toBe("before the turn\n");
    await api(`session/${sessionID}/revert`, undefined, "DELETE");
    expect((await restore("undo")).output).toMatchObject({ ok: true });
    expect(await readFile(join(cwd, "state.txt"), "utf8")).toBe("after the turn\n");
    await api("location/reload", {});
    await until(async () => JSON.stringify(await api("command")).includes('"jj-checkpoints"') ? true : undefined);
    const removal = { projectID, directory: workspace.directory };
    await expect(api("worktree", { ...removal, force: false }, "DELETE")).rejects.toThrow(/forceRequired.*true/);
    await api("worktree", { ...removal, force: true }, "DELETE");
    await expect(lstat(workspace.directory)).rejects.toMatchObject({ code: "ENOENT" });
    expect(run("jj", "workspace", "list")).not.toContain("opencode-");
    const clean = await api<{ directory: string }>("worktree", {
      projectID, name: "clean-workspace", directory: join(home, "worktrees"),
    });
    await api("worktree", { projectID, directory: clean.directory, force: false }, "DELETE");
    await expect(lstat(clean.directory)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await checkpoints()).output).toMatchObject({
      checkpoints: [{ id: checkpoint.id, hasAfter: true }], canUndo: true,
    });
    const fork = await api<{ data: { id: string } }>(`session/${sessionID}/fork`, {});
    const forkMessages = await api<{ data: { id: string; type: string }[] }>(`session/${fork.data.id}/message`);
    expect((await checkpoints(fork.data.id)).output.checkpoints).toEqual([
      expect.objectContaining({ id: forkMessages.data.find(({ type }) => type === "user")?.id, hasAfter: true }),
    ]);
    const earlier = await api<{ data: { id: string } }>(`session/${sessionID}/fork`, { before: checkpoint.id });
    expect((await checkpoints(earlier.data.id)).output.checkpoints).toHaveLength(0);

    if (script.status === 0) {
      const terminal = spawn("script", ["-q", "-e", "-c",
        `stty rows 36 cols 120 && exec opencode --server ${endpoint} --session ${fork.data.id}`, "/dev/null"],
      { cwd, env: { ...env, TERM: "xterm-256color" }, stdio: ["pipe", "pipe", "pipe"] });
      const stopped = once(terminal, "exit");
      let screen = "";
      const visibleText = () => screen.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
      const displays = (text: string) => visibleText().replace(/\s+/g, "").includes(text.replace(/\s+/g, ""));
      terminal.stdout.setEncoding("utf8").on("data", (chunk: string) => { screen += chunk; });
      terminal.stderr.setEncoding("utf8").on("data", (chunk: string) => { screen += chunk; });
      try {
        await until(async () => displays("first change") ? true : undefined);
        terminal.stdin.write("/jj-rewind");
        await delay(200);
        terminal.stdin.write("\r");
        await until(async () => displays("JJ rewind") ? true : undefined);
        terminal.stdin.write("\r");
        await until(async () => displays("Before the selected prompt") ? true : undefined);
        terminal.stdin.write("\r");
        await until(async () => displays("Rewind conversation only") ? true : undefined);
        terminal.stdin.write("\u001b[B\u001b[B");
        await delay(100);
        terminal.stdin.write("\r");
        await until(async () => {
          const forkInfo = await api<{ data: { revert?: { messageID: string } } }>(`session/${fork.data.id}`);
          return forkInfo.data.revert ? true : undefined;
        });
        expect(await readFile(join(cwd, "state.txt"), "utf8")).toBe("after the turn\n");
      } catch (error) {
        throw new Error(`OpenCode TUI did not complete /jj-rewind: ${visibleText().slice(-5000)}`, { cause: error });
      } finally {
        terminal.kill();
        await stopped;
      }
    }

    run("jj", "bookmark", "create", "after-turn");
    await writeFile(settings, JSON.stringify({ promptForInit: false, autoSyncOnPublish: false, restoreMode: "operation" }));
    expect((await restore(checkpoint.id)).output).toMatchObject({ ok: true });
    expect(await readFile(join(cwd, "state.txt"), "utf8")).toBe("before the turn\n");
    expect(run("jj", "bookmark", "list", "after-turn")).toBe("");
    expect((await restore("undo")).output).toMatchObject({ ok: true });
    expect(run("jj", "bookmark", "list", "after-turn")).toContain("after-turn:");
    expect(await readFile(join(cwd, "state.txt"), "utf8")).toBe("after the turn\n");
    await writeFile(settings, JSON.stringify({ promptForInit: false, autoSyncOnPublish: false }));

    run("jj", "new", "-m", "second change");
    await writeFile(join(cwd, "second.txt"), "second change\n");
    run("jj", "status");
    const committed = await api<{ data: { file: string }[] }>("vcs/diff?mode=committed");
    expect(committed.data.map(({ file }) => file)).toContain("state.txt");
    expect(committed.data.map(({ file }) => file)).not.toContain("second.txt");
    const branch = await api<{ data: { file: string }[] }>("vcs/diff?mode=branch&base=main");
    expect(branch.data.map(({ file }) => file)).toEqual(expect.arrayContaining(["state.txt", "second.txt"]));
    await command("jj-pr-plan", "plain");
    expect(await pending()).toContain("first change");
    await prompt("preview the stack");
    expect(await messages()).toContain("safe default applied: --dry-run");
    expect(run("git", "ls-remote", "--heads", "origin").trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(await readFile(env.GH_FIXTURE, "utf8"))).toEqual([]);
    await prompt("queue JJ settings");
    await until(async () => (await pending()).includes("jj settings\\n") ? true : undefined);
    await prompt("verify alignment");
    expect(await messages()).toContain("JJ publish alignment");

    await confirmedCommand("jj-pr-publish", "--draft", ["Publish mode", "Publish now"], ["Confirm stacked PR publish", "Confirm"]);
    const prsFile = JSON.parse(await readFile(env.GH_FIXTURE, "utf8")) as {
      number: number; state: string; title: string; baseRefName: string; headRefName: string; draft: boolean;
    }[];
    expect(prsFile).toHaveLength(2);
    expect(prsFile[0]).toMatchObject({ title: "first change", baseRefName: "main", draft: true });
    expect(prsFile[1]).toMatchObject({ title: "second change", baseRefName: prsFile[0].headRefName, draft: true });
    expect(run("git", "ls-remote", "--heads", "origin")).toContain(prsFile[1].headRefName);
    prsFile[0].state = "MERGED";
    await writeFile(env.GH_FIXTURE, JSON.stringify(prsFile));
    await command("jj-pr-sync");
    const synced = JSON.parse(await readFile(env.GH_FIXTURE, "utf8")) as typeof prsFile;
    expect(synced[1].baseRefName).toBe("main");
    synced[1].state = "MERGED";
    await writeFile(env.GH_FIXTURE, JSON.stringify(synced));
    await command("jj-stack-close", "--dry-run --no-new-change");
    expect(run("git", "ls-remote", "--heads", "origin")).toContain(prsFile[1].headRefName);
    await confirmedCommand("jj-stack-close", "--no-new-change", ["Close current stack", "Confirm"]);
    expect(run("git", "ls-remote", "--heads", "origin").trim().split("\n")).toHaveLength(1);

    await confirmedCommand("jj-align-push", "backup", ["Align and push", "Confirm"]);
    expect(run("git", "ls-remote", "--heads", "origin")).toContain("refs/heads/backup");
    expect(run("git", "branch", "--show-current").trim()).toBe("backup");

    await confirmedCommand("jj-deinit", "full", ["Confirm jj deinit", "Confirm"]);
    expect(() => run("jj", "root")).toThrow();
    await confirmedCommand("jj-init", "", ["Checkpoint restore mode", "File restore"]);
    expect(run("jj", "root").trim()).toBe(cwd);

    await mkdir(standalone);
    run("jj", "git", "init", "--no-colocate", standalone);
    await writeFile(join(standalone, "opencode.json"), await readFile(join(cwd, "opencode.json")));
    await writeFile(join(standalone, "state.txt"), "JJ only\n");
    const only = (await api<{ data: { id: string } }>("session", { location: { directory: standalone } })).data.id;
    await until(async () => JSON.stringify(await api("command", undefined, "GET", standalone)).includes('"jj-checkpoints"') ? true : undefined);
    await api(`session/${only}/prompt`, { text: "change the file" }, "POST", standalone);
    await api(`experimental/session/${only}/wait`, {}, "POST", standalone);
    const onlyMessages = await api(`session/${only}/message`, undefined, "GET", standalone);
    expect(await readFile(join(standalone, "state.txt"), "utf8"), JSON.stringify(onlyMessages)).toBe("after the turn\n");
    const onlyCheckpoints = await api<{ output: { checkpoints: { id: string }[] } }>("rpc/jj/checkpoints", { input: { sessionID: only } }, "POST", standalone);
    expect(onlyCheckpoints.output.checkpoints).toHaveLength(1);
    const onlyRestore = await api<{ output: { ok: boolean } }>("rpc/jj/restore", {
      input: { sessionID: only, id: onlyCheckpoints.output.checkpoints[0].id, after: false },
    }, "POST", standalone);
    expect(onlyRestore.output).toMatchObject({ ok: true });
    expect(await readFile(join(standalone, "state.txt"), "utf8")).toBe("JJ only\n");
  } finally {
    lines.close();
    server.kill();
    await exited;
    net.close();
    await rm(home, { recursive: true, force: true });
  }
});
