/**
 * Local browser UI (--web): the same agent behind a page instead of the terminal.
 *
 * The page comes from the active profile's ui/ folder when it has an index.html, so the agent can rebuild
 * its own interface; otherwise from the built-in src/web/. /_safe/ always serves the built-in page. Open
 * pages reload when the profile's UI files change. The API is described in src/web/API.md.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { interrupt, isInterrupt } from "./abort.ts";
import { buildInitialMessages, MaxStepsReached } from "./agent.ts";
import * as canvasMod from "./canvas.ts";
import * as context from "./context.ts";
import * as oauth from "./oauth.ts";
import {
  applySystemPrompt, createProfile, listProfiles, loadSystemPrompt, profileDir, profileName, profileUiDir,
  profileUiLayer, type ProfileUiLayer, WEB_DIR,
} from "./profiles.ts";
import {
  activateSession, authModeOf, contextWarn, EFFORT_LEVELS, firstUserText, normalizeEffort, replaceMessages,
  runSessionTurn, sessionDelegates, sessionEffort, sessionModel, sessionTree, checkoutTurn, undoProfile,
} from "./sessions.ts";
import * as treeMod from "./tree.ts";
import * as checkpoints from "./checkpoints.ts";
import * as distillMod from "./distill.ts";
import * as evolveMod from "./evolve.ts";
import * as feedback from "./feedback.ts";
import * as ram from "./ram.ts";
import { listSessions } from "./storage.ts";
import * as swarmMod from "./swarm.ts";
import type { Args, Message, Session } from "./types.ts";
import { errorText, isRecord } from "./types.ts";
import * as ui from "./ui.ts";

export const DEFAULT_PORT = 8765;
export const KEEPALIVE_MS = 15_000; // between SSE comments, so dead connections are noticed
export const UI_POLL_MS = 700; // how often the profile's UI files are checked for changes
export const MAX_BODY = 1 << 20;
const MAX_UI_FILES = 2_000;
export const CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'";
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".wasm": "application/wasm",
};

/** Injected into served pages: reloads when UI files change (waiting until any active turn finishes). */
export const LIVE_SCRIPT = `(() => {
  const fromHash = new URLSearchParams(location.hash.slice(1)).get("token");
  if (fromHash) sessionStorage.setItem("hollow-token", fromHash);
  const token = sessionStorage.getItem("hollow-token");
  if (!token) return;
  let banner = null;
  function showBanner(text, reloadable) {
    if (!document.body) return;
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "hollow-live-banner";
      banner.style.cssText =
        "position:fixed;right:16px;bottom:16px;z-index:9999;display:flex;align-items:center;gap:10px;" +
        "padding:8px 12px;border-radius:10px;border:1px solid rgba(128,128,128,.35);" +
        "background:var(--panel,#1c1c1e);color:var(--text,#f2f2f7);font:12.5px/1.4 system-ui,sans-serif;" +
        "box-shadow:0 8px 24px rgba(0,0,0,.22)";
      document.body.appendChild(banner);
    }
    banner.replaceChildren();
    const label = document.createElement("span");
    label.textContent = text;
    banner.appendChild(label);
    if (reloadable) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Reload";
      btn.style.cssText =
        "padding:3px 9px;border-radius:7px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;font:inherit";
      btn.onclick = () => location.reload();
      banner.appendChild(btn);
    }
  }
  function hasUnsentDraft() {
    const el = document.activeElement;
    return !!(el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && el.type === "text")) && el.value.trim());
  }
  let delay = 1000;
  async function listen() {
    try {
      const response = await fetch("/api/events", { headers: { "X-Hollow-Token": token } });
      if (response.status === 401) return;
      if (response.ok) {
        delay = 1000;
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value;
          let end;
          while ((end = buffer.indexOf("\\n\\n")) >= 0) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (!block.startsWith("data: ")) continue;
            const event = JSON.parse(block.slice(6));
            if (event.type === "ui_pending") showBanner("UI updated — will reload after turn", false);
            else if (event.type === "ui_changed") {
              if (hasUnsentDraft()) showBanner("UI updated", true);
              else location.reload();
            }
          }
        }
      }
    } catch {}
    setTimeout(listen, delay);
    delay = Math.min(delay * 2, 10000);
  }
  listen();
})();
`;

export class Busy extends Error {
  constructor() {
    super("hollow is busy with a turn. Wait for it or press Stop.");
    this.name = "Busy";
  }
}

type Subscriber = (line: string) => void;

/** Fans events out to every open page, and replays the running turn to pages that join late. */
export class Hub {
  subscribers = new Set<Subscriber>();
  turn: string[] = [];
  confirmId: string | null = null;
  private answer: ((allow: boolean) => void) | null = null;

  /** Send an event that is part of the turn (replayed to pages that connect mid-turn). */
  emit(type: string, data: Record<string, unknown> = {}): void {
    const line = JSON.stringify({ type, ...data });
    this.turn.push(line);
    for (const subscriber of this.subscribers) subscriber(line);
  }

  /** Send an event only to the pages open right now. */
  broadcast(type: string, data: Record<string, unknown> = {}): void {
    const line = JSON.stringify({ type, ...data });
    for (const subscriber of this.subscribers) subscriber(line);
  }

  startTurn(text: string, from: number | null = null): void {
    this.turn = [];
    this.emit("turn_start", from === null ? { text } : { text, from });
  }

  endTurn(): void {
    this.emit("idle");
    this.turn = [];
  }

  subscribe(subscriber: Subscriber): () => void {
    for (const line of this.turn) subscriber(line);
    this.subscribers.add(subscriber);
    return () => this.subscribers.delete(subscriber);
  }

  /** Wait until a page answers (or the turn is stopped). */
  askConfirm(signal?: AbortSignal, task: string | null = null): Promise<boolean> {
    const id = crypto.randomBytes(8).toString("hex");
    this.confirmId = id;
    this.emit("confirm", task === null ? { id } : { id, task });
    return new Promise<boolean>((resolve, reject) => {
      const onAbort = () => {
        this.answer = null;
        reject(signal?.reason);
      };
      this.answer = (allow) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(allow);
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
    }).finally(() => {
      this.confirmId = null;
      this.emit("confirmed", { id });
    });
  }

  answerConfirm(id: string, allow: boolean): boolean {
    if (id !== this.confirmId || !this.answer) return false;
    const answer = this.answer;
    this.answer = null;
    answer(allow);
    return true;
  }
}

/** ui.Frontend that turns a turn's output into events for the page. Inside a sub-agent, events carry its id. */
export class WebFrontend implements ui.Subagent {
  hub: Hub;
  task: string | null;

  constructor(hub: Hub, task: string | null = null) {
    this.hub = hub;
    this.task = task;
  }

  private emit(type: string, data: Record<string, unknown> = {}): void {
    this.hub.emit(type, this.task === null ? data : { ...data, task: this.task });
  }

  text(chunk: string): void {
    this.emit("text", { text: chunk });
  }

  textEnd(): void {
    this.emit("text_end");
  }

  message(content: string): void {
    this.emit("message", { text: content });
  }

  toolCall(name: string, detail: string): void {
    this.emit("tool_call", { name, detail });
  }

  confirm(signal?: AbortSignal): Promise<boolean> {
    return this.hub.askConfirm(signal, this.task);
  }

  toolResult(name: string, result: string): void {
    this.emit("tool_result", { name, result });
  }

  notice(text: string): void {
    this.emit("notice", { text });
  }

  subagent(title: string): ui.Subagent {
    const id = crypto.randomBytes(6).toString("hex");
    this.emit("task_start", { id, title });
    return new WebFrontend(this.hub, id);
  }

  close(): void {
    if (this.task !== null) this.emit("task_end");
  }
}

export function sessionSummary(session: Session): Record<string, unknown> {
  return {
    id: session.id,
    updated_at: session.updated_at,
    messages: session.messages.length,
    preview: firstUserText(session).split(/\s+/).filter(Boolean).join(" ").slice(0, 80),
  };
}

/** What the page shows of a stored message: no opaque reasoning items, plus its index in the session. */
export function visibleMessage(message: Message, index?: number): Record<string, unknown> {
  const shown: Record<string, unknown> = {};
  for (const key of ["role", "content", "tool_calls", "tool_call_id", "speaker", "activity", "subagent", "muted", "mute_reason", "turn"]) {
    if (key in message) shown[key] = message[key];
  }
  if (index !== undefined) shown.index = index;
  return shown;
}

/** A message the user wrote (not a context note the assistant left), which can be edited and run again. */
export function isEditable(message: Message | undefined): boolean {
  return message?.role === "user" && typeof message.content === "string" && !message.content.startsWith(context.NOTE_PREFIX);
}

/** A cheap fingerprint of a folder's files (paths, sizes, times), to notice edits by polling. */
export function folderSignature(dir: string | null): string {
  if (dir === null) return "builtin";
  const parts: string[] = [dir];
  const walk = (current: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (parts.length > MAX_UI_FILES) return;
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        try {
          const stat = fs.statSync(full);
          parts.push(`${full}:${stat.size}:${stat.mtimeMs}`);
        } catch {
          // removed while walking
        }
      }
    }
  };
  walk(dir);
  return crypto.createHash("sha1").update(parts.join("\n")).digest("hex");
}

/** The file under root that a URL path names, or null if it escapes root or doesn't exist. */
export function resolveStatic(root: string, urlPath: string): string | null {
  let relative: string;
  try {
    relative = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (relative.includes("\0")) return null;
  let file = path.resolve(root, "." + path.posix.normalize("/" + relative));
  const inside = path.relative(root, file);
  if (inside.startsWith("..") || path.isAbsolute(inside)) return null;
  try {
    if (fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
    return fs.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

export function injectUiLayer(html: string, layer: ProfileUiLayer): string {
  let result = html;
  if (layer.css) {
    const link = '<link rel="stylesheet" href="/_custom/custom.css">';
    // The built-in page also contains </head> in widget document templates in its body script.
    const headEnd = result.toLowerCase().indexOf("</head>");
    result = headEnd >= 0 ? result.slice(0, headEnd) + link + result.slice(headEnd) : link + result;
  }
  if (layer.js) {
    const script = '<script src="/_custom/custom.js"></script>';
    const bodyEnd = result.toLowerCase().lastIndexOf("</body>");
    result = bodyEnd >= 0 ? result.slice(0, bodyEnd) + script + result.slice(bodyEnd) : result + script;
  }
  return result;
}

export function injectLiveReload(html: string): string {
  const tag = '<script src="/_hollow/live.js"></script>';
  const at = html.toLowerCase().lastIndexOf("</body>");
  return at >= 0 ? html.slice(0, at) + tag + html.slice(at) : html + tag;
}

export class WebApp {
  args: Args;
  credentials: oauth.Credentials | null;
  authMode: string;
  session: Session;
  hub = new Hub();
  token = crypto.randomBytes(24).toString("base64url");
  port = 0;
  busy = false; // a turn or command holds the session
  /** The running turn: aborted by Stop. */
  controller: AbortController | null = null;
  /** Settles when the running turn has finished and been saved. */
  running: Promise<void> = Promise.resolve();
  server: http.Server | null = null;
  private activeSwarm: swarmMod.SwarmRuntime | null = null;
  private workerTokens = new Map<string, { author: canvasMod.Author; focus?: string; seenBatches: Set<string> }>();
  private evolveController: AbortController | null = null;
  private activeEvolveId: string | null = null;
  evolveRoot: string = evolveMod.DEFAULT_EVOLVE_DIR;
  private uiSignature = "";
  private uiPending = false;
  private poller: NodeJS.Timeout | undefined;

  constructor(args: Args, credentials: oauth.Credentials | null, session: Session) {
    this.args = args;
    this.credentials = credentials;
    this.authMode = authModeOf(credentials);
    this.session = session;
  }

  // ---- state ------------------------------------------------------------------------------------

  state(): Record<string, unknown> {
    const { args, session } = this;
    const current = profileName(args, session);
    const profiles = listProfiles(args.profilesDir);
    const ramSnap = ram.inspectRam(session, process.cwd(), false);
    const canvas = canvasMod.ensureCanvas(session);
    const swarm = swarmMod.ensureSwarm(session);
    return {
      session: { id: session.id, saved: session.updated_at !== null },
      model: sessionModel(args, this.authMode, session),
      effort: sessionEffort(args, session) ?? "default",
      efforts: [...EFFORT_LEVELS],
      profile: current,
      profiles: profiles.length ? profiles : [current],
      ui: this.uiMode(),
      auth_mode: this.authMode,
      confirm: args.confirm,
      context_tokens: ramSnap.summary.active_tokens,
      context_warn: contextWarn(args, session),
      ram: ramSnap,
      canvas,
      canvas_lint: canvasMod.computeLint(canvas),
      swarm,
      tree: this.treeState(),
      messages: session.messages
        .map((message, index) => visibleMessage(message, index))
        .filter((message) => message.role !== "system"),
      sessions: listSessions(args.sessionsDir).map(sessionSummary),
      busy: this.busy,
      pending_confirm: this.hub.confirmId,
      delegates: sessionDelegates(args, session),
    };
  }

  /** The conversation tree for the canvas: every turn with its messages (display fields only, never sent to the model). */
  treeState(): treeMod.TreeView {
    const tree = treeMod.view(sessionTree(this.session), this.session.messages, true);
    for (const node of tree.nodes) {
      const start = node.index;
      node.body = (node.body ?? []).map((message, i) => visibleMessage(message, start === null ? undefined : start + i) as Message);
    }
    return tree;
  }

  /** Models and efforts the account offers (OAuth only; may need the network). */
  async options(): Promise<Record<string, unknown>> {
    const result: Record<string, unknown> = { models: [], efforts: [...EFFORT_LEVELS] };
    if (!this.credentials) return result;
    try {
      const catalog = await oauth.fetchModelCatalog(this.credentials);
      const parseEfforts = (item: oauth.CatalogModel): string[] =>
        (item.supported_reasoning_levels ?? [])
          .filter((entry): entry is Record<string, unknown> => isRecord(entry) && typeof entry.effort === "string")
          .map((entry) => entry.effort as string)
          .filter((level) => (EFFORT_LEVELS as readonly string[]).includes(level));
      result.models = catalog
        .filter((item) => item.visibility === "list")
        .map((item) => {
          const efforts = parseEfforts(item);
          return { slug: item.slug, name: item.display_name || item.slug, ...(efforts.length ? { efforts } : {}) };
        });
      const model = sessionModel(this.args, this.authMode, this.session);
      const active = catalog.find((item) => item.slug === model);
      const supported = active ? parseEfforts(active) : [];
      if (supported.length) result.efforts = supported;
    } catch (error) {
      result.error = errorText(error);
    }
    return result;
  }

  /** The folder pages are served from: the profile's ui/ if it has an index.html, else the built-in page. */
  uiRoot(): string {
    try {
      return profileUiDir(profileDir(this.args, this.session)) ?? WEB_DIR;
    } catch {
      return WEB_DIR;
    }
  }

  /** Optional ui/custom.css and/or ui/custom.js layered onto the built-in page. */
  uiLayer(): ProfileUiLayer | null {
    try {
      return profileUiLayer(profileDir(this.args, this.session));
    } catch {
      return null;
    }
  }

  uiMode(): "builtin" | "layered" | "profile" {
    if (this.uiRoot() !== WEB_DIR) return "profile";
    return this.uiLayer() ? "layered" : "builtin";
  }

  private currentUiSignature(): string {
    const root = this.uiRoot();
    if (root !== WEB_DIR) return `profile:${folderSignature(root)}`;
    const layer = this.uiLayer();
    if (layer) return `layered:${folderSignature(layer.dir)}`;
    return "builtin";
  }

  /** Tell open pages to reload if the UI changed; defer reloads while a turn is running. */
  checkUi(): void {
    const signature = this.currentUiSignature();
    if (!this.uiSignature) {
      this.uiSignature = signature;
      return;
    }
    if (signature === this.uiSignature) {
      this.uiPending = false;
      return;
    }
    if (this.busy) {
      if (!this.uiPending) {
        this.uiPending = true;
        this.hub.broadcast("ui_pending");
      }
      return;
    }
    this.uiSignature = signature;
    this.uiPending = false;
    this.hub.broadcast("ui_changed");
  }

  // ---- turns ------------------------------------------------------------------------------------

  /** Start a turn. With from, the user message at that index is replaced: it and everything after are dropped. */
  send(text: string, from: number | null = null): void {
    text = text.trim();
    if (!text) throw new Error("Empty message.");
    if (this.busy) throw new Busy();
    if (from !== null && (!Number.isInteger(from) || !isEditable(this.session.messages[from]))) {
      throw new Error(`Message ${from} is not a message you wrote.`);
    }
    this.busy = true;
    this.controller = new AbortController();
    this.running = this.turn(text, this.controller.signal, from);
  }

  private async turn(text: string, signal: AbortSignal, from: number | null): Promise<void> {
    this.hub.startTurn(text, from);
    try {
      await ui.use(new WebFrontend(this.hub), () =>
        runSessionTurn(this.args, this.session, this.credentials, text, signal, {
          from: from ?? undefined,
          onProfileChange: (files) => this.hub.emit("profile_changed", { files }),
          onRamChange: (snapshot) => this.hub.broadcast("ram_state", { ram: snapshot }),
          onCanvasChange: (canvas, event) =>
            this.hub.broadcast("canvas_op", {
              rev: event.rev,
              author: event.author,
              channel: event.channel,
              touched: event.touched,
              summary: event.summary,
              canvas,
              lint: canvasMod.computeLint(canvas),
            }),
          onSwarmChange: (swarm) => this.hub.broadcast("swarm_state", { swarm }),
          onSwarmRuntime: (runtime) => {
            this.activeSwarm = runtime;
          },
          canvasBridge: (worker) => this.issueWorkerBridge(worker),
        }),
      );
    } catch (error) {
      if (error instanceof MaxStepsReached) {
        this.hub.emit("incomplete", { reason: "max_steps", max_steps: error.maxSteps, summary: error.summary });
      } else if (!isInterrupt(error)) {
        this.hub.emit("error", { text: errorText(error) });
      }
    } finally {
      this.busy = false;
      this.controller = null;
      this.hub.endTurn();
      this.checkUi();
    }
  }

  stop(): boolean {
    if (!this.controller || this.controller.signal.aborted) return false;
    interrupt(this.controller);
    return true;
  }

  // ---- commands ---------------------------------------------------------------------------------

  /** Run a command; some return a line for the page to show. */
  async command(action: string, value: string): Promise<string | void> {
    const handlers: Record<string, (value: string) => Promise<string | void> | void> = {
      model: (v) => void (this.args.model = v || null),
      effort: (v) => void (this.args.effort = normalizeEffort(v) ?? "default"),
      profile: (v) => this.setProfile(v),
      new_profile: (v) => this.newProfile(v),
      confirm: (v) => void (this.args.confirm = ["1", "true", "on"].includes(v)),
      new_session: () => this.switchSession(null),
      resume: (v) => this.switchSession(v || ""),
      clear: () => this.clear(),
      undo: () => undoProfile(this.args, this.session),
      feedback: async () => feedback.describeSession(this.session),
    };
    const handler = Object.hasOwn(handlers, action) ? handlers[action] : null;
    if (!handler) throw new Error(`Unknown command '${action}'.`);
    if (this.busy) throw new Busy();
    this.busy = true;
    let message: string | void;
    try {
      message = await handler(value.trim());
    } finally {
      this.busy = false;
    }
    this.checkUi(); // a profile switch (or an undo of ui/) may change the page
    return message;
  }

  /** What /undo would revert in the active profile, as unified diffs. */
  profileDiff(): Record<string, unknown> {
    const result = checkpoints.profileDiff(this.args.profilesDir, profileName(this.args, this.session), profileDir(this.args, this.session));
    return { since: result.snapshot && { created: result.snapshot.created, label: result.snapshot.label }, files: result.files };
  }

  private async setProfile(name: string): Promise<void> {
    const previous = this.args.profile;
    this.args.profile = name;
    try {
      await applySystemPrompt(this.args, this.session);
    } catch (error) {
      this.args.profile = previous;
      throw error;
    }
  }

  private async newProfile(name: string): Promise<void> {
    createProfile(this.args.profilesDir, name, profileDir(this.args, this.session));
    await this.setProfile(name);
  }

  private async switchSession(resume: string | null): Promise<void> {
    this.session = await activateSession(this.args, this.authMode, resume);
  }

  private issueWorkerBridge(worker: swarmMod.SwarmWorker): { url: string; token: string; revoke: () => void } | null {
    if (!this.port) return null;
    const token = crypto.randomBytes(18).toString("base64url");
    this.workerTokens.set(token, {
      author: swarmMod.workerAuthor(worker),
      focus: worker.focus,
      seenBatches: new Set(),
    });
    return {
      url: `http://127.0.0.1:${this.port}/api/canvas/ops`,
      token,
      revoke: () => {
        this.workerTokens.delete(token);
      },
    };
  }

  private async clear(): Promise<void> {
    const initial = buildInitialMessages(await loadSystemPrompt(this.args, this.session));
    this.session.slots = [];
    delete this.session.cache_state;
    delete this.session.canvas;
    delete this.session.swarm;
    delete this.session.tree;
    await replaceMessages(this.args, this.session, this.authMode, initial);
  }

  /** Direct WYSIWYG Working Memory (RAM) mutations from the browser workbench. */
  async mutateRam(data: Record<string, unknown>): Promise<string | void> {
    if (this.busy) throw new Busy();
    const action = String(data.action ?? "");
    const cwd = process.cwd();
    const slots = ram.ensureSlots(this.session);
    const messages = this.session.messages;
    let feedback: string | undefined;

    this.busy = true;
    try {
      switch (action) {
        case "mount_file": {
          const filePath = String(data.path ?? "").trim();
          const startLine = typeof data.start_line === "number" && Number.isInteger(data.start_line) ? data.start_line : undefined;
          const endLine = typeof data.end_line === "number" && Number.isInteger(data.end_line) ? data.end_line : undefined;
          const pinned = Boolean(data.pinned);
          const slot = ram.mountFileSlot(slots, filePath, cwd, { startLine, endLine, pinned });
          const deduped = ram.dedupeStaleReads(messages, slots, cwd);
          feedback = deduped.mutedCount
            ? `Mounted ${slot.path} · muted ${deduped.mutedCount} stale read(s) (-${deduped.savedTokens.toLocaleString("en-US")} tok)`
            : `Mounted live file ${slot.path}`;
          break;
        }
        case "unmount": {
          const removed = ram.unmountSlot(slots, String(data.id ?? data.path ?? ""));
          if (!removed) throw new Error("Slot not found.");
          feedback = `Removed ${removed.path ?? removed.title} from RAM`;
          break;
        }
        case "toggle_slot_mute": {
          const slot = slots.find((s) => s.id === String(data.id ?? ""));
          if (!slot) throw new Error("Slot not found.");
          slot.muted = data.muted === undefined ? !slot.muted : Boolean(data.muted);
          feedback = `${slot.muted ? "Muted" : "Active"}: ${slot.path ?? slot.title}`;
          break;
        }
        case "toggle_slot_pin": {
          const slot = slots.find((s) => s.id === String(data.id ?? ""));
          if (!slot) throw new Error("Slot not found.");
          slot.pinned = data.pinned === undefined ? !slot.pinned : Boolean(data.pinned);
          feedback = `${slot.path ?? slot.title} → ${slot.pinned ? "pinned prefix" : "live frontier"}`;
          break;
        }
        case "upsert_note": {
          const slot = ram.upsertNoteSlot(slots, {
            id: typeof data.id === "string" && data.id ? data.id : undefined,
            title: String(data.title ?? "Note"),
            content: String(data.content ?? ""),
            pinned: data.pinned === undefined ? true : Boolean(data.pinned),
          });
          feedback = `Saved note "${slot.title}"`;
          break;
        }
        case "mute_message": {
          const index = Number(data.index);
          const muted = Boolean(data.muted);
          ram.setMessageMuted(messages, index, muted, typeof data.reason === "string" ? data.reason : undefined);
          feedback = `${muted ? "Muted" : "Restored"} block #${index}`;
          break;
        }
        case "mute_range": {
          const start = Number(data.start);
          const end = Number(data.end);
          const muted = Boolean(data.muted);
          const count = ram.setRangeMuted(messages, start, end, muted);
          feedback = `${muted ? "Muted" : "Restored"} ${count} block(s)`;
          break;
        }
        case "edit_message": {
          const index = Number(data.index);
          if (typeof data.content !== "string") throw new Error("'content' must be a string.");
          ram.editMessageInPlace(messages, index, data.content);
          feedback = `Updated block #${index} in RAM`;
          break;
        }
        case "delete_message": {
          const index = Number(data.index);
          const removed = ram.deleteMessageSafe(messages, index);
          feedback = `Removed ${removed} block(s) from RAM`;
          break;
        }
        case "promote_read": {
          const index = Number(data.index);
          const res = ram.promoteReadToSlot(messages, slots, index, cwd);
          feedback = `Mounted ${res.slot.path} live · muted ${res.mutedReads} static read(s) (-${res.savedTokens.toLocaleString("en-US")} tok)`;
          break;
        }
        case "dedupe_reads": {
          const res = ram.dedupeStaleReads(messages, slots, cwd);
          feedback = res.mutedCount
            ? `Deduped ${res.mutedCount} stale read(s) (-${res.savedTokens.toLocaleString("en-US")} tok)`
            : "No stale duplicate reads";
          break;
        }
        case "mute_bulky": {
          const minTokens = typeof data.min_tokens === "number" && data.min_tokens > 0 ? data.min_tokens : 1500;
          const res = ram.muteBulkyTools(messages, minTokens);
          feedback = res.mutedCount
            ? `Muted ${res.mutedCount} bulky tool output(s) (-${res.savedTokens.toLocaleString("en-US")} tok)`
            : "No bulky tool outputs to mute";
          break;
        }
        case "keep_code_drop_detour": {
          const start = Number(data.start);
          const end = Number(data.end);
          const res = ram.keepCodeDropDetour(messages, slots, start, end, cwd, typeof data.title === "string" ? data.title : undefined);
          feedback = `Kept workspace code · muted ${res.mutedCount} detour block(s) (-${res.savedTokens.toLocaleString("en-US")} tok)`;
          break;
        }
        case "unmute_all": {
          const count = ram.unmuteAll(messages);
          feedback = count ? `Restored ${count} muted block(s)` : "Nothing muted";
          break;
        }
        case "mount_canvas": {
          const ids = Array.isArray(data.ids) ? data.ids.map(String).filter(Boolean) : [];
          const depth = typeof data.depth === "number" && Number.isInteger(data.depth) ? data.depth : 1;
          const pinned = Boolean(data.pinned);
          const title = typeof data.title === "string" ? data.title : undefined;
          const slot = ram.mountCanvasSlot(slots, ids, canvasMod.ensureCanvas(this.session), { depth, title, pinned });
          feedback = `Mounted canvas [${ids.join(",")}] → ${slot.pinned ? "pinned snapshot" : "live frontier"}`;
          break;
        }
        case "refresh_canvas": {
          const id = String(data.id ?? "");
          const slot = ram.refreshCanvasSlot(slots, id, canvasMod.ensureCanvas(this.session));
          feedback = `Refreshed frozen canvas snapshot "${slot.title}"`;
          break;
        }
        default:
          throw new Error(`Unknown RAM action '${action}'.`);
      }
      await replaceMessages(this.args, this.session, this.authMode, messages);
    } finally {
      this.busy = false;
    }
    this.hub.broadcast("ram_state", { ram: ram.inspectRam(this.session, cwd, false) });
    return feedback;
  }

  // ---- server -----------------------------------------------------------------------------------

  async serve(port: number): Promise<http.Server> {
    const server = http.createServer((request, response) => {
      this.handle(request, response).catch((error) => {
        if (!response.headersSent) json(response, 500, { error: errorText(error) });
        else response.destroy();
      });
    });
    const listen = (at: number) =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(at, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
    try {
      await listen(port);
    } catch (error) {
      if (port === 0) throw error;
      await listen(0);
    }
    const address = server.address();
    this.port = address && typeof address === "object" ? address.port : port;
    this.server = server;
    this.checkUi();
    this.poller = setInterval(() => this.checkUi(), UI_POLL_MS);
    this.poller.unref();
    return server;
  }

  async close(): Promise<void> {
    clearInterval(this.poller);
    if (this.evolveController) {
      interrupt(this.evolveController);
      this.evolveController = null;
      this.activeEvolveId = null;
    }
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async run(): Promise<void> {
    const port = this.args.port ?? DEFAULT_PORT;
    await this.serve(port);
    const base = `http://127.0.0.1:${this.port}`;
    const url = `${base}/#token=${this.token}`;
    ui.eprint(`hollow web UI: ${url}  (Ctrl+C to quit)`);
    ui.eprint(`built-in page, whatever the profile's ui/ holds: ${base}/_safe/#token=${this.token}`);
    if (!this.args.noBrowser) ui.browser.open(url);
    await new Promise<void>((resolve) => process.once("SIGINT", () => resolve()));
    ui.eprint();
    this.stop();
    await this.running; // the stopped turn saves its progress
    await this.close();
  }

  // ---- HTTP -------------------------------------------------------------------------------------

  private hostOk(request: http.IncomingMessage): boolean {
    // Refuse other host names, so a DNS-rebinding page cannot pose as this origin.
    const host = request.headers.host ?? "";
    return host === `127.0.0.1:${this.port}` || host === `localhost:${this.port}`;
  }

  private tokenOk(request: http.IncomingMessage): boolean {
    const given = Buffer.from(String(request.headers["x-hollow-token"] ?? ""));
    const expected = Buffer.from(this.token);
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  }

  private workerGrant(request: http.IncomingMessage) {
    const raw = String(request.headers["x-hollow-canvas-token"] ?? "");
    if (!raw) return null;
    for (const [tok, grant] of this.workerTokens) {
      const a = Buffer.from(raw);
      const b = Buffer.from(tok);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return grant;
    }
    return null;
  }

  async applyCanvasOps(
    ops: canvasMod.CanvasOp[],
    author: canvasMod.Author,
    channel: canvasMod.ApplyChannel,
    defaultParent?: string,
    seenBatches?: Set<string>,
  ): Promise<canvasMod.ApplyBatchResult> {
    const canvas = canvasMod.ensureCanvas(this.session);
    const jFile = canvasMod.journalPath(this.args.sessionsDir, this.session.id);
    const res = canvasMod.applyBatch(canvas, ops, {
      author,
      channel,
      defaultParent,
      journalFile: jFile,
      seenBatches,
      onApplied: (event) => {
        this.hub.broadcast("canvas_op", {
          rev: event.rev,
          author: event.author,
          channel: event.channel,
          touched: event.touched,
          summary: event.summary,
          canvas,
          lint: canvasMod.computeLint(canvas),
        });
        this.hub.broadcast("ram_state", { ram: ram.inspectRam(this.session, process.cwd(), false) });
      },
    });
    if (!this.busy && res.results.some((r) => r.ok)) {
      await replaceMessages(this.args, this.session, this.authMode, this.session.messages);
    }
    return res;
  }

  async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (!this.hostOk(request)) return json(response, 403, { error: "Unexpected Host header." });
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const method = request.method ?? "GET";

    if (!pathname.startsWith("/api/")) {
      if (method !== "GET" && method !== "HEAD") return json(response, 405, { error: "Method not allowed." });
      return this.page(pathname, response);
    }
    // Scoped worker bridge token is allowed ONLY on POST /api/canvas/ops
    const workerGrant = pathname === "/api/canvas/ops" && method === "POST" ? this.workerGrant(request) : null;
    if (!workerGrant && !this.tokenOk(request)) {
      return json(response, 401, { error: "Missing or wrong token. Open the URL printed in the terminal." });
    }
    try {
      if (method === "GET") {
        if (pathname === "/api/state") return json(response, 200, this.state());
        if (pathname === "/api/options") return json(response, 200, await this.options());
        if (pathname === "/api/events") return this.events(request, response);
        if (pathname === "/api/profile_diff") return json(response, 200, this.profileDiff());
        if (pathname === "/api/ram/payload") return json(response, 200, ram.inspectRam(this.session, process.cwd(), true));
        if (pathname === "/api/ram/files") {
          const q = new URL(request.url ?? "/", "http://localhost").searchParams.get("q") ?? "";
          return json(response, 200, { files: ram.listWorkspaceFiles(process.cwd(), q) });
        }
        if (pathname === "/api/canvas") {
          const canvas = canvasMod.ensureCanvas(this.session);
          return json(response, 200, { canvas, lint: canvasMod.computeLint(canvas) });
        }
        if (pathname === "/api/swarm") {
          return json(response, 200, { swarm: swarmMod.ensureSwarm(this.session) });
        }
        if (pathname === "/api/evolve/runs") {
          return json(response, 200, {
            runs: evolveMod.listEvolutionRuns(this.evolveRoot),
            activeId: this.activeEvolveId,
            running: this.evolveController !== null,
            suites: evolveMod.listEvalSuites(process.cwd()),
            profiles: listProfiles(this.args.profilesDir),
            activeProfile: profileName(this.args, this.session),
            modes: [...evolveMod.EVOLVE_MODES],
            critics: [...evolveMod.CRITIC_KINDS],
          });
        }
        if (pathname === "/api/evolve/run") {
          const id = new URL(request.url ?? "/", "http://localhost").searchParams.get("id") ?? "";
          if (!id) return json(response, 400, { error: "Missing ?id= parameter." });
          const archive = evolveMod.loadEvolutionRun(this.evolveRoot, id);
          return json(response, 200, { archive, active: this.activeEvolveId === id });
        }
      } else if (method === "POST") {
        const data = await readBody(request);
        if (pathname === "/api/canvas/ops") {
          const ops = Array.isArray(data.ops) ? (data.ops as canvasMod.CanvasOp[]) : [];
          const author: canvasMod.Author = workerGrant ? workerGrant.author : { id: "human", kind: "human" };
          const channel: canvasMod.ApplyChannel = workerGrant ? "http" : "ui";
          const res = await this.applyCanvasOps(ops, author, channel, workerGrant?.focus, workerGrant?.seenBatches);
          const canvas = canvasMod.ensureCanvas(this.session);
          return json(response, 200, { ...res, canvas, lint: canvasMod.computeLint(canvas) });
        }
        if (pathname === "/api/canvas/pos") {
          const positions = isRecord(data.positions) ? (data.positions as Record<string, { x: number; y: number } | null>) : {};
          const updated = canvasMod.setNodePositions(canvasMod.ensureCanvas(this.session), positions);
          if (!this.busy && updated) {
            await replaceMessages(this.args, this.session, this.authMode, this.session.messages);
          }
          return json(response, 200, { updated });
        }
        if (pathname === "/api/tree/checkout") {
          if (this.busy) throw new Busy();
          await checkoutTurn(this.args, this.session, this.authMode, typeof data.id === "string" && data.id ? data.id : null);
          return json(response, 200, this.state());
        }
        if (pathname === "/api/tree/pos") {
          const tree = sessionTree(this.session);
          treeMod.setPositions(tree, isRecord(data.positions) ? data.positions : {});
          if (!this.busy && this.session.updated_at !== null) {
            await replaceMessages(this.args, this.session, this.authMode, this.session.messages);
          }
          return json(response, 200, { ok: true });
        }
        if (pathname === "/api/canvas/export") {
          const slug = typeof data.slug === "string" ? data.slug : undefined;
          const out = canvasMod.exportCanvas(canvasMod.ensureCanvas(this.session), process.cwd(), slug);
          return json(response, 200, out);
        }
        if (pathname === "/api/swarm/steer") {
          const id = String(data.id ?? "").trim();
          const text = String(data.text ?? "").trim();
          if (!this.activeSwarm) return json(response, 409, { error: "No active swarm is running." });
          const item = this.activeSwarm.steer(id, "human", text);
          return json(response, 200, { ok: true, item, swarm: this.activeSwarm.state });
        }
        if (pathname === "/api/swarm/kill") {
          const id = String(data.id ?? "").trim();
          if (!this.activeSwarm) return json(response, 409, { error: "No active swarm is running." });
          const ok = this.activeSwarm.kill(id);
          return json(response, ok ? 200 : 404, { ok, swarm: this.activeSwarm.state });
        }
        if (pathname === "/api/swarm/post") {
          const text = String(data.text ?? "").trim();
          const to = typeof data.to === "string" ? data.to : undefined;
          const refs = Array.isArray(data.refs) ? data.refs.map(String) : undefined;
          if (this.activeSwarm) {
            const msg = this.activeSwarm.postBoard("human", text, to, refs);
            return json(response, 200, { ok: true, msg, swarm: this.activeSwarm.state });
          }
          const swarm = swarmMod.ensureSwarm(this.session);
          if (!text) throw new Error("board message text must not be empty");
          swarm.seq.board += 1;
          const msg: swarmMod.SwarmBoardMessage = {
            id: `B${swarm.seq.board}`,
            from: "human",
            ...(to?.trim() ? { to: to.trim().replace(/^@/, "") } : {}),
            text: text.slice(0, 1200),
            ...(refs?.length ? { refs } : {}),
            at: new Date().toISOString(),
          };
          swarm.board.push(msg);
          if (!this.busy) await replaceMessages(this.args, this.session, this.authMode, this.session.messages);
          this.hub.broadcast("swarm_state", { swarm });
          return json(response, 200, { ok: true, msg, swarm });
        }
        if (pathname === "/api/swarm/clear") {
          if (this.busy) throw new Busy();
          this.session.swarm = swarmMod.emptySwarm();
          await replaceMessages(this.args, this.session, this.authMode, this.session.messages);
          this.hub.broadcast("swarm_state", { swarm: this.session.swarm });
          return json(response, 200, { ok: true, swarm: this.session.swarm });
        }
        if (pathname === "/api/send") {
          this.send(String(data.text ?? ""));
          return json(response, 202, { ok: true });
        }
        if (pathname === "/api/edit") {
          this.send(String(data.text ?? ""), typeof data.index === "number" ? data.index : NaN);
          return json(response, 202, { ok: true });
        }
        if (pathname === "/api/stop") return json(response, 200, { stopping: this.stop() });
        if (pathname === "/api/confirm") {
          const answered = this.hub.answerConfirm(String(data.id ?? ""), Boolean(data.allow));
          return json(response, answered ? 200 : 409, { ok: answered });
        }
        if (pathname === "/api/command") {
          const message = await this.command(String(data.action ?? ""), String(data.value ?? ""));
          return json(response, 200, message ? { ...this.state(), message } : this.state());
        }
        if (pathname === "/api/ram") {
          const message = await this.mutateRam(data);
          return json(response, 200, message ? { ...this.state(), message } : this.state());
        }
        if (pathname === "/api/evolve/start") {
          if (this.evolveController) return json(response, 409, { error: "An evolution run is already active. Stop it first." });
          const evalDir = String(data.evalDir ?? "evals").trim();
          const holdoutDir = typeof data.holdoutDir === "string" && data.holdoutDir.trim() ? data.holdoutDir.trim() : null;
          const baseProfile = typeof data.baseProfile === "string" && data.baseProfile.trim()
            ? data.baseProfile.trim()
            : profileName(this.args, this.session);
          const generations = Number.isInteger(data.generations) ? Number(data.generations) : 3;
          const branches = Number.isInteger(data.branches) ? Number(data.branches) : 2;
          const repeat = Number.isInteger(data.repeat) ? Number(data.repeat) : 1;
          const concurrency = Number.isInteger(data.concurrency) ? Number(data.concurrency) : 2;
          const modeRaw = String(data.mode ?? "full");
          const mode = (evolveMod.EVOLVE_MODES as readonly string[]).includes(modeRaw)
            ? (modeRaw as evolveMod.EvolveMode)
            : "full";
          const criticRaw = String(data.critic ?? "hollow");
          const critic = (evolveMod.CRITIC_KINDS as readonly string[]).includes(criticRaw)
            ? (criticRaw as evolveMod.CriticKind)
            : "hollow";

          // Validate evalDir synchronously so immediate 400 errors surface cleanly
          if (!fs.existsSync(path.resolve(evalDir))) {
            return json(response, 400, { error: `Eval folder not found: ${evalDir}` });
          }

          const controller = new AbortController();
          this.evolveController = controller;
          void evolveMod
            .runEvolution(this.args, this.credentials, {
              evalDir,
              holdoutDir,
              baseProfile,
              generations,
              branches,
              mode,
              critic,
              repeat,
              concurrency,
              evolveRoot: this.evolveRoot,
              signal: controller.signal,
              onEvent: (ev) => {
                if (ev.kind === "start") this.activeEvolveId = ev.archive.id;
                this.hub.broadcast("evolve_event", ev as unknown as Record<string, unknown>);
              },
            })
            .catch((error) => {
              if (!isInterrupt(error)) {
                this.hub.broadcast("evolve_event", {
                  kind: "error",
                  runId: this.activeEvolveId,
                  error: errorText(error),
                });
              }
            })
            .finally(() => {
              this.evolveController = null;
              this.activeEvolveId = null;
            });
          return json(response, 202, { ok: true, status: "starting" });
        }
        if (pathname === "/api/evolve/stop") {
          const stopping = this.evolveController !== null;
          if (this.evolveController) interrupt(this.evolveController);
          return json(response, 200, { stopping });
        }
        if (pathname === "/api/evolve/promote") {
          const runId = String(data.runId ?? "").trim();
          const nodeId = String(data.nodeId ?? "").trim();
          const targetProfile = String(data.profile ?? "").trim();
          if (!runId || !nodeId || !targetProfile) {
            return json(response, 400, { error: "runId, nodeId, and profile are required." });
          }
          const result = evolveMod.promoteGenome(this.evolveRoot, runId, nodeId, this.args.profilesDir, targetProfile);
          if (data.activate) {
            if (!this.busy) {
              this.args.profile = targetProfile;
              this.session.profile = targetProfile;
              await applySystemPrompt(this.args, this.session);
              this.hub.broadcast("state", this.state());
            }
          }
          return json(response, 200, { ok: true, profile: result.profile, archive: result.archive, state: this.state() });
        }
        if (pathname === "/api/distill") {
          const note = typeof data.note === "string" ? data.note : "";
          const split = data.split === "holdout" ? "holdout" : "train";
          const verifyBaseline = Boolean(data.verifyBaseline);
          const outputDir = typeof data.outputDir === "string" && data.outputDir.trim()
            ? data.outputDir.trim()
            : distillMod.DEFAULT_DISTILLED_DIR;
          const res = await distillMod.distillSessionToEval(this.args, this.credentials, this.session, {
            note,
            split,
            verifyBaseline,
            outputDir,
          });
          return json(response, 200, { ...res, suites: evolveMod.listEvalSuites(process.cwd()) });
        }
      }
    } catch (error) {
      if (error instanceof Busy) return json(response, 409, { error: error.message });
      return json(response, 400, { error: errorText(error) });
    }
    json(response, 404, { error: "Not found." });
  }

  /** Static files: the active UI at /, layered custom assets at /_custom/, built-in at /_safe/, and live.js. */
  private page(pathname: string, response: http.ServerResponse): void {
    if (pathname === "/_hollow/live.js") {
      return send(response, 200, LIVE_SCRIPT, TYPES[".js"]);
    }
    if (pathname.startsWith("/_custom/")) {
      const layer = this.uiLayer();
      if (!layer) return json(response, 404, { error: "Not found." });
      const file = resolveStatic(layer.dir, pathname.slice("/_custom".length));
      if (file === null) return json(response, 404, { error: "Not found." });
      const type = TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
      return send(response, 200, fs.readFileSync(file), type);
    }
    if (pathname === "/_safe") {
      response.writeHead(308, { Location: "/_safe/" });
      return void response.end();
    }
    const safe = pathname.startsWith("/_safe/");
    const root = safe ? WEB_DIR : this.uiRoot();
    const file = resolveStatic(root, safe ? pathname.slice("/_safe".length) : pathname);
    if (file === null) return json(response, 404, { error: "Not found." });
    const type = TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
    let body: Buffer | string = fs.readFileSync(file);
    if (!safe && type.startsWith("text/html")) {
      let html = body.toString("utf8");
      const layer = root === WEB_DIR ? this.uiLayer() : null;
      if (layer) html = injectUiLayer(html, layer);
      body = injectLiveReload(html);
    }
    send(response, 200, body, type);
  }

  private events(request: http.IncomingMessage, response: http.ServerResponse): void {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "close",
      "X-Accel-Buffering": "no",
    });
    response.write(": hello\n\n");
    const unsubscribe = this.hub.subscribe((line) => response.write(`data: ${line}\n\n`));
    const keepalive = setInterval(() => response.write(": keepalive\n\n"), KEEPALIVE_MS);
    const stop = () => {
      clearInterval(keepalive);
      unsubscribe();
    };
    request.once("close", stop);
    response.once("error", stop);
  }
}

class BadRequest extends Error {}

function headers(type: string, length: number): http.OutgoingHttpHeaders {
  const result: http.OutgoingHttpHeaders = {
    "Content-Type": type,
    "Content-Length": length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  };
  if (type.startsWith("text/html")) result["Content-Security-Policy"] = CSP;
  return result;
}

function send(response: http.ServerResponse, status: number, body: string | Buffer, type: string): void {
  const data = typeof body === "string" ? Buffer.from(body) : body;
  response.writeHead(status, headers(type, data.length));
  response.end(data);
}

function json(response: http.ServerResponse, status: number, data: unknown): void {
  send(response, status, JSON.stringify(data), "application/json; charset=utf-8");
}

async function readBody(request: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new BadRequest("Request too large.");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new BadRequest("Invalid JSON.");
  }
  if (!isRecord(data)) throw new BadRequest("Expected a JSON object.");
  return data;
}
