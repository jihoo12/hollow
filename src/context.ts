/**
 * The context tool: the agent inspects, prunes and compresses its own conversation.
 *
 * The harness never trims the conversation by itself. The model decides what to keep.
 */

import { truncate } from "./tools.ts";
import type { CacheState, Message, RamSlot, Session, ToolArgs, ToolSpec } from "./types.ts";
import { errorText, isRecord } from "./types.ts";
import * as ram from "./ram.ts";

export interface RamToolContext {
  slots: RamSlot[];
  getCacheState?: () => CacheState | null | undefined;
  cwd?: string;
  onChange?: () => void;
}

export const NOTE_PREFIX = "[context note written by the assistant, not the user]\n";
export const SPEC: ToolSpec = {
  type: "function",
  function: {
    name: "context",
    description:
      "Manage your shared Working Memory (RAM) and conversation context (nothing trims it for you). " +
      "History: list (index/size/preview), show (one message), set (rewrite message), replace (fold/remove start..end), " +
      "batch (atomic high-to-low edits). " +
      "Live RAM (0-token, reversible): ram (inspect mounted slots & cache frontier), " +
      "mount (mount a live workspace file that stays synced from disk and auto-dedupes stale reads), " +
      "unmount (remove a slot by id or path), pin (create/update a pinned working-memory note), " +
      "unpin (remove a note), mute/unmute (toggle reversible exclusion on index or start..end), " +
      "dedupe (mute superseded stale read outputs). " +
      "A tool call and its output stay paired. Index 0 (system) and the current step cannot be changed.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "show", "set", "replace", "batch", "ram", "mount", "unmount", "pin", "unpin", "mute", "unmute", "dedupe"],
        },
        index: { type: "integer", description: "show/set/mute/unmute: message index." },
        start: { type: "integer", description: "replace/mute/unmute: first index." },
        end: { type: "integer", description: "replace/mute/unmute: last index (inclusive)." },
        content: { type: "string", description: "set/replace/pin: text content." },
        path: { type: "string", description: "mount/unmount: workspace-relative file path." },
        start_line: { type: "integer", description: "mount: optional 1-based start line." },
        end_line: { type: "integer", description: "mount: optional 1-based end line." },
        pinned: { type: "boolean", description: "mount/pin: true keeps slot in the cached prefix; false keeps live file fresh at the frontier." },
        id: { type: "string", description: "unmount/pin/unpin: slot id." },
        title: { type: "string", description: "pin/unpin: note title." },
        edits: {
          type: "array",
          description: "batch: list of non-overlapping set/replace operations applied atomically.",
          items: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["set", "replace"] },
              index: { type: "integer" },
              start: { type: "integer" },
              end: { type: "integer" },
              content: { type: "string" },
            },
            required: ["action"],
          },
        },
      },
      required: ["action"],
    },
  },
};

const number = (value: number) => value.toLocaleString("en-US");

export function messageChars(message: Message): number {
  let size = (message.content ?? "").length;
  for (const call of message.tool_calls ?? []) {
    const fn = call.function ?? {};
    size += (fn.name ?? "").length + (fn.arguments ?? "").length;
  }
  return size;
}

/** Estimate tokens with script awareness: ASCII ~4 chars/token, non-ASCII (CJK/Hangul/emoji) ~1 char/token. */
export function estimateTextTokens(text: string): number {
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    units += text.charCodeAt(i) <= 0x7f ? 1 : 4;
  }
  return units / 4;
}

export function estimateTokens(messages: Message[]): number {
  let total = 0;
  for (const message of messages) {
    if (message.content) total += estimateTextTokens(message.content);
    for (const call of message.tool_calls ?? []) {
      const fn = call.function ?? {};
      if (fn.name) total += estimateTextTokens(fn.name);
      if (fn.arguments) total += estimateTextTokens(fn.arguments);
    }
  }
  return Math.floor(total);
}

export function preview(message: Message, width = 70): string {
  const parts: string[] = [];
  if (message.content) parts.push(message.content);
  for (const call of message.tool_calls ?? []) {
    const fn = call.function ?? {};
    parts.push(`-> ${fn.name}(${fn.arguments ?? ""})`);
  }
  if (message.reasoning_items?.length) parts.push("[+reasoning]");
  const text = parts.join(" ").split(/\s+/).filter(Boolean).join(" ");
  const chars = Array.from(text);
  return chars.length <= width ? text : chars.slice(0, width - 1).join("") + "…";
}

export function describe(messages: Message[]): string {
  const lines = [`${messages.length} messages, ~${number(estimateTokens(messages))} tokens (est)`];
  messages.forEach((message, index) => {
    const flag = message.muted ? " [muted]" : "";
    lines.push(
      `${String(index).padStart(4)}  ${message.role.padEnd(9)} ${number(messageChars(message)).padStart(7)}  ${preview(message)}${flag}`,
    );
  });
  return lines.join("\n");
}

/** Index of the latest assistant message: it and everything after belong to the current step. */
export function frozenFrom(messages: Message[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === "assistant") return index;
  }
  return messages.length;
}

function integer(args: ToolArgs, key: string): number {
  const value = args[key];
  if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`'${key}' must be an integer`);
  return value;
}

function editable(messages: Message[], index: number, limit = frozenFrom(messages)): void {
  if (!(index >= 1 && index < limit)) throw new Error(`index ${index} is not editable (editable: 1..${limit - 1})`);
}

function checkRange(messages: Message[], start: number, end: number, limit?: number): void {
  if (start > end) throw new Error("start must be <= end");
  editable(messages, start, limit);
  editable(messages, end, limit);
  const span = messages.slice(start, end + 1);
  const called = new Set(span.flatMap((message) => (message.tool_calls ?? []).map((call) => call.id)));
  const answered = new Set(span.filter((message) => message.role === "tool").map((message) => String(message.tool_call_id)));
  const unmatched = [...called, ...answered].filter((id) => !(called.has(id) && answered.has(id)));
  if (unmatched.length) {
    throw new Error(
      "range splits a tool call from its output; widen it to include both " +
        `(unmatched: ${[...new Set(unmatched.map(String))].sort().join(", ")})`,
    );
  }
}

function applySet(messages: Message[], index: number, content: string): string {
  const before = messageChars(messages[index]);
  // an assistant message with tool calls may have no text; drop stale reasoning_items when rewriting text
  const { reasoning_items: _reasoning, ...rest } = messages[index];
  const value = rest.role === "assistant" ? content || null : content;
  messages[index] = { ...rest, content: value };
  return `set message ${index}: ${number(before)} -> ${number(messageChars(messages[index]))} chars`;
}

function applyReplace(messages: Message[], start: number, end: number, content: string): { summary: string; verb: string; before: number } {
  const span = messages.slice(start, end + 1);
  const before = span.reduce((sum, message) => sum + messageChars(message), 0);
  const note: Message[] = content.trim() ? [{ role: "user", content: NOTE_PREFIX + content }] : [];
  messages.splice(start, end - start + 1, ...note);
  const verb = note.length ? "replaced" : "removed";
  return { verb, before, summary: `${verb} messages ${start}..${end} (${number(before)} chars)` };
}

/**
 * Run one context action. limit is the first index that can't be changed: by default the current step's
 * messages are frozen; between steps (context recovery) everything after the system message is editable.
 */
export function apply(messages: Message[], args: ToolArgs, limit?: number, ramCtx?: RamToolContext): string {
  const action = args.action;
  if (action === "list") return describe(messages);
  if (action === "ram") {
    const fakeSession: Session = {
      id: "active",
      model: "",
      auth_mode: "",
      created_at: "",
      updated_at: null,
      messages,
      slots: ramCtx?.slots ?? [],
      cache_state: ramCtx?.getCacheState?.() ?? undefined,
    };
    return ram.describeRam(fakeSession, ramCtx?.cwd ?? process.cwd());
  }
  if (action === "mount") {
    if (!ramCtx) throw new Error("live RAM slots are not active in this context");
    const filePath = typeof args.path === "string" ? args.path.trim() : "";
    if (!filePath) throw new Error("'path' must be a workspace-relative file path");
    const startLine = typeof args.start_line === "number" && Number.isInteger(args.start_line) ? args.start_line : undefined;
    const endLine = typeof args.end_line === "number" && Number.isInteger(args.end_line) ? args.end_line : undefined;
    const pinned = typeof args.pinned === "boolean" ? args.pinned : false;
    const cwd = ramCtx.cwd ?? process.cwd();
    const slot = ram.mountFileSlot(ramCtx.slots, filePath, cwd, { startLine, endLine, pinned });
    const deduped = ram.dedupeStaleReads(messages, ramCtx.slots, cwd);
    ramCtx.onChange?.();
    const extra = deduped.mutedCount ? `; auto-muted ${deduped.mutedCount} stale read(s) (~${number(deduped.savedTokens)} tok saved)` : "";
    return `mounted live file ${slot.path} as ${slot.id} (${slot.pinned ? "pinned prefix" : "live frontier"})${extra}`;
  }
  if (action === "unmount") {
    if (!ramCtx) throw new Error("live RAM slots are not active in this context");
    const key = typeof args.id === "string" && args.id.trim() ? args.id : typeof args.path === "string" ? args.path : "";
    if (!key.trim()) throw new Error("provide 'id' or 'path' to unmount");
    const removed = ram.unmountSlot(ramCtx.slots, key);
    if (!removed) throw new Error(`no mounted slot matches '${key}'`);
    ramCtx.onChange?.();
    return `unmounted ${removed.kind} slot ${removed.id} (${removed.path ?? removed.title})`;
  }
  if (action === "pin") {
    if (!ramCtx) throw new Error("live RAM slots are not active in this context");
    const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : "Note";
    const content = typeof args.content === "string" ? args.content : "";
    if (!content.trim()) throw new Error("'content' must be a non-empty string");
    const slot = ram.upsertNoteSlot(ramCtx.slots, {
      id: typeof args.id === "string" ? args.id : undefined,
      title,
      content,
      pinned: typeof args.pinned === "boolean" ? args.pinned : true,
    });
    ramCtx.onChange?.();
    return `pinned note '${slot.title}' (${slot.id})`;
  }
  if (action === "unpin") {
    if (!ramCtx) throw new Error("live RAM slots are not active in this context");
    const key = typeof args.id === "string" && args.id.trim() ? args.id : typeof args.title === "string" ? args.title : "";
    if (!key.trim()) throw new Error("provide 'id' or 'title' to unpin");
    const removed = ram.unmountSlot(ramCtx.slots, key);
    if (!removed) throw new Error(`no pinned note matches '${key}'`);
    ramCtx.onChange?.();
    return `removed note '${removed.title}' (${removed.id})`;
  }
  if (action === "mute" || action === "unmute") {
    const mute = action === "mute";
    const cap = limit ?? frozenFrom(messages);
    if (args.index !== undefined) {
      const index = integer(args, "index");
      editable(messages, index, cap);
      ram.setMessageMuted(messages, index, mute);
      ramCtx?.onChange?.();
      return `${mute ? "muted" : "unmuted"} message ${index}`;
    }
    const start = integer(args, "start");
    const end = integer(args, "end");
    editable(messages, start, cap);
    editable(messages, end, cap);
    if (start > end) throw new Error("start must be <= end");
    const count = ram.setRangeMuted(messages, start, end, mute);
    ramCtx?.onChange?.();
    return `${mute ? "muted" : "unmuted"} ${count} message(s) (${start}..${end})`;
  }
  if (action === "dedupe") {
    const res = ram.dedupeStaleReads(messages, ramCtx?.slots ?? [], ramCtx?.cwd ?? process.cwd());
    if (res.mutedCount) ramCtx?.onChange?.();
    return res.mutedCount
      ? `deduped ${res.mutedCount} stale read(s) across ${res.files.join(", ")} (~${number(res.savedTokens)} tok saved)`
      : "no stale duplicate reads found";
  }
  if (action === "show") {
    const index = integer(args, "index");
    if (!(index >= 0 && index < messages.length)) {
      throw new Error(`index ${index} out of range 0..${messages.length - 1}`);
    }
    const message = messages[index];
    const shown: Record<string, unknown> = {};
    for (const key of ["role", "content", "tool_calls", "tool_call_id"]) {
      if (key in message) shown[key] = message[key];
    }
    return truncate(JSON.stringify(shown, null, 1));
  }
  if (action === "set") {
    const index = integer(args, "index");
    editable(messages, index, limit);
    const content = args.content;
    if (typeof content !== "string") throw new Error("'content' must be a string");
    return applySet(messages, index, content);
  }
  if (action === "replace") {
    const start = integer(args, "start");
    const end = integer(args, "end");
    checkRange(messages, start, end, limit);
    const content = args.content ?? "";
    if (typeof content !== "string") throw new Error("'content' must be a string");
    const { summary } = applyReplace(messages, start, end, content);
    return (
      `${summary}; indexes after ${start} shifted. ` +
      `Now ${messages.length} messages, ~${number(estimateTokens(messages))} tokens.`
    );
  }
  if (action === "batch") {
    if (!Array.isArray(args.edits) || !args.edits.length) {
      throw new Error("'edits' must be a non-empty array of set/replace operations");
    }
    type ParsedEdit =
      | { action: "set"; start: number; end: number; content: string }
      | { action: "replace"; start: number; end: number; content: string };
    const parsed: ParsedEdit[] = [];
    for (const raw of args.edits) {
      if (!isRecord(raw)) throw new Error("each edit in 'edits' must be an object");
      if (raw.action === "set") {
        const index = integer(raw, "index");
        editable(messages, index, limit);
        if (typeof raw.content !== "string") throw new Error("'content' must be a string");
        parsed.push({ action: "set", start: index, end: index, content: raw.content });
      } else if (raw.action === "replace") {
        const start = integer(raw, "start");
        const end = integer(raw, "end");
        checkRange(messages, start, end, limit);
        const content = raw.content ?? "";
        if (typeof content !== "string") throw new Error("'content' must be a string");
        parsed.push({ action: "replace", start, end, content });
      } else {
        throw new Error(`unknown batch edit action '${String(raw.action)}' (use 'set' or 'replace')`);
      }
    }
    // Check for overlapping ranges before mutating anything.
    const ascending = [...parsed].sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 1; i < ascending.length; i++) {
      if (ascending[i].start <= ascending[i - 1].end) {
        throw new Error(
          `overlapping batch edits: ${ascending[i - 1].start}..${ascending[i - 1].end} and ${ascending[i].start}..${ascending[i].end}`,
        );
      }
    }
    const beforeTokens = estimateTokens(messages);
    const reports: string[] = [];
    // Apply from highest index down so lower indexes never shift.
    for (const edit of ascending.reverse()) {
      if (edit.action === "set") reports.push(applySet(messages, edit.start, edit.content));
      else reports.push(applyReplace(messages, edit.start, edit.end, edit.content).summary);
    }
    return (
      `applied ${reports.length} edits (${reports.reverse().join("; ")}). ` +
      `Now ${messages.length} messages, ~${number(beforeTokens)} -> ~${number(estimateTokens(messages))} tokens.`
    );
  }
  throw new Error(`unknown action '${String(action)}'`);
}

export function makeHandler(messages: Message[], unfrozen = false, ramCtx?: RamToolContext): (args: ToolArgs) => string {
  return (args) => {
    try {
      const result = apply(messages, args, unfrozen ? messages.length : undefined, ramCtx);
      if (args.action === "set" || args.action === "replace" || args.action === "batch") ramCtx?.onChange?.();
      return result;
    } catch (error) {
      return `[error] ${errorText(error)}`;
    }
  };
}
