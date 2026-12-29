// @ts-check
import { spawn } from "node:child_process";
import { redactOutput } from "../lib/guards/redact.mjs";

const {
	HEIMDALL_SANDBOX_BINARY: binary,
	HEIMDALL_SANDBOX_POLICY: policy,
	HEIMDALL_SANDBOX_COMMAND: command,
	HEIMDALL_HOST_SHELL: shell,
	HEIMDALL_REDACT_KEYS: keys,
	...env
} = process.env;
const args = process.argv.slice(2);
if (policy && (!binary || args.length !== 2 || args[0] !== "-c" || args[1] !== command)) {
	throw new Error("Heimdall refused a shell command that changed after sandbox policy was prepared.");
}
if (!policy && !shell) throw new Error("Heimdall shell launcher is missing the host shell.");
/** @type {unknown} */
const parsed = JSON.parse(keys ?? "[]");
if (!Array.isArray(parsed) || !parsed.every((key) => typeof key === "string")) {
	throw new Error("Heimdall shell launcher received invalid secret keys.");
}
const secretValues = Object.fromEntries(parsed.flatMap((key) => env[key] ? [[key, env[key]]] : []));
const child = policy && binary
	? spawn(binary, ["exec", "--policy", "-"], { env, stdio: ["pipe", "pipe", "pipe"] })
	: spawn(shell || "", args, { env, stdio: ["inherit", "pipe", "pipe"] });

// Some redactions span multiple lines. Withhold raw bytes until redaction
// finishes so neither the shell output file nor background notifications leak them.
const limit = 8 * 1024 * 1024;
/** @type {Buffer[]} */
const chunks = [];
let size = 0;
/** @param {Buffer} chunk */
function capture(chunk) {
	size += chunk.length;
	if (size <= limit) chunks.push(chunk);
	else chunks.length = 0;
}
child.stdout.on("data", capture);
child.stderr.on("data", capture);
child.on("error", (error) => {
	process.stderr.write(`Heimdall could not launch the shell: ${error.message}\n`);
	process.exitCode = 126;
});
child.stdin?.on("error", () => {
	// A failed native sandbox can close its policy pipe before the write completes.
});
child.stdin?.end(policy);

/** @type {NodeJS.Signals[]} */
const forwarded = ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"];
const listeners = forwarded.map((signal) => {
	const listener = () => child.kill(signal);
	process.on(signal, listener);
	return listener;
});
child.on("close", (code, signal) => {
	forwarded.forEach((name, index) => process.removeListener(name, listeners[index]));
	if (signal) {
		process.kill(process.pid, signal);
		return;
	}
	if (size > limit) process.stdout.write("[Heimdall withheld output that exceeded its redaction limit.]\n");
	else process.stdout.write(redactOutput(Buffer.concat(chunks).toString("utf8"), secretValues));
	process.exitCode = code ?? 126;
});
