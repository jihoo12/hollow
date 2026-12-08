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
import * as context from "./context.ts";
import * as graph from "./graph.ts";
import * as mission from "./mission.ts";
import * as oauth from "./oauth.ts";
import {
  applySystemPrompt, createProfile, listProfiles, loadSystemPrompt, profileDir, profileName, profileUiDir,
  profileUiLayer, type ProfileUiLayer, WEB_DIR,
} from "./profiles.ts";
import {
  activateSession, authModeOf, contextWarn, EFFORT_LEVELS, firstUserText, normalizeEffort, replaceMessages,
  runSessionGraphBuild, runSessionMission, runSessionTurn, sessionDelegates, sessionEffort, sessionModel, undoProfile,
} from "./sessions.ts";
import * as checkpoints from "./checkpoints.ts";
import { listSessions } from "./storage.ts";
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
  private confirmQueue: (() => void)[] = [];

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

  /** Wait until a page answers (or the turn is stopped). Emits synchronously when idle, queues concurrent callers FIFO. */
  askConfirm(signal?: AbortSignal, task: string | null = null): Promise<boolean> {
    const startNow = (): Promise<boolean> => {
      if (signal?.aborted) return Promise.reject(signal.reason);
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
        const next = this.confirmQueue.shift();
        next?.();
      });
    };
    if (this.confirmId === null) return startNow();
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.confirmQueue.indexOf(wake);
        if (idx >= 0) this.confirmQueue.splice(idx, 1);
        reject(signal?.reason);
      };
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      if (signal?.aborted) return reject(signal.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.confirmQueue.push(wake);
    }).then(() => startNow());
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
  for (const key of ["role", "content", "tool_calls", "tool_call_id", "speaker", "activity", "subagent"]) {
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
  private uiSignature = "";
  private uiPending = false;
  private poller: NodeJS.Timeout | undefined;
  activeMission: mission.MissionState | null = null;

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
      context_tokens: context.estimateTokens(session.messages),
      context_warn: contextWarn(args, session),
      messages: session.messages
        .map((message, index) => visibleMessage(message, index))
        .filter((message) => message.role !== "system"),
      sessions: listSessions(args.sessionsDir).map(sessionSummary),
      busy: this.busy,
      pending_confirm: this.hub.confirmId,
      delegates: sessionDelegates(args, session),
      graph: this.currentGraph(),
      mission: this.activeMission,
    };
  }

  /** Load and refresh the workspace Architecture DAG, or null if none exists. */
  currentGraph(): graph.Graph | null {
    try {
      const g = graph.loadGraph(process.cwd());
      if (g) graph.refreshGraphState(g, process.cwd());
      return g;
    } catch {
      return null;
    }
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
          onGraphChange: (g, event) => this.hub.broadcast("graph_state", { graph: g, event }),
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

  /** Start an autonomous Autopilot mission (Plan -> Execute -> Verify -> Review -> Auto-Repair). */
  startMission(goal: string, options: { reviewer?: "auto" | "hollow" | "claude" | "agy"; maxRounds?: number } = {}): void {
    const clean = goal.trim();
    if (!clean) throw new Error("Empty mission goal.");
    if (this.busy) throw new Busy();
    this.busy = true;
    this.controller = new AbortController();
    this.running = this.runMissionTask(clean, this.controller.signal, options);
  }

  private async runMissionTask(
    goal: string,
    signal: AbortSignal,
    options: { reviewer?: "auto" | "hollow" | "claude" | "agy"; maxRounds?: number },
  ): Promise<void> {
    this.hub.startTurn(`[autopilot] ${goal}`);
    try {
      const result = await ui.use(new WebFrontend(this.hub), () =>
        runSessionMission(this.args, this.session, this.credentials, goal, {
          reviewer: options.reviewer,
          maxRounds: options.maxRounds,
          signal,
          onUpdate: (m) => {
            this.activeMission = m;
            this.hub.emit("mission_state", { mission: m });
          },
          onGraphChange: (g, event) => this.hub.broadcast("graph_state", { graph: g, event }),
        }),
      );
      this.activeMission = result;
      this.hub.emit("message", { text: result.final_report });
    } catch (error) {
      if (!isInterrupt(error)) this.hub.emit("error", { text: errorText(error) });
    } finally {
      this.busy = false;
      this.controller = null;
      this.hub.endTurn();
      this.checkUi();
    }
  }

  /** Start an asynchronous incremental DAG build (cancellable via Stop). */
  startGraphBuild(options: { target?: string | null; instruction?: string; cascade?: boolean; force?: boolean } = {}): void {
    if (this.busy) throw new Busy();
    const g = graph.loadGraph(process.cwd());
    if (!g) throw new Error(`No architecture graph at ${graph.GRAPH_FILE}.`);
    if (options.target && !graph.nodeMap(g).has(options.target)) {
      throw new Error(`Unknown graph node '${options.target}'.`);
    }
    this.busy = true;
    this.controller = new AbortController();
    this.running = this.runGraphBuildTask(this.controller.signal, options);
  }

  private async runGraphBuildTask(
    signal: AbortSignal,
    options: { target?: string | null; instruction?: string; cascade?: boolean; force?: boolean },
  ): Promise<void> {
    const label = options.target
      ? `[graph build] ${options.target}${options.instruction ? `: ${options.instruction}` : ""}`
      : "[graph build] all stale nodes";
    this.hub.startTurn(label);
    try {
      const report = await ui.use(new WebFrontend(this.hub), () =>
        runSessionGraphBuild(this.args, this.session, this.credentials, {
          ...options,
          signal,
          onChange: (g, event) => {
            this.hub.broadcast("graph_state", { graph: g, event });
            if (event?.node && event.kind !== "state") {
              this.hub.emit("notice", { text: `graph[${event.node}]: ${event.detail ?? event.status ?? event.kind}` });
            }
          },
        }),
      );
      this.hub.emit("notice", { text: `graph build complete — ${report.summary}` });
      this.hub.broadcast("graph_state", { graph: this.currentGraph(), report });
    } catch (error) {
      if (!isInterrupt(error)) this.hub.emit("error", { text: errorText(error) });
      this.hub.broadcast("graph_state", { graph: this.currentGraph() });
    } finally {
      this.busy = false;
      this.controller = null;
      this.hub.endTurn();
      this.checkUi();
    }
  }

  /** Deterministically verify one or all DAG nodes (0 tokens). */
  async verifyGraphAction(target: string | null = null): Promise<Record<string, unknown>> {
    if (this.busy) throw new Busy();
    const g = graph.loadGraph(process.cwd());
    if (!g) throw new Error(`No architecture graph at ${graph.GRAPH_FILE}.`);
    this.busy = true;
    try {
      const results = await graph.verifyGraph(g, process.cwd(), {
        target,
        timeout: this.args.timeout,
        confirm: this.args.confirm,
        onChange: (updated, event) => this.hub.broadcast("graph_state", { graph: updated, event }),
      });
      this.hub.broadcast("graph_state", { graph: g });
      return { graph: g, results };
    } finally {
      this.busy = false;
    }
  }

  /** Update or add a single node in .hollow/graph.json directly from the Board UI. */
  async upsertGraphNode(input: graph.NodeInput): Promise<Record<string, unknown>> {
    if (this.busy) throw new Busy();
    const g = graph.loadGraph(process.cwd());
    if (!g) throw new Error(`No architecture graph at ${graph.GRAPH_FILE}.`);
    this.busy = true;
    try {
      const id = String(input.id ?? "").trim().toLowerCase();
      const idx = g.nodes.findIndex((n) => n.id === id);
      const updated = graph.normalizeNode(input, idx >= 0 ? g.nodes[idx] : undefined);
      const nextNodes = [...g.nodes];
      if (idx >= 0) nextNodes[idx] = updated;
      else nextNodes.push(updated);
      graph.validateGraph({ ...g, nodes: nextNodes });
      g.nodes = nextNodes;
      graph.refreshGraphState(g, process.cwd());
      await graph.saveGraph(g, process.cwd());
      this.hub.broadcast("graph_state", { graph: g });
      return { graph: g };
    } finally {
      this.busy = false;
    }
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

  private async clear(): Promise<void> {
    const initial = buildInitialMessages(await loadSystemPrompt(this.args, this.session));
    await replaceMessages(this.args, this.session, this.authMode, initial);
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

  async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (!this.hostOk(request)) return json(response, 403, { error: "Unexpected Host header." });
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const method = request.method ?? "GET";

    if (!pathname.startsWith("/api/")) {
      if (method !== "GET" && method !== "HEAD") return json(response, 405, { error: "Method not allowed." });
      return this.page(pathname, response);
    }
    if (!this.tokenOk(request)) {
      return json(response, 401, { error: "Missing or wrong token. Open the URL printed in the terminal." });
    }
    try {
      if (method === "GET") {
        if (pathname === "/api/state") return json(response, 200, this.state());
        if (pathname === "/api/options") return json(response, 200, await this.options());
        if (pathname === "/api/events") return this.events(request, response);
        if (pathname === "/api/profile_diff") return json(response, 200, this.profileDiff());
        if (pathname === "/api/graph") return json(response, 200, { graph: this.currentGraph() });
      } else if (method === "POST") {
        const data = await readBody(request);
        if (pathname === "/api/send") {
          this.send(String(data.text ?? ""));
          return json(response, 202, { ok: true });
        }
        if (pathname === "/api/mission") {
          const rev = data.reviewer === "hollow" || data.reviewer === "claude" || data.reviewer === "agy" ? data.reviewer : "auto";
          const maxRounds = typeof data.max_rounds === "number" && Number.isInteger(data.max_rounds) ? data.max_rounds : undefined;
          this.startMission(String(data.goal ?? data.text ?? ""), { reviewer: rev, maxRounds });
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
        if (pathname === "/api/graph/build") {
          this.startGraphBuild({
            target: typeof data.id === "string" && data.id.trim() ? data.id.trim().toLowerCase() : null,
            instruction: typeof data.instruction === "string" ? data.instruction : undefined,
            cascade: typeof data.cascade === "boolean" ? data.cascade : undefined,
            force: Boolean(data.force),
          });
          return json(response, 202, { ok: true });
        }
        if (pathname === "/api/graph/verify") {
          const target = typeof data.id === "string" && data.id.trim() ? data.id.trim().toLowerCase() : null;
          return json(response, 200, await this.verifyGraphAction(target));
        }
        if (pathname === "/api/graph/node") {
          if (!isRecord(data.node)) throw new BadRequest("Expected 'node' object.");
          return json(response, 200, await this.upsertGraphNode(data.node as unknown as graph.NodeInput));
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
