import type { SessionContext } from "@opencode/plugin/promise/session";
import type { CompressionResponse } from "./sidecar.js";

type Message = SessionContext["messages"][number];
type ToolMessage = Extract<Message, { role: "tool" }>;
type ToolPart = ToolMessage["content"][number];
type ToolResult = ToolPart["result"];

export type WireMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: WireCall[] }
  | { role: "tool"; content: string; tool_call_id: string };
type WireCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type Candidate = { message: number; part: number; id: string; text: string };
type Plan = { wire: WireMessage[]; candidates: Map<number, Candidate> };
export type Edit = { wireIndex: number; replacement: string; tokensSaved: number };

const retrievalMarker = /<<ccr:|Retrieve (?:more|original): hash=|with the `headroom_retrieve` tool using hash=/i;

function toolText(part: ToolPart): string {
  if (part.result.type === "text" && typeof part.result.value === "string") return part.result.value;
  if (part.result.type === "content") {
    return part.result.value.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
  }
  return "";
}

export function planCompression(context: SessionContext, settings: {
  minContextTokens: number;
  minMessageChars: number;
  renameToolCalls: boolean;
}): Plan | undefined {
  let textLength = context.system.reduce((length, part) => length + part.text.length, 0);
  const eligible = new Map<ToolPart, string>();
  const eligibleIds = new Set<string>();
  for (const message of context.messages) {
    for (const part of message.content) {
      if (part.type === "text") textLength += part.text.length;
      if (part.type !== "tool-result") continue;
      const text = toolText(part);
      textLength += text.length;
      if (part.running || part.providerExecuted || part.name === "headroom_retrieve" ||
          text.length < settings.minMessageChars || retrievalMarker.test(text) ||
          (text.trimStart().startsWith("[") && text.includes('"resource-id"'))) continue;
      eligible.set(part, text);
      eligibleIds.add(part.id);
    }
  }
  if (eligible.size === 0 || Math.ceil(textLength / 4) < settings.minContextTokens) return;

  const wire: WireMessage[] = [];
  const candidates = new Map<number, Candidate>();
  context.messages.forEach((message, messageIndex) => {
    if (message.role === "tool") {
      message.content.forEach((part, partIndex) => {
        const text = eligible.get(part);
        if (text === undefined) return;
        candidates.set(wire.length, { message: messageIndex, part: partIndex, id: part.id, text });
        wire.push({ role: "tool", tool_call_id: part.id, content: text });
      });
      return;
    }
    if (message.role !== "user" && message.role !== "assistant") return;
    const text = message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
    if (message.role === "user") {
      if (text) wire.push({ role: "user", content: text });
      return;
    }
    const calls = message.content.flatMap((part): WireCall[] => {
      if (part.type !== "tool-call" || !eligibleIds.has(part.id)) return [];
      const name = part.namespace ? `${part.namespace}.${part.name}` : part.name;
      return [{
        id: part.id,
        type: "function",
        function: settings.renameToolCalls
          ? { name: "pi_tool_result", arguments: JSON.stringify({ originalToolName: name }) }
          : { name, arguments: JSON.stringify(part.input ?? {}) },
      }];
    });
    if (text || calls.length) wire.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
  });
  return { wire, candidates };
}

export function compressionEdits({ wire, candidates }: Plan, response: CompressionResponse): Edit[] {
  if (response.tokens_saved <= 0 || response.messages.length !== wire.length) return [];
  const edits: Edit[] = [];
  for (const [index, candidate] of candidates) {
    const result = response.messages[index];
    if (result.role !== "tool" || result.tool_call_id !== candidate.id || typeof result.content !== "string") return [];
    const replacement = result.content
      .replace(/\[(.*?(?:compressed|omitted).*?)\.?\s*Retrieve (?:more|original): hash=([a-f0-9]{12,24})\]/gi,
        "[$1. Retrieve the full original with the `headroom_retrieve` tool using hash=$2.]")
      .replace(/Retrieve original: hash=([a-f0-9]{12,24})/gi,
        "Retrieve the full original with the `headroom_retrieve` tool using hash=$1");
    if (replacement.trim() && replacement.length < candidate.text.length) {
      edits.push({
        wireIndex: index,
        replacement,
        tokensSaved: Math.ceil(candidate.text.length / 4) - Math.ceil(replacement.length / 4),
      });
    }
  }
  return edits;
}

function replaceText(result: ToolResult, replacement: string): ToolResult {
  if (result.type === "text") return { ...result, value: replacement };
  if (result.type !== "content") return result;
  const index = result.value.findIndex((part) => part.type === "text");
  return {
    ...result,
    value: result.value.flatMap<(typeof result.value)[number]>((part, at) => {
      if (part.type !== "text") return [part];
      return at === index ? [{ ...part, text: replacement }] : [];
    }),
  };
}

export function applyEdits(context: SessionContext, plan: Plan, edits: readonly Edit[]): void {
  if (edits.length === 0) return;
  const messages = [...context.messages];
  for (const edit of edits) {
    const candidate = plan.candidates.get(edit.wireIndex);
    if (!candidate) continue;
    const message = messages[candidate.message];
    if (message?.role !== "tool") continue;
    const part = message.content[candidate.part];
    if (part?.id !== candidate.id || toolText(part) !== candidate.text) continue;
    const content = [...message.content];
    content[candidate.part] = { ...part, result: replaceText(part.result, edit.replacement) };
    messages[candidate.message] = { ...message, content };
  }
  context.messages = messages;
}
