/**
 * Live Working Memory (RAM) & WYSIWYG Context Engine.
 *
 * Instead of hiding the model's context behind an opaque append-only chat log,
 * hollow exposes working memory directly to both the human and the model:
 * - Live File Slots: mounted workspace files read fresh from disk (never stale copies).
 * - Pinned Notes: always-visible editable working memory cards in the cached prefix.
 * - Direct Block Controls: 0-token reversible mute/unmute, in-place WYSIWYG edit, safe delete.
 * - Prompt Cache Frontier: exact hash-prefix tracking showing which blocks are cached vs live.
 * - 0-Token Hygiene: dedupe stale reads, mute bulky tool outputs, keep-code/drop-detour.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import * as canvasMod from "./canvas.ts";
import * as context from "./context.ts";
import { utcNow } from "./storage.ts";
import type { CacheState, Message, RamSlot, Session, TokenUsage } from "./types.ts";
import { errorText, isRecord } from "./types.ts";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".hollow",
  "dist",
  "build",
  "target",
  "__pycache__",
  ".next",
  ".venv",
  "venv",
  "coverage",
]);

const MAX_SLOT_BYTES = 256 * 1024;
const MAX_SLOT_LINES = 800;
const MAX_WORKSPACE_FILES = 2500;

export interface SlotView {
  id: string;
  kind: "file" | "note" | "canvas";
  title: string;
  path?: string;
  start_line?: number;
  end_line?: number;
  canvas_ids?: string[];
  canvas_depth?: number;
  pinned: boolean;
  muted: boolean;
  tokens: number;
  chars: number;
  lines: number;
  status: "live" | "note" | "canvas" | "frozen" | "missing" | "binary" | "error" | "truncated";
  hash: string;
  cached: boolean;
  preview: string;
  content?: string;
  error?: string;
  updated_at: string;
}

export interface RamBlock {
  id: string;
  kind: "system" | "pinned_ram" | "live_ram" | "user" | "assistant" | "tool" | "note";
  role: string;
  label: string;
  tokens: number;
  chars: number;
  muted: boolean;
  mute_reason?: string;
  cached: boolean;
  index?: number;
  slot_ids?: string[];
  tool_name?: string;
  read_path?: string;
  preview: string;
}

export interface RamSummary {
  active_tokens: number;
  muted_tokens: number;
  total_tokens: number;
  slot_tokens: number;
  cached_tokens_est: number;
  last_input_tokens: number;
  last_cached_tokens: number;
  cache_hit_pct: number;
  cache_boundary_index: number | null; // highest session message index inside the matched cached prefix
  matched_prefix_messages: number;
  total_payload_messages: number;
  slot_count: number;
  live_file_count: number;
  note_count: number;
  muted_count: number;
  stale_read_count: number;
  stale_read_tokens: number;
  bulky_tool_count: number;
  bulky_tool_tokens: number;
}

export interface PayloadPreviewItem {
  payload_index: number;
  role: string;
  source: "system" | "pinned_ram" | "live_ram" | "message";
  message_index?: number;
  tokens: number;
  cached: boolean;
  hash: string;
  preview: string;
  content: string;
  tool_calls?: Message["tool_calls"];
  tool_call_id?: string;
}

export interface RamSnapshot {
  summary: RamSummary;
  slots: SlotView[];
  blocks: RamBlock[];
  payload?: PayloadPreviewItem[];
}

export interface ComposedModelView {
  payload: Message[];
  hashes: string[];
  sources: Array<{ source: "system" | "pinned_ram" | "live_ram" | "message"; messageIndex?: number; slotIds?: string[] }>;
  slotViews: SlotView[];
}

// ---- workspace file helpers ---------------------------------------------------------------------

function normPosix(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** Resolve a workspace-relative path safely inside cwd (rejecting .. escapes and outside symlinks). */
export function resolveWorkspaceFile(filePath: string, cwd: string): { abs: string; rel: string } {
  const trimmed = filePath.trim();
  if (!trimmed) throw new Error("file path must not be empty");
  const root = fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd);
  const abs = path.resolve(root, trimmed);
  const rel = path.relative(root, abs);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`path '${filePath}' must stay inside the workspace`);
  }
  if (fs.existsSync(abs)) {
    const real = fs.realpathSync(abs);
    const realRel = path.relative(root, real);
    if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
      throw new Error(`symlink '${filePath}' escapes the workspace`);
    }
  }
  return { abs, rel: normPosix(rel) };
}

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Deterministic hash of one model-view message for prompt cache prefix tracking. */
export function hashModelMessage(message: Message): string {
  const canonical = JSON.stringify({
    role: message.role,
    content: message.content ?? null,
    tool_calls: message.tool_calls ?? null,
    tool_call_id: message.tool_call_id ?? null,
  });
  return sha256(canonical);
}

export function listWorkspaceFiles(cwd: string, query = "", limit = 60): string[] {
  const root = fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd);
  const all: string[] = [];
  const walk = (dir: string, relDir: string) => {
    if (all.length >= MAX_WORKSPACE_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (all.length >= MAX_WORKSPACE_FILES) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") && entry.name !== ".github") continue;
        walk(full, rel);
      } else if (entry.isFile()) {
        all.push(rel);
      }
    }
  };
  walk(root, "");
  const q = query.trim().toLowerCase();
  if (!q) return all.slice(0, limit);
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored: Array<{ file: string; score: number }> = [];
  for (const file of all) {
    const low = file.toLowerCase();
    if (!tokens.every((t) => low.includes(t))) continue;
    const base = path.posix.basename(low);
    let score = 0;
    if (base === q) score += 100;
    else if (base.startsWith(q)) score += 60;
    else if (low.startsWith(q)) score += 45;
    else if (base.includes(q)) score += 30;
    score -= file.length * 0.1;
    scored.push({ file, score });
  }
  scored.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  return scored.slice(0, limit).map((s) => s.file);
}

// ---- slot reading & formatting ------------------------------------------------------------------

export function ensureSlots(session: Session): RamSlot[] {
  if (!Array.isArray(session.slots)) session.slots = [];
  return session.slots;
}

function readSlotView(slot: RamSlot, cwd: string, includeContent = false, canvasData?: unknown): { view: SlotView; rendered: string } {
  if (slot.kind === "canvas") {
    const ids = Array.isArray(slot.canvas_ids) ? slot.canvas_ids : [];
    const depth = typeof slot.canvas_depth === "number" ? slot.canvas_depth : 1;
    const pinned = Boolean(slot.pinned);
    const body =
      pinned && typeof slot.content === "string" && slot.content.trim()
        ? slot.content
        : canvasMod.isCanvas(canvasData)
          ? canvasMod.renderClusterForRam(canvasData, ids, depth)
          : String(slot.content ?? `[canvas cluster: ${ids.join(", ")}]`);
    const lines = body ? body.split("\n").length : 0;
    const rendered = `### Canvas: ${slot.title} (${ids.join(", ")})\n${body}`.trim();
    const tokens = Math.ceil(context.estimateTextTokens(rendered));
    const view: SlotView = {
      id: slot.id,
      kind: "canvas",
      title: slot.title,
      canvas_ids: ids,
      canvas_depth: depth,
      pinned,
      muted: Boolean(slot.muted),
      tokens,
      chars: rendered.length,
      lines,
      status: pinned ? "frozen" : "canvas",
      hash: sha256(rendered),
      cached: false,
      preview: body.split(/\s+/).filter(Boolean).join(" ").slice(0, 120),
      updated_at: slot.updated_at,
      ...(includeContent ? { content: body } : {}),
    };
    return { view, rendered };
  }

  if (slot.kind === "note") {
    const body = String(slot.content ?? "");
    const lines = body ? body.split("\n").length : 0;
    const rendered = `### Note: ${slot.title}\n${body}`.trim();
    const tokens = Math.ceil(context.estimateTextTokens(rendered));
    const view: SlotView = {
      id: slot.id,
      kind: "note",
      title: slot.title,
      pinned: slot.pinned !== false,
      muted: Boolean(slot.muted),
      tokens,
      chars: rendered.length,
      lines,
      status: "note",
      hash: sha256(rendered),
      cached: false,
      preview: body.split(/\s+/).filter(Boolean).join(" ").slice(0, 120),
      updated_at: slot.updated_at,
      ...(includeContent ? { content: body } : {}),
    };
    return { view, rendered };
  }

  const rawPath = slot.path ?? slot.title;
  try {
    const { abs, rel } = resolveWorkspaceFile(rawPath, cwd);
    if (!fs.existsSync(abs)) {
      const rendered = `### File: ${rel}\n[missing on disk]`;
      return {
        rendered,
        view: {
          id: slot.id,
          kind: "file",
          title: slot.title || rel,
          path: rel,
          start_line: slot.start_line,
          end_line: slot.end_line,
          pinned: Boolean(slot.pinned),
          muted: Boolean(slot.muted),
          tokens: Math.ceil(context.estimateTextTokens(rendered)),
          chars: rendered.length,
          lines: 0,
          status: "missing",
          hash: sha256(rendered),
          cached: false,
          preview: "File not found on disk",
          error: "File not found on disk",
          updated_at: slot.updated_at,
        },
      };
    }
    const stat = fs.statSync(abs);
    if (!stat.isFile()) {
      throw new Error("not a regular file");
    }
    const buf = fs.readFileSync(abs);
    const probe = buf.subarray(0, Math.min(buf.length, 8192));
    if (probe.includes(0)) {
      const rendered = `### File: ${rel}\n[binary file, ${stat.size} bytes]`;
      return {
        rendered,
        view: {
          id: slot.id,
          kind: "file",
          title: slot.title || rel,
          path: rel,
          pinned: Boolean(slot.pinned),
          muted: Boolean(slot.muted),
          tokens: Math.ceil(context.estimateTextTokens(rendered)),
          chars: rendered.length,
          lines: 0,
          status: "binary",
          hash: sha256(rendered),
          cached: false,
          preview: `Binary file (${stat.size} bytes)`,
          updated_at: slot.updated_at,
        },
      };
    }
    const text = buf.subarray(0, MAX_SLOT_BYTES).toString("utf8");
    const allLines = text.split(/\r?\n/);
    const totalLines = allLines.length;
    const start = Math.max(1, slot.start_line ?? 1);
    const requestedEnd = slot.end_line && slot.end_line >= start ? Math.min(totalLines, slot.end_line) : Math.min(totalLines, start + MAX_SLOT_LINES - 1);
    const sliced = allLines.slice(start - 1, requestedEnd);
    const truncated = requestedEnd < totalLines || buf.length > MAX_SLOT_BYTES;
    const width = String(requestedEnd).length;
    const numbered = sliced.map((line, i) => `${String(start + i).padStart(width)} | ${line}`).join("\n");
    const rangeTag = slot.start_line || slot.end_line || truncated ? ` (lines ${start}-${requestedEnd} of ${totalLines})` : ` (${totalLines} lines)`;
    const truncNote = truncated ? `\n[truncated at ${requestedEnd}/${totalLines} lines; narrow start_line..end_line if needed]` : "";
    const rendered = `### File: ${rel}${rangeTag}\n\`\`\`\n${numbered}${truncNote}\n\`\`\``;
    const tokens = Math.ceil(context.estimateTextTokens(rendered));
    const firstNonEmpty = sliced.find((l) => l.trim().length > 0)?.trim() ?? "";
    const view: SlotView = {
      id: slot.id,
      kind: "file",
      title: slot.title || rel,
      path: rel,
      start_line: slot.start_line,
      end_line: slot.end_line,
      pinned: Boolean(slot.pinned),
      muted: Boolean(slot.muted),
      tokens,
      chars: rendered.length,
      lines: sliced.length,
      status: truncated ? "truncated" : "live",
      hash: sha256(rendered),
      cached: false,
      preview: firstNonEmpty.slice(0, 120) || `(${totalLines} lines)`,
      updated_at: slot.updated_at,
      ...(includeContent ? { content: numbered + truncNote } : {}),
    };
    return { view, rendered };
  } catch (error) {
    const msg = errorText(error);
    const rendered = `### File: ${rawPath}\n[error: ${msg}]`;
    return {
      rendered,
      view: {
        id: slot.id,
        kind: "file",
        title: slot.title || rawPath,
        path: rawPath,
        pinned: Boolean(slot.pinned),
        muted: Boolean(slot.muted),
        tokens: Math.ceil(context.estimateTextTokens(rendered)),
        chars: rendered.length,
        lines: 0,
        status: "error",
        hash: sha256(rendered),
        cached: false,
        preview: msg,
        error: msg,
        updated_at: slot.updated_at,
      },
    };
  }
}

// ---- model view composition ---------------------------------------------------------------------

function stripDisplayFields(message: Message): Message {
  const {
    speaker,
    activity: _activity,
    subagent: _subagent,
    draft: _draft,
    muted: _muted,
    mute_reason: _muteReason,
    usage: _usage,
    turn: _turn,
    ...rest
  } = message;
  if (speaker && speaker !== "hollow") return { role: "user", content: `[${speaker}]: ${message.content ?? ""}` };
  return rest;
}

/**
 * Compose the exact API payload from session messages + mounted live RAM slots.
 * - Preserves 100% API tool_call/tool_call_id validity even when individual messages are muted.
 * - Places pinned notes/files right after system prompt (prompt-cache friendly).
 * - Places live frontier files right before the final active user message (always fresh, keeps history cached).
 */
export function composeModelView(
  messages: Message[],
  slots: RamSlot[] = [],
  cwd: string = process.cwd(),
  includeSlotContent = false,
  canvasData?: unknown,
): ComposedModelView {
  const slotViews: SlotView[] = [];
  const pinnedSections: { id: string; text: string }[] = [];
  const frontierSections: { id: string; text: string }[] = [];

  for (const slot of slots) {
    const { view, rendered } = readSlotView(slot, cwd, includeSlotContent, canvasData);
    slotViews.push(view);
    if (view.muted) continue;
    if (view.pinned) pinnedSections.push({ id: view.id, text: rendered });
    else frontierSections.push({ id: view.id, text: rendered });
  }

  const canvasDigest = canvasMod.isCanvas(canvasData) ? canvasMod.renderFrontierDigest(canvasData) : "";
  if (canvasDigest) {
    frontierSections.push({ id: "canvas-digest", text: canvasDigest });
  }

  // Track which tool_call_ids belong to a muted assistant message so their tool results are omitted together.
  const omittedToolIds = new Set<string>();
  const toolNameByCallId = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "assistant" && message.tool_calls?.length) {
      for (const call of message.tool_calls) {
        toolNameByCallId.set(call.id, call.function?.name || "tool");
        if (message.muted) omittedToolIds.add(call.id);
      }
    }
  }

  const payload: Message[] = [];
  const sources: ComposedModelView["sources"] = [];

  const pushMsg = (msg: Message, source: ComposedModelView["sources"][number]) => {
    payload.push(msg);
    sources.push(source);
  };

  let startIdx = 0;
  if (messages[0]?.role === "system") {
    pushMsg(stripDisplayFields(messages[0]), { source: "system", messageIndex: 0 });
    startIdx = 1;
  }

  if (pinnedSections.length) {
    const text =
      "[hollow: pinned working memory — shared between user and model]\n" +
      "<working_memory pinned=\"true\">\n" +
      pinnedSections.map((s) => s.text).join("\n\n") +
      "\n</working_memory>";
    pushMsg({ role: "user", content: text }, { source: "pinned_ram", slotIds: pinnedSections.map((s) => s.id) });
  }

  // Collect active conversation messages.
  const bodyItems: Array<{ msg: Message; index: number }> = [];
  for (let i = startIdx; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === "tool") {
      const id = String(message.tool_call_id ?? "");
      if (omittedToolIds.has(id)) continue;
      if (message.muted) {
        const toolName = toolNameByCallId.get(id) ?? "tool";
        const stub = message.mute_reason?.trim() || `[muted ${toolName} output in working memory]`;
        bodyItems.push({ msg: { role: "tool", tool_call_id: id, content: stub }, index: i });
        continue;
      }
      bodyItems.push({ msg: stripDisplayFields(message), index: i });
      continue;
    }
    if (message.muted) continue;
    bodyItems.push({ msg: stripDisplayFields(message), index: i });
  }

  // Insert live frontier slots right before the final user message (if the conversation ends with a user prompt),
  // otherwise at the end (e.g., mid-turn after tool results) — keeping earlier history 100% cache-stable.
  let frontierInsertAt = bodyItems.length;
  if (frontierSections.length && bodyItems.length > 0 && bodyItems[bodyItems.length - 1].msg.role === "user") {
    frontierInsertAt = bodyItems.length - 1;
  }

  for (let i = 0; i < bodyItems.length; i++) {
    if (frontierSections.length && i === frontierInsertAt) {
      const text =
        "[hollow: live working memory — synced fresh from disk]\n" +
        "<live_files>\n" +
        frontierSections.map((s) => s.text).join("\n\n") +
        "\n</live_files>";
      pushMsg({ role: "user", content: text }, { source: "live_ram", slotIds: frontierSections.map((s) => s.id) });
    }
    pushMsg(bodyItems[i].msg, { source: "message", messageIndex: bodyItems[i].index });
  }
  if (frontierSections.length && frontierInsertAt === bodyItems.length) {
    const text =
      "[hollow: live working memory — synced fresh from disk]\n" +
      "<live_files>\n" +
      frontierSections.map((s) => s.text).join("\n\n") +
      "\n</live_files>";
    pushMsg({ role: "user", content: text }, { source: "live_ram", slotIds: frontierSections.map((s) => s.id) });
  }

  const hashes = payload.map(hashModelMessage);
  return { payload, hashes, sources, slotViews };
}

/** Update session.cache_state after an LLM call returns. */
export function recordCacheState(hashes: string[], usage: TokenUsage | undefined): CacheState {
  return {
    hashes,
    cached_tokens: usage?.cached_tokens ?? 0,
    input_tokens: usage?.input_tokens ?? 0,
    updated_at: utcNow(),
  };
}

/** Count how many leading payload messages still match the last LLM call's exact hashes. */
export function matchedCachePrefixCount(currentHashes: string[], cacheState?: CacheState | null): number {
  const prev = cacheState?.hashes;
  if (!prev?.length) return 0;
  let count = 0;
  const limit = Math.min(currentHashes.length, prev.length);
  while (count < limit && currentHashes[count] === prev[count]) count++;
  return count;
}

// ---- read-tool analysis & 0-token hygiene -------------------------------------------------------

export interface ReadToolHit {
  toolIndex: number;
  callId: string;
  path: string;
  offset?: number;
  limit?: number;
  tokens: number;
  muted: boolean;
}

/** Locate every `read` tool call and its matching tool result in messages. */
export function findReadToolCalls(messages: Message[], cwd: string = process.cwd()): ReadToolHit[] {
  const callMap = new Map<string, { path: string; offset?: number; limit?: number }>();
  for (const m of messages) {
    if (m.role !== "assistant" || !m.tool_calls?.length) continue;
    for (const call of m.tool_calls) {
      if (call.function?.name !== "read") continue;
      try {
        const parsed = JSON.parse(call.function.arguments || "{}");
        if (!isRecord(parsed) || typeof parsed.path !== "string" || !parsed.path.trim()) continue;
        let rel = normPosix(parsed.path.trim());
        try {
          rel = resolveWorkspaceFile(parsed.path, cwd).rel;
        } catch {
          // keep normalized path even if file no longer exists
        }
        const offset = typeof parsed.offset === "number" && Number.isInteger(parsed.offset) ? parsed.offset : undefined;
        const limit = typeof parsed.limit === "number" && Number.isInteger(parsed.limit) ? parsed.limit : undefined;
        callMap.set(call.id, { path: rel, offset, limit });
      } catch {
        // ignore malformed arguments
      }
    }
  }
  const hits: ReadToolHit[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "tool" || !m.tool_call_id) continue;
    const info = callMap.get(m.tool_call_id);
    if (!info) continue;
    hits.push({
      toolIndex: i,
      callId: m.tool_call_id,
      path: info.path,
      offset: info.offset,
      limit: info.limit,
      tokens: Math.ceil(context.estimateTextTokens(String(m.content ?? ""))),
      muted: Boolean(m.muted),
    });
  }
  return hits;
}

/** Find stale read tool outputs (older duplicates of the same file/range or already mounted in a live file slot). */
export function findStaleReads(messages: Message[], slots: RamSlot[], cwd: string = process.cwd()): ReadToolHit[] {
  const hits = findReadToolCalls(messages, cwd);
  const mountedPaths = new Set(
    slots
      .filter((s) => s.kind === "file" && !s.muted && s.path)
      .map((s) => normPosix(s.path!)),
  );
  const latestByKey = new Map<string, number>();
  for (const hit of hits) {
    if (hit.muted) continue;
    const key = `${hit.path}::${hit.offset ?? 1}::${hit.limit ?? ""}`;
    latestByKey.set(key, hit.toolIndex);
    // A full-file read supersedes earlier partial reads of the same file.
    if (!hit.offset && !hit.limit) latestByKey.set(`${hit.path}::FULL`, hit.toolIndex);
  }
  const stale: ReadToolHit[] = [];
  for (const hit of hits) {
    if (hit.muted) continue;
    if (mountedPaths.has(hit.path)) {
      stale.push(hit);
      continue;
    }
    const key = `${hit.path}::${hit.offset ?? 1}::${hit.limit ?? ""}`;
    const latestSame = latestByKey.get(key);
    const latestFull = latestByKey.get(`${hit.path}::FULL`);
    if ((latestSame !== undefined && hit.toolIndex < latestSame) || (latestFull !== undefined && hit.toolIndex < latestFull)) {
      stale.push(hit);
    }
  }
  return stale;
}

/** Mute all stale duplicate reads (0 LLM tokens). */
export function dedupeStaleReads(
  messages: Message[],
  slots: RamSlot[],
  cwd: string = process.cwd(),
): { mutedCount: number; savedTokens: number; files: string[] } {
  const stale = findStaleReads(messages, slots, cwd);
  const mountedPaths = new Set(
    slots.filter((s) => s.kind === "file" && !s.muted && s.path).map((s) => normPosix(s.path!)),
  );
  let savedTokens = 0;
  const files = new Set<string>();
  for (const hit of stale) {
    const reason = mountedPaths.has(hit.path)
      ? `[mounted live in working memory: ${hit.path}]`
      : `[superseded by newer read of ${hit.path}]`;
    messages[hit.toolIndex] = { ...messages[hit.toolIndex], muted: true, mute_reason: reason };
    savedTokens += Math.max(0, hit.tokens - 10);
    files.add(hit.path);
  }
  return { mutedCount: stale.length, savedTokens, files: [...files] };
}

/** Find verbose non-muted tool outputs before the latest assistant turn. */
export function findBulkyTools(messages: Message[], minTokens = 1500): Array<{ index: number; tokens: number }> {
  const limit = context.frozenFrom(messages);
  const result: Array<{ index: number; tokens: number }> = [];
  for (let i = 1; i < limit; i++) {
    const m = messages[i];
    if (m.role !== "tool" || m.muted) continue;
    const tokens = Math.ceil(context.estimateTextTokens(String(m.content ?? "")));
    if (tokens >= minTokens) result.push({ index: i, tokens });
  }
  return result;
}

/** Mute verbose old tool outputs (0 LLM tokens). */
export function muteBulkyTools(messages: Message[], minTokens = 1500): { mutedCount: number; savedTokens: number } {
  const bulky = findBulkyTools(messages, minTokens);
  let savedTokens = 0;
  for (const item of bulky) {
    messages[item.index] = {
      ...messages[item.index],
      muted: true,
      mute_reason: `[muted bulky tool output (~${item.tokens.toLocaleString("en-US")} tok saved)]`,
    };
    savedTokens += Math.max(0, item.tokens - 12);
  }
  return { mutedCount: bulky.length, savedTokens };
}

// ---- slot mutations -----------------------------------------------------------------------------

export function mountFileSlot(
  slots: RamSlot[],
  filePath: string,
  cwd: string,
  options: { startLine?: number; endLine?: number; pinned?: boolean } = {},
): RamSlot {
  const { rel } = resolveWorkspaceFile(filePath, cwd);
  const existing = slots.find(
    (s) =>
      s.kind === "file" &&
      s.path === rel &&
      (s.start_line ?? undefined) === (options.startLine ?? undefined) &&
      (s.end_line ?? undefined) === (options.endLine ?? undefined),
  );
  const now = utcNow();
  if (existing) {
    existing.muted = false;
    if (options.pinned !== undefined) existing.pinned = options.pinned;
    existing.updated_at = now;
    return existing;
  }
  const slot: RamSlot = {
    id: `slot-${crypto.randomBytes(4).toString("hex")}`,
    kind: "file",
    title: path.posix.basename(rel),
    path: rel,
    ...(options.startLine ? { start_line: options.startLine } : {}),
    ...(options.endLine ? { end_line: options.endLine } : {}),
    pinned: Boolean(options.pinned),
    muted: false,
    updated_at: now,
  };
  slots.push(slot);
  return slot;
}

export function upsertNoteSlot(
  slots: RamSlot[],
  input: { id?: string; title: string; content: string; pinned?: boolean },
): RamSlot {
  const title = input.title.trim() || "Note";
  const content = input.content.trim();
  if (!content) throw new Error("note content must not be empty");
  const now = utcNow();
  const existing = input.id
    ? slots.find((s) => s.id === input.id && s.kind === "note")
    : slots.find((s) => s.kind === "note" && s.title.toLowerCase() === title.toLowerCase());
  if (existing) {
    existing.title = title;
    existing.content = content;
    if (input.pinned !== undefined) existing.pinned = input.pinned;
    existing.muted = false;
    existing.updated_at = now;
    return existing;
  }
  const slot: RamSlot = {
    id: `note-${crypto.randomBytes(4).toString("hex")}`,
    kind: "note",
    title,
    content,
    pinned: input.pinned !== false,
    muted: false,
    updated_at: now,
  };
  slots.push(slot);
  return slot;
}

export function mountCanvasSlot(
  slots: RamSlot[],
  ids: string[],
  canvasData: unknown,
  options: { depth?: number; title?: string; pinned?: boolean } = {},
): RamSlot {
  const cleanIds = [...new Set(ids.map((s) => s.trim()).filter(Boolean))];
  if (!cleanIds.length) throw new Error("canvas mount requires at least one node ID");
  const depth = Math.max(0, Math.min(3, options.depth ?? 1));
  const pinned = Boolean(options.pinned);
  const key = [...cleanIds].sort().join(",");
  const now = utcNow();
  const frozen =
    pinned && canvasMod.isCanvas(canvasData)
      ? canvasMod.renderClusterForRam(canvasData, cleanIds, depth)
      : undefined;
  const existing = slots.find(
    (s) => s.kind === "canvas" && [...(s.canvas_ids ?? [])].sort().join(",") === key && (s.canvas_depth ?? 1) === depth,
  );
  if (existing) {
    existing.muted = false;
    existing.pinned = pinned;
    if (options.title?.trim()) existing.title = options.title.trim();
    if (pinned && frozen) existing.content = frozen;
    else if (!pinned) delete existing.content;
    existing.updated_at = now;
    return existing;
  }
  const slot: RamSlot = {
    id: `canvas-${crypto.randomBytes(4).toString("hex")}`,
    kind: "canvas",
    title: options.title?.trim() || `Canvas ${cleanIds.slice(0, 3).join(", ")}${cleanIds.length > 3 ? "…" : ""}`,
    canvas_ids: cleanIds,
    canvas_depth: depth,
    ...(frozen ? { content: frozen } : {}),
    pinned,
    muted: false,
    updated_at: now,
  };
  slots.push(slot);
  return slot;
}

export function refreshCanvasSlot(slots: RamSlot[], id: string, canvasData: unknown): RamSlot {
  const slot = slots.find((s) => s.id === id && s.kind === "canvas");
  if (!slot) throw new Error(`Canvas slot '${id}' not found.`);
  if (canvasMod.isCanvas(canvasData)) {
    slot.content = canvasMod.renderClusterForRam(canvasData, slot.canvas_ids ?? [], slot.canvas_depth ?? 1);
  }
  slot.updated_at = utcNow();
  return slot;
}

export function unmountSlot(slots: RamSlot[], idOrPath: string): RamSlot | null {
  const needle = idOrPath.trim();
  const norm = normPosix(needle);
  const idx = slots.findIndex(
    (s) => s.id === needle || (s.path && normPosix(s.path) === norm) || s.title.toLowerCase() === needle.toLowerCase(),
  );
  if (idx < 0) return null;
  const [removed] = slots.splice(idx, 1);
  return removed;
}

/** Promote a historical `read` tool output to a Live File Slot and mute all static reads of that file. */
export function promoteReadToSlot(
  messages: Message[],
  slots: RamSlot[],
  toolMsgIndex: number,
  cwd: string,
): { slot: RamSlot; mutedReads: number; savedTokens: number } {
  const hit = findReadToolCalls(messages, cwd).find((h) => h.toolIndex === toolMsgIndex);
  if (!hit) throw new Error(`message ${toolMsgIndex} is not a read tool result`);
  const startLine = hit.offset && hit.offset > 1 ? hit.offset : undefined;
  const endLine = hit.limit ? (hit.offset ?? 1) + hit.limit - 1 : undefined;
  const slot = mountFileSlot(slots, hit.path, cwd, { startLine, endLine, pinned: false });
  const deduped = dedupeStaleReads(messages, slots, cwd);
  return { slot, mutedReads: deduped.mutedCount, savedTokens: deduped.savedTokens };
}

// ---- direct message manipulation (WYSIWYG) ------------------------------------------------------

/** Toggle muted on one message (if assistant with tool_calls, syncs its matching tool results). */
export function setMessageMuted(messages: Message[], index: number, muted: boolean, reason?: string): void {
  if (!Number.isInteger(index) || index < 1 || index >= messages.length) {
    throw new Error(`message index ${index} out of range (1..${messages.length - 1})`);
  }
  const target = messages[index];
  messages[index] = muted
    ? { ...target, muted: true, ...(reason ? { mute_reason: reason } : {}) }
    : stripMute(target);
  if (target.role === "assistant" && target.tool_calls?.length) {
    const ids = new Set(target.tool_calls.map((c) => c.id));
    for (let i = index + 1; i < messages.length; i++) {
      if (messages[i].role === "tool" && ids.has(String(messages[i].tool_call_id ?? ""))) {
        messages[i] = muted
          ? { ...messages[i], muted: true, ...(reason ? { mute_reason: reason } : {}) }
          : stripMute(messages[i]);
      }
    }
  }
}

export function setRangeMuted(messages: Message[], start: number, end: number, muted: boolean, reason?: string): number {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end >= messages.length || start > end) {
    throw new Error(`invalid range ${start}..${end} (valid: 1..${messages.length - 1})`);
  }
  let count = 0;
  for (let i = start; i <= end; i++) {
    setMessageMuted(messages, i, muted, reason);
    count++;
  }
  return count;
}

export function unmuteAll(messages: Message[]): number {
  let count = 0;
  for (let i = 1; i < messages.length; i++) {
    if (messages[i].muted) {
      messages[i] = stripMute(messages[i]);
      count++;
    }
  }
  return count;
}

function stripMute(message: Message): Message {
  const { muted: _muted, mute_reason: _reason, ...rest } = message;
  return rest;
}

/** Edit any message's text in place (WYSIWYG) without dropping later turns. */
export function editMessageInPlace(messages: Message[], index: number, content: string): void {
  if (!Number.isInteger(index) || index < 1 || index >= messages.length) {
    throw new Error(`message index ${index} out of range (1..${messages.length - 1})`);
  }
  const { reasoning_items: _reasoning, ...rest } = messages[index];
  const value = rest.role === "assistant" ? content || null : content;
  messages[index] = { ...rest, content: value };
}

/** Delete a message cleanly while maintaining strict tool_call / tool_call_id pairing. */
export function deleteMessageSafe(messages: Message[], index: number): number {
  if (!Number.isInteger(index) || index < 1 || index >= messages.length) {
    throw new Error(`message index ${index} out of range (1..${messages.length - 1})`);
  }
  const target = messages[index];
  if (target.role === "assistant" && target.tool_calls?.length) {
    const ids = new Set(target.tool_calls.map((c) => c.id));
    const toRemove = new Set<number>([index]);
    for (let i = index + 1; i < messages.length; i++) {
      if (messages[i].role === "tool" && ids.has(String(messages[i].tool_call_id ?? ""))) toRemove.add(i);
    }
    for (const idx of [...toRemove].sort((a, b) => b - a)) messages.splice(idx, 1);
    return toRemove.size;
  }
  if (target.role === "tool" && target.tool_call_id) {
    const callId = target.tool_call_id;
    messages.splice(index, 1);
    for (let i = index - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === "assistant" && m.tool_calls?.some((c) => c.id === callId)) {
        const remaining = m.tool_calls.filter((c) => c.id !== callId);
        if (remaining.length) {
          messages[i] = { ...m, tool_calls: remaining };
        } else if (m.content) {
          const { tool_calls: _tc, ...rest } = m;
          messages[i] = rest;
        } else {
          messages.splice(i, 1);
          return 2;
        }
        break;
      }
    }
    return 1;
  }
  messages.splice(index, 1);
  return 1;
}

/**
 * "Keep code, drop detour": mute messages start..end (reversible!) and pin a compact note
 * capturing the actual workspace git diff stat so the model keeps the outcome without the detour tokens.
 */
export function keepCodeDropDetour(
  messages: Message[],
  slots: RamSlot[],
  start: number,
  end: number,
  cwd: string,
  title?: string,
): { mutedCount: number; savedTokens: number; note: RamSlot } {
  const span = messages.slice(start, end + 1);
  const beforeTokens = context.estimateTokens(span.filter((m) => !m.muted));
  const mutedCount = setRangeMuted(messages, start, end, true, "[detour muted — code changes kept on disk]");

  let diffStat = "";
  try {
    diffStat = execFileSync("git", ["status", "--short"], {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const stat = execFileSync("git", ["diff", "--stat"], {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (stat) diffStat = diffStat ? `${diffStat}\n\n${stat}` : stat;
  } catch {
    // not a git repo — fall back to assistant summary
  }
  const lastAssistant = [...span].reverse().find((m) => m.role === "assistant" && m.content)?.content ?? "";
  const snippet = String(lastAssistant).trim().slice(0, 320);
  const parts: string[] = [];
  parts.push(`Muted detour (messages #${start}..#${end}, ~${beforeTokens.toLocaleString("en-US")} tok freed). Workspace files kept intact.`);
  if (diffStat) parts.push(`Current workspace changes:\n\`\`\`\n${diffStat.slice(0, 1200)}\n\`\`\``);
  if (snippet) parts.push(`Last conclusion:\n${snippet}`);

  const note = upsertNoteSlot(slots, {
    title: title?.trim() || `Checkpoint #${start}-${end}`,
    content: parts.join("\n\n"),
    pinned: true,
  });
  return { mutedCount, savedTokens: beforeTokens, note };
}

// ---- inspection & telemetry ---------------------------------------------------------------------

function callNameMap(messages: Message[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "assistant" || !m.tool_calls?.length) continue;
    for (const c of m.tool_calls) map.set(c.id, c.function?.name || "tool");
  }
  return map;
}

export function inspectRam(session: Session, cwd: string = process.cwd(), includePayload = false): RamSnapshot {
  const messages = session.messages;
  const slots = ensureSlots(session);
  const composed = composeModelView(messages, slots, cwd, includePayload, session.canvas);
  const matchedPrefix = matchedCachePrefixCount(composed.hashes, session.cache_state);

  const cachedMessageIndices = new Set<number>();
  const cachedSlotIds = new Set<string>();
  let cachedTokensEst = 0;
  let cacheBoundaryIndex: number | null = null;

  for (let i = 0; i < composed.payload.length; i++) {
    const isCached = i < matchedPrefix;
    const tok = context.estimateTokens([composed.payload[i]]);
    if (isCached) {
      cachedTokensEst += tok;
      const src = composed.sources[i];
      if (src.messageIndex !== undefined) {
        cachedMessageIndices.add(src.messageIndex);
        cacheBoundaryIndex = src.messageIndex;
      }
      for (const sid of src.slotIds ?? []) cachedSlotIds.add(sid);
    }
  }

  for (const sv of composed.slotViews) {
    sv.cached = !sv.muted && cachedSlotIds.has(sv.id);
  }

  const toolNames = callNameMap(messages);
  const readHits = new Map(findReadToolCalls(messages, cwd).map((h) => [h.toolIndex, h]));
  const blocks: RamBlock[] = [];

  if (messages[0]?.role === "system") {
    const sysTok = context.estimateTokens([messages[0]]);
    blocks.push({
      id: "msg-0",
      kind: "system",
      role: "system",
      label: "System prompt",
      tokens: sysTok,
      chars: context.messageChars(messages[0]),
      muted: false,
      cached: cachedMessageIndices.has(0),
      index: 0,
      preview: context.preview(messages[0], 90),
    });
  }

  const pinnedSlots = composed.slotViews.filter((s) => s.pinned && !s.muted);
  if (pinnedSlots.length) {
    const tok = pinnedSlots.reduce((sum, s) => sum + s.tokens, 0);
    blocks.push({
      id: "ram-pinned",
      kind: "pinned_ram",
      role: "ram",
      label: `Pinned RAM (${pinnedSlots.length})`,
      tokens: tok,
      chars: pinnedSlots.reduce((sum, s) => sum + s.chars, 0),
      muted: false,
      cached: pinnedSlots.every((s) => s.cached),
      slot_ids: pinnedSlots.map((s) => s.id),
      preview: pinnedSlots.map((s) => s.title).join(", "),
    });
  }

  const liveSlots = composed.slotViews.filter((s) => !s.pinned && !s.muted);
  if (liveSlots.length) {
    const tok = liveSlots.reduce((sum, s) => sum + s.tokens, 0);
    blocks.push({
      id: "ram-live",
      kind: "live_ram",
      role: "ram",
      label: `Live Files (${liveSlots.length})`,
      tokens: tok,
      chars: liveSlots.reduce((sum, s) => sum + s.chars, 0),
      muted: false,
      cached: liveSlots.every((s) => s.cached),
      slot_ids: liveSlots.map((s) => s.id),
      preview: liveSlots.map((s) => s.path || s.title).join(", "),
    });
  }

  let mutedTokens = 0;
  let mutedCount = 0;
  const startIdx = messages[0]?.role === "system" ? 1 : 0;
  for (let i = startIdx; i < messages.length; i++) {
    const m = messages[i];
    const tok = context.estimateTokens([m]);
    const chars = context.messageChars(m);
    const isMuted = Boolean(m.muted);
    if (isMuted) {
      mutedTokens += tok;
      mutedCount++;
    }
    const isNote = m.role === "user" && typeof m.content === "string" && m.content.startsWith(context.NOTE_PREFIX);
    const toolName = m.role === "tool" ? toolNames.get(String(m.tool_call_id ?? "")) ?? "tool" : undefined;
    const readHit = readHits.get(i);
    const label =
      m.role === "user"
        ? isNote
          ? "Context note"
          : `User #${i}`
        : m.role === "assistant"
          ? m.tool_calls?.length
            ? `Assistant #${i} (${m.tool_calls.map((c) => c.function?.name).join(", ")})`
            : `Assistant #${i}`
          : `${toolName ?? "tool"} #${i}`;
    blocks.push({
      id: `msg-${i}`,
      kind: isNote ? "note" : m.role === "user" ? "user" : m.role === "assistant" ? "assistant" : "tool",
      role: m.role,
      label,
      tokens: tok,
      chars,
      muted: isMuted,
      ...(m.mute_reason ? { mute_reason: m.mute_reason } : {}),
      cached: !isMuted && cachedMessageIndices.has(i),
      index: i,
      ...(toolName ? { tool_name: toolName } : {}),
      ...(readHit ? { read_path: readHit.path } : {}),
      preview: context.preview(m, 90),
    });
  }

  const activeTokens = context.estimateTokens(composed.payload);
  const slotTokens = composed.slotViews.filter((s) => !s.muted).reduce((sum, s) => sum + s.tokens, 0);
  const staleReads = findStaleReads(messages, slots, cwd);
  const bulkyTools = findBulkyTools(messages);
  const lastInput = session.cache_state?.input_tokens ?? 0;
  const lastCached = session.cache_state?.cached_tokens ?? 0;
  const cacheHitPct =
    lastInput > 0
      ? Math.round((lastCached / lastInput) * 100)
      : activeTokens > 0
        ? Math.round((cachedTokensEst / activeTokens) * 100)
        : 0;

  const summary: RamSummary = {
    active_tokens: activeTokens,
    muted_tokens: mutedTokens,
    total_tokens: activeTokens + mutedTokens,
    slot_tokens: slotTokens,
    cached_tokens_est: cachedTokensEst,
    last_input_tokens: lastInput,
    last_cached_tokens: lastCached,
    cache_hit_pct: Math.min(100, Math.max(0, cacheHitPct)),
    cache_boundary_index: cacheBoundaryIndex,
    matched_prefix_messages: matchedPrefix,
    total_payload_messages: composed.payload.length,
    slot_count: composed.slotViews.length,
    live_file_count: composed.slotViews.filter((s) => s.kind === "file" && !s.muted).length,
    note_count: composed.slotViews.filter((s) => s.kind === "note" && !s.muted).length,
    muted_count: mutedCount,
    stale_read_count: staleReads.length,
    stale_read_tokens: staleReads.reduce((sum, h) => sum + Math.max(0, h.tokens - 10), 0),
    bulky_tool_count: bulkyTools.length,
    bulky_tool_tokens: bulkyTools.reduce((sum, b) => sum + Math.max(0, b.tokens - 12), 0),
  };

  const snapshot: RamSnapshot = { summary, slots: composed.slotViews, blocks };
  if (includePayload) {
    snapshot.payload = composed.payload.map((msg, i) => ({
      payload_index: i,
      role: msg.role,
      source: composed.sources[i].source,
      message_index: composed.sources[i].messageIndex,
      tokens: context.estimateTokens([msg]),
      cached: i < matchedPrefix,
      hash: composed.hashes[i],
      preview: context.preview(msg, 110),
      content: typeof msg.content === "string" ? msg.content : msg.content ? JSON.stringify(msg.content) : "",
      ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}),
      ...(msg.tool_call_id ? { tool_call_id: msg.tool_call_id } : {}),
    }));
  }
  return snapshot;
}

/** Human-readable ASCII summary for REPL `/ram` and model `context(action="ram")`. */
export function describeRam(session: Session, cwd: string = process.cwd()): string {
  const snap = inspectRam(session, cwd, false);
  const s = snap.summary;
  const num = (n: number) => n.toLocaleString("en-US");
  const lines: string[] = [
    `RAM: ~${num(s.active_tokens)} active tok (${num(s.muted_tokens)} muted) · cache prefix ${s.matched_prefix_messages}/${s.total_payload_messages} msgs (~${num(s.cached_tokens_est)} tok, ${s.cache_hit_pct}%)`,
  ];
  if (snap.slots.length) {
    lines.push("Mounted slots:");
    for (const slot of snap.slots) {
      const flags = [
        slot.kind === "file" ? slot.status : "note",
        slot.pinned ? "pinned" : "live",
        slot.muted ? "muted" : "",
        slot.cached ? "cached" : "",
      ]
        .filter(Boolean)
        .join(",");
      const loc = slot.path
        ? `${slot.path}${slot.start_line || slot.end_line ? `:${slot.start_line ?? 1}-${slot.end_line ?? "end"}` : ""}`
        : slot.title;
      lines.push(`  ${slot.id}  [${flags}]  ~${num(slot.tokens)} tok  ${loc}`);
    }
  } else {
    lines.push("Mounted slots: (none)");
  }
  if (s.stale_read_count > 0) {
    lines.push(`Hint: ${s.stale_read_count} stale read(s) can be deduped (~${num(s.stale_read_tokens)} tok recoverable via dedupe).`);
  }
  return lines.join("\n");
}
