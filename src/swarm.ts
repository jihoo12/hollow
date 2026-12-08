/**
 * Research Swarm Engine: multi-agent parallel orchestration with shared Canvas,
 * coordination Message Board, heterogeneous delegates (hollow + claude + agy),
 * role-based compute routing, and live human-in-the-loop steering & kill controls.
 */

import crypto from "node:crypto";

import { Interrupted, isInterrupt } from "./abort.ts";
import * as canvasMod from "./canvas.ts";
import { isExternalAgent, runDelegateTask, type AgentConfig, type ExternalAgent } from "./delegates.ts";
import { utcNow } from "./storage.ts";
import type { Message, Session, ToolArgs, ToolSpec } from "./types.ts";
import { errorText, isRecord } from "./types.ts";
import * as ui from "./ui.ts";

export type SwarmRole = "scout" | "diver" | "skeptic" | "experimenter" | "synthesizer" | "custom";
export type SwarmWorkerStatus = "queued" | "running" | "done" | "error" | "killed";
export type SwarmAgentKind = "hollow" | "claude" | "agy";

export interface SwarmInboxMessage {
  id: string;
  from: string;
  text: string;
  at: string;
  delivered: boolean;
}

export interface SwarmWorkerStats {
  steps: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
}

export interface SwarmWorker {
  id: string;
  role: SwarmRole;
  color: string;
  agent: SwarmAgentKind;
  effort?: string;
  readonly: boolean;
  focus?: string;
  brief: string;
  status: SwarmWorkerStatus;
  started_at: string;
  finished_at?: string;
  last_activity: string;
  report?: string;
  error?: string;
  cards_touched: string[];
  stats: SwarmWorkerStats;
  inbox: SwarmInboxMessage[];
}

export interface SwarmBoardMessage {
  id: string;
  from: string;
  to?: string;
  text: string;
  refs?: string[];
  at: string;
}

export interface SwarmState {
  version: 1;
  goal: string;
  status: "idle" | "running" | "done" | "stopped";
  seq: { board: number; worker: number };
  workers: SwarmWorker[];
  board: SwarmBoardMessage[];
}

export interface WorkerLaunchSpec {
  id?: string;
  role?: SwarmRole;
  agent?: SwarmAgentKind;
  effort?: string;
  readonly?: boolean;
  focus?: string;
  brief: string;
}

const VALID_ROLES = new Set<SwarmRole>(["scout", "diver", "skeptic", "experimenter", "synthesizer", "custom"]);
const VALID_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);
const MAX_BOARD_MESSAGES = 120;
const MAX_WORKERS_PER_LAUNCH = 8;

const ROLE_COLORS: Record<SwarmRole, string> = {
  scout: "#0ea5e9",
  diver: "#6366f1",
  skeptic: "#ef4444",
  experimenter: "#10b981",
  synthesizer: "#f59e0b",
  custom: "#a855f7",
};

const ROLE_DEFAULT_EFFORT: Record<SwarmRole, string> = {
  scout: "low",
  diver: "high",
  skeptic: "high",
  experimenter: "medium",
  synthesizer: "high",
  custom: "medium",
};

const ROLE_GUIDANCE: Record<SwarmRole, string> = {
  scout:
    "Role: SCOUT. Cast a wide net quickly across sources/files. Add deduplicated `source` nodes and concrete `claim` nodes linked to your focus question, attach verbatim quotes as `evidence`, and post key leads on the swarm board.",
  diver:
    "Role: DEEP DIVER. Go deep on primary sources, math, mechanisms, and code. Verify exact numbers and edge cases, add high-precision `evidence` and evidence-backed `verdict`s on claims, and attach a D3/SVG `widget` when a chart clarifies quantitative findings.",
  skeptic:
    "Role: SKEPTIC (RED-TEAM). Actively try to falsify existing claims. Hunt for counterexamples, replication failures, hidden assumptions, missing baselines, and misquoted sources. Attach `stance: 'refutes'` evidence and issue `verdict: 'refuted'` when warranted (conflicting verdicts automatically mark claims contested).",
  experimenter:
    "Role: EXPERIMENTER. Don't just read — run real code, scripts, benchmarks, or simulations to test claims empirically. Record exact outputs and methodology as `evidence` on claims, and attach interactive D3/SVG charts when data helps.",
  synthesizer:
    "Role: SYNTHESIZER. Inspect the canvas outline and lint footer. Merge duplicate claims, identify research gaps, and write or update `section` entries in the Living Report citing `[C#]` and `[S#]`.",
  custom:
    "Role: RESEARCH WORKER. Investigate your assigned brief thoroughly, record structured findings directly onto the shared Canvas with evidence, and coordinate key handoffs via the swarm board.",
};

export function emptySwarm(): SwarmState {
  return {
    version: 1,
    goal: "",
    status: "idle",
    seq: { board: 0, worker: 0 },
    workers: [],
    board: [],
  };
}

export function isSwarmState(value: unknown): value is SwarmState {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.goal === "string" &&
    Array.isArray(value.workers) &&
    Array.isArray(value.board)
  );
}

export function ensureSwarm(session: Session): SwarmState {
  if (isSwarmState(session.swarm)) {
    const s = session.swarm;
    s.seq = {
      board: Number(s.seq?.board) || s.board.length,
      worker: Number(s.seq?.worker) || s.workers.length,
    };
    return s;
  }
  const fresh = emptySwarm();
  session.swarm = fresh;
  return fresh;
}

export function roleColor(role: SwarmRole): string {
  return ROLE_COLORS[role] ?? ROLE_COLORS.custom;
}

export function workerAuthor(worker: SwarmWorker): canvasMod.Author {
  return worker.agent === "hollow"
    ? { id: `worker:${worker.id}`, kind: "worker" }
    : { id: `delegate:${worker.agent}#${worker.id}`, kind: "delegate" };
}

export function formatBoard(state: SwarmState, limit = 15, forWorker?: string): string {
  const recent = state.board.slice(-limit);
  if (!recent.length) return "(swarm board is empty)";
  return recent
    .map((m) => {
      const target = m.to ? ` -> @${m.to}` : "";
      const refs = m.refs?.length ? ` [${m.refs.join(",")}]` : "";
      const ping = forWorker && (m.to === forWorker || m.to === "all") ? " ★" : "";
      return `${m.id} ${m.from}${target}${refs}: ${m.text}${ping}`;
    })
    .join("\n");
}

export function describeSwarm(state: SwarmState): string {
  const lines: string[] = [
    `Swarm [${state.status}]${state.goal ? ` — ${state.goal}` : ""}`,
  ];
  if (!state.workers.length) {
    lines.push("No workers launched yet.");
  } else {
    for (const w of state.workers) {
      const focus = w.focus ? ` focus=${w.focus}` : "";
      const cards = w.cards_touched.length ? ` cards=[${w.cards_touched.slice(0, 6).join(",")}]` : "";
      const err = w.error ? ` err="${w.error.slice(0, 80)}"` : "";
      lines.push(
        `  - ${w.id} (${w.role}/${w.agent}${w.effort ? `:${w.effort}` : ""}) [${w.status}]${focus}${cards} — ${w.last_activity}${err}`,
      );
    }
  }
  if (state.board.length) {
    lines.push("", "Recent board:", formatBoard(state, 10));
  }
  return lines.join("\n");
}

// ---- runtime orchestration ----------------------------------------------------------------------

export interface HollowWorkerRunArgs {
  worker: SwarmWorker;
  prompt: string;
  systemNote: string;
  signal: AbortSignal;
  onActivity: (text: string) => void;
  drainInbox: () => SwarmInboxMessage[];
  canvasHandler: (args: ToolArgs) => string;
  boardHandler: (args: ToolArgs) => string;
}

export interface SwarmRuntimeOptions {
  state: SwarmState;
  canvas: canvasMod.Canvas;
  cwd: string;
  journalFile?: string;
  seenBatches?: Set<string>;
  parentSignal?: AbortSignal;
  delegateConfig?: (name: ExternalAgent) => AgentConfig;
  delegatePromptNote?: (name: ExternalAgent, readonly: boolean) => string;
  disablePrompts?: boolean;
  runHollowWorker: (args: HollowWorkerRunArgs) => Promise<{ report: string; stats: SwarmWorkerStats }>;
  onCanvasApplied?: (event: canvasMod.CanvasAppliedEvent) => void;
  onSwarmChange?: (state: SwarmState) => void;
  /** Optional scoped HTTP canvas bridge for write-capable external delegates when --web is running. */
  canvasBridge?: (worker: SwarmWorker) => { url: string; token: string; revoke: () => void } | null;
}

export class SwarmRuntime {
  private opts: SwarmRuntimeOptions;
  private controllers = new Map<string, AbortController>();
  private promises = new Map<string, Promise<void>>();
  private seenBatches: Set<string>;

  constructor(opts: SwarmRuntimeOptions) {
    this.opts = opts;
    this.seenBatches = opts.seenBatches ?? new Set();
  }

  get state(): SwarmState {
    return this.opts.state;
  }

  private notify(): void {
    const anyRunning = this.state.workers.some((w) => w.status === "running" || w.status === "queued");
    if (anyRunning) this.state.status = "running";
    else if (this.state.workers.length) {
      this.state.status = this.state.workers.every((w) => w.status === "killed") ? "stopped" : "done";
    } else {
      this.state.status = "idle";
    }
    this.opts.onSwarmChange?.(this.state);
  }

  private uniqueWorkerId(role: SwarmRole, requested?: string): string {
    const existing = new Set(this.state.workers.map((w) => w.id));
    if (requested?.trim()) {
      const clean = requested
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 24);
      if (clean && !existing.has(clean)) return clean;
    }
    let idx = 1;
    while (existing.has(`${role}-${idx}`)) idx++;
    return `${role}-${idx}`;
  }

  postBoard(from: string, text: string, to?: string, refs?: string[]): SwarmBoardMessage {
    const clean = text.trim().slice(0, 1200);
    if (!clean) throw new Error("board message text must not be empty");
    this.state.seq.board += 1;
    const msg: SwarmBoardMessage = {
      id: `B${this.state.seq.board}`,
      from,
      ...(to?.trim() ? { to: to.trim().replace(/^@/, "") } : {}),
      text: clean,
      ...(refs?.length ? { refs: [...new Set(refs.map((r) => r.trim()).filter(Boolean))].slice(0, 10) } : {}),
      at: utcNow(),
    };
    this.state.board.push(msg);
    if (this.state.board.length > MAX_BOARD_MESSAGES) {
      this.state.board.splice(0, this.state.board.length - MAX_BOARD_MESSAGES);
    }
    this.notify();
    return msg;
  }

  steer(workerId: string, from: string, text: string): SwarmInboxMessage {
    const worker = this.state.workers.find((w) => w.id === workerId);
    if (!worker) throw new Error(`worker "${workerId}" not found`);
    const clean = text.trim().slice(0, 1200);
    if (!clean) throw new Error("steering message must not be empty");
    const item: SwarmInboxMessage = {
      id: `in-${crypto.randomBytes(3).toString("hex")}`,
      from,
      text: clean,
      at: utcNow(),
      delivered: false,
    };
    worker.inbox.push(item);
    worker.last_activity = `steered by ${from}: ${clean.slice(0, 60)}`;
    this.postBoard(from, `[steer] ${clean}`, worker.id);
    this.notify();
    return item;
  }

  drainInbox(workerId: string): SwarmInboxMessage[] {
    const worker = this.state.workers.find((w) => w.id === workerId);
    if (!worker) return [];
    const pending = worker.inbox.filter((m) => !m.delivered);
    for (const m of pending) m.delivered = true;
    return pending;
  }

  kill(workerId: string): boolean {
    const worker = this.state.workers.find((w) => w.id === workerId);
    if (!worker) return false;
    const ctrl = this.controllers.get(workerId);
    if (ctrl && !ctrl.signal.aborted) {
      ctrl.abort(new Interrupted());
    }
    if (worker.status === "running" || worker.status === "queued") {
      worker.status = "killed";
      worker.finished_at = utcNow();
      worker.last_activity = "killed";
      this.notify();
    }
    return true;
  }

  async killAll(): Promise<void> {
    for (const [id, ctrl] of this.controllers) {
      if (!ctrl.signal.aborted) ctrl.abort(new Interrupted());
      const w = this.state.workers.find((x) => x.id === id);
      if (w && (w.status === "running" || w.status === "queued")) {
        w.status = "killed";
        w.finished_at = utcNow();
        w.last_activity = "stopped";
      }
    }
    await Promise.allSettled([...this.promises.values()]);
    this.notify();
  }

  clear(): void {
    if (this.promises.size) throw new Error("cannot clear swarm while workers are running; kill or wait first");
    const fresh = emptySwarm();
    Object.assign(this.state, fresh);
    this.notify();
  }

  launch(specs: WorkerLaunchSpec[], goal?: string): SwarmWorker[] {
    if (!Array.isArray(specs) || !specs.length) throw new Error("launch requires a non-empty 'workers' array");
    if (specs.length > MAX_WORKERS_PER_LAUNCH) {
      throw new Error(`launch supports at most ${MAX_WORKERS_PER_LAUNCH} workers at once`);
    }
    if (goal?.trim()) this.state.goal = goal.trim();

    const launched: SwarmWorker[] = [];
    for (const spec of specs) {
      const brief = typeof spec.brief === "string" ? spec.brief.trim() : "";
      if (!brief) throw new Error("every worker requires a non-empty 'brief'");
      const rawRole = typeof spec.role === "string" ? (spec.role.trim().toLowerCase() as SwarmRole) : "scout";
      const role: SwarmRole = VALID_ROLES.has(rawRole) ? rawRole : "custom";
      const rawAgent = typeof spec.agent === "string" ? spec.agent.trim().toLowerCase() : "hollow";
      const agent: SwarmAgentKind =
        rawAgent === "hollow" || isExternalAgent(rawAgent) ? (rawAgent as SwarmAgentKind) : "hollow";
      const rawEffort = typeof spec.effort === "string" ? spec.effort.trim().toLowerCase() : "";
      const effort = rawEffort && VALID_EFFORTS.has(rawEffort) ? rawEffort : ROLE_DEFAULT_EFFORT[role];
      const readonly = spec.readonly !== undefined ? Boolean(spec.readonly) : role !== "experimenter";
      const focus = typeof spec.focus === "string" && spec.focus.trim() ? spec.focus.trim() : undefined;

      this.state.seq.worker += 1;
      const worker: SwarmWorker = {
        id: this.uniqueWorkerId(role, spec.id),
        role,
        color: roleColor(role),
        agent,
        effort,
        readonly,
        ...(focus ? { focus } : {}),
        brief,
        status: "running",
        started_at: utcNow(),
        last_activity: "starting…",
        cards_touched: [],
        stats: { steps: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
        inbox: [],
      };
      this.state.workers.push(worker);
      launched.push(worker);
      this.startWorker(worker);
    }
    this.notify();
    return launched;
  }

  private recordCanvasTouch(worker: SwarmWorker, event: canvasMod.CanvasAppliedEvent): void {
    for (const id of event.touched) {
      if (!worker.cards_touched.includes(id)) worker.cards_touched.push(id);
    }
    worker.last_activity = event.summary;
    this.opts.onCanvasApplied?.(event);
    this.notify();
  }

  private startWorker(worker: SwarmWorker): void {
    const ctrl = new AbortController();
    this.controllers.set(worker.id, ctrl);

    const onParentAbort = () => {
      if (!ctrl.signal.aborted) ctrl.abort(this.opts.parentSignal?.reason ?? new Interrupted());
    };
    if (this.opts.parentSignal?.aborted) onParentAbort();
    else this.opts.parentSignal?.addEventListener("abort", onParentAbort, { once: true });

    const run = (async () => {
      try {
        if (worker.agent === "hollow") {
          await this.runHollow(worker, ctrl.signal);
        } else {
          await this.runExternal(worker, ctrl.signal);
        }
        if (worker.status === "running") {
          worker.status = "done";
          worker.finished_at = utcNow();
          worker.last_activity = `done (${worker.cards_touched.length} canvas updates)`;
        }
      } catch (error) {
        if (isInterrupt(error) || ctrl.signal.aborted) {
          worker.status = "killed";
          worker.finished_at = utcNow();
          worker.last_activity = "interrupted";
        } else {
          worker.status = "error";
          worker.error = errorText(error);
          worker.finished_at = utcNow();
          worker.last_activity = `error: ${worker.error.slice(0, 80)}`;
        }
      } finally {
        this.opts.parentSignal?.removeEventListener("abort", onParentAbort);
        this.controllers.delete(worker.id);
        this.promises.delete(worker.id);
        this.notify();
      }
    })();

    this.promises.set(worker.id, run);
  }

  private async runHollow(worker: SwarmWorker, signal: AbortSignal): Promise<void> {
    const author = workerAuthor(worker);
    const canvasHandler = canvasMod.makeHandler({
      canvas: this.opts.canvas,
      author,
      cwd: this.opts.cwd,
      defaultParent: worker.focus,
      journalFile: this.opts.journalFile,
      seenBatches: this.seenBatches,
      onApplied: (event) => this.recordCanvasTouch(worker, event),
    });

    const boardHandler = (args: ToolArgs): string => {
      const action = String(args.action ?? "read");
      if (action === "read") {
        const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(40, args.limit) : 15;
        return formatBoard(this.state, limit, worker.id);
      }
      if (action === "post") {
        const text = typeof args.text === "string" ? args.text : "";
        const to = typeof args.to === "string" ? args.to : undefined;
        const refs = Array.isArray(args.refs) ? args.refs.map(String) : undefined;
        const msg = this.postBoard(worker.id, text, to, refs);
        worker.last_activity = `board ${msg.id}: ${msg.text.slice(0, 60)}`;
        return `posted ${msg.id} to swarm board`;
      }
      return `[error] unknown board action '${action}'. Choose 'read' or 'post'.`;
    };

    const outline = canvasMod.renderOutline(this.opts.canvas, worker.focus ? { focus: worker.focus, depth: 2 } : {});
    const boardSnap = formatBoard(this.state, 10, worker.id);
    const systemNote = this.opts.disablePrompts
      ? ""
      : [
          `You are swarm worker "${worker.id}" (${worker.role}) inside hollow's Research Swarm.`,
          ROLE_GUIDANCE[worker.role],
          worker.focus ? `Your assigned focus lane on the Canvas is node ${worker.focus} (new claims auto-link to it).` : "",
          "Use the `canvas` tool to record sources, claims, verbatim evidence quotes, and evidence-backed verdicts directly on the shared Research Canvas (add evidence before verdict; never guess coordinates).",
          "Use the `board` tool to read peer updates and post concise handoffs referencing node IDs like [C3].",
          worker.readonly ? "Read-only mode: do not modify workspace files." : "You may run local scripts/experiments to verify claims.",
        ]
          .filter(Boolean)
          .join("\n\n");

    const prompt = this.opts.disablePrompts
      ? worker.brief
      : [
          this.state.goal ? `Swarm Goal: ${this.state.goal}` : "",
          `Your Assignment (${worker.id} / ${worker.role}):\n${worker.brief}`,
          `Current Canvas Snapshot:\n${outline}`,
          `Recent Swarm Board:\n${boardSnap}`,
          "Work thoroughly, write your structured findings to the Canvas via `canvas(action='apply', ops=[...])`, and conclude with a concise summary referencing the node IDs you created or updated.",
        ]
          .filter(Boolean)
          .join("\n\n");

    const outcome = await this.opts.runHollowWorker({
      worker,
      prompt,
      systemNote,
      signal,
      onActivity: (text) => {
        worker.last_activity = text.slice(0, 100);
        this.notify();
      },
      drainInbox: () => this.drainInbox(worker.id),
      canvasHandler,
      boardHandler,
    });
    worker.report = outcome.report;
    worker.stats = outcome.stats;
  }

  private async runExternal(worker: SwarmWorker, signal: AbortSignal): Promise<void> {
    const extAgent = worker.agent as ExternalAgent;
    const config: AgentConfig = this.opts.delegateConfig?.(extAgent) ?? { command: extAgent, model: null, args: [] };
    const nonce = canvasMod.makeFenceNonce();
    const author = workerAuthor(worker);
    const bridge = !worker.readonly ? this.opts.canvasBridge?.(worker) ?? null : null;

    const outline = canvasMod.renderOutline(this.opts.canvas, worker.focus ? { focus: worker.focus, depth: 2 } : {});
    const boardSnap = formatBoard(this.state, 10, worker.id);
    const delegateNote = this.opts.disablePrompts ? "" : (this.opts.delegatePromptNote?.(extAgent, worker.readonly) ?? "");

    const canvasInstructions = [
      `To write structured findings to hollow's shared Research Canvas, emit a fenced JSON block with EXACTLY this header (including the nonce):`,
      "```canvas-ops nonce=" + nonce,
      `{"ops":[{"op":"add","ref":"s1","kind":"source","title":"...","url":"..."},{"op":"add","ref":"c1","kind":"claim","title":"..."},{"op":"evidence","ref":"e1","claim":"$c1","stance":"supports","text":"...","source":"$s1"},{"op":"verdict","claim":"$c1","verdict":"supported","rationale":"...","evidence":["$e1"]}]}`,
      "```",
      `Valid ops: add(question|claim|source|note), update(id,baseRev), evidence(claim,stance:supports|refutes|context,text,source,locator), verdict(claim,verdict:supported|refuted,rationale,evidence:[...]), link(from,to,rel), section(heading,body,refs).`,
      `Never invent server IDs — use "ref":"name" and reference it as "$name" in later ops of the same block. Verdicts MUST cite evidence IDs already on the claim with matching stance.`,
    ].join("\n");

    const prompt = this.opts.disablePrompts
      ? worker.brief
      : [
          this.state.goal ? `Swarm Goal: ${this.state.goal}` : "",
          `You are swarm worker "${worker.id}" (${worker.role}, external agent ${extAgent}).`,
          ROLE_GUIDANCE[worker.role],
          `Assignment:\n${worker.brief}`,
          worker.focus ? `Focus lane: ${worker.focus}` : "",
          `Current Canvas Snapshot (rev=${this.opts.canvas.rev}):\n${outline}`,
          `Recent Swarm Board:\n${boardSnap}`,
          canvasInstructions,
        ]
          .filter(Boolean)
          .join("\n\n");

    worker.last_activity = `running ${extAgent}…`;
    this.notify();

    let kept: Message[] = [];
    const env = bridge
      ? { HOLLOW_CANVAS_URL: bridge.url, HOLLOW_CANVAS_TOKEN: bridge.token, HOLLOW_WORKER_ID: worker.id }
      : undefined;

    try {
      const raw = await runDelegateTask(extAgent, prompt, {
        config,
        cwd: this.opts.cwd,
        readonly: worker.readonly,
        note: delegateNote,
        signal,
        env,
        keep: (log) => {
          kept = log;
        },
      });

      // Extract fenced canvas-ops from the raw full text BEFORE any truncation
      const rawFull = kept.at(-1)?.content ? String(kept.at(-1)!.content) : raw;
      const extracted = canvasMod.extractFenceOps(rawFull, nonce);
      let receipt = "";
      if (extracted.ops.length) {
        const res = canvasMod.applyBatch(this.opts.canvas, extracted.ops, {
          author,
          channel: "fence",
          defaultParent: worker.focus,
          journalFile: this.opts.journalFile,
          seenBatches: this.seenBatches,
          onApplied: (event) => this.recordCanvasTouch(worker, event),
        });
        receipt = `\n\n[${res.summary}]`;
      }
      if (extracted.errors.length) {
        receipt += `\n[canvas-ops parse errors: ${extracted.errors.join("; ")}]`;
      }
      worker.report = (extracted.cleanedText || raw).trim() + receipt;
    } finally {
      bridge?.revoke();
    }
  }

  async waitFor(ids?: string[]): Promise<SwarmWorker[]> {
    const targets = ids?.length
      ? ids.map((id) => this.promises.get(id)).filter((p): p is Promise<void> => Boolean(p))
      : [...this.promises.values()];
    if (targets.length) await Promise.allSettled(targets);
    return ids?.length
      ? this.state.workers.filter((w) => ids.includes(w.id))
      : [...this.state.workers];
  }

  hasRunning(): boolean {
    return this.promises.size > 0;
  }
}

// ---- built-in tool specs ------------------------------------------------------------------------

export const SWARM_SPEC: ToolSpec = {
  type: "function",
  function: {
    name: "swarm",
    description:
      "Orchestrate a parallel Research Swarm of role-specialized workers (scout, diver, skeptic, experimenter, synthesizer) " +
      "sharing the session's Research Canvas and coordination Message Board. Workers can run on 'hollow' (with effort routing) " +
      "or external models ('claude', 'agy') for cross-model verification & red-teaming. " +
      "Actions: status, launch (spawn 1..8 workers in parallel; wait=true by default so you get all reports & canvas updates back, " +
      "or wait=false to launch asynchronously), wait (await running workers), post (post to swarm board), " +
      "steer (redirect a running worker mid-flight), kill (abort one worker), clear (reset idle swarm).",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["status", "launch", "wait", "post", "steer", "kill", "clear"] },
        goal: { type: "string", description: "launch: overall research objective for the swarm." },
        wait: { type: "boolean", description: "launch: if true (default), wait for launched workers to finish and return their reports." },
        workers: {
          type: "array",
          description: "launch: list of workers to spawn concurrently (max 8).",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["brief"],
            properties: {
              id: { type: "string", description: "Optional short slug (e.g. 'scout-arxiv', 'skeptic-claude')." },
              role: { type: "string", enum: ["scout", "diver", "skeptic", "experimenter", "synthesizer", "custom"] },
              agent: { type: "string", enum: ["hollow", "claude", "agy"], description: "Default 'hollow'; use 'claude'/'agy' for cross-model critique." },
              effort: { type: "string", enum: ["none", "low", "medium", "high", "xhigh", "max"] },
              readonly: { type: "boolean", description: "Defaults true except for 'experimenter'." },
              focus: { type: "string", description: "Canvas node ID (e.g. 'Q1' or 'C4') as this worker's focus lane." },
              brief: { type: "string", description: "Specific research assignment for this worker." },
            },
          },
        },
        ids: { type: "array", items: { type: "string" }, description: "wait: specific worker IDs to wait for (omit for all running)." },
        id: { type: "string", description: "steer/kill: target worker ID." },
        text: { type: "string", description: "post/steer: message text." },
        to: { type: "string", description: "post: optional recipient worker ID or 'all'." },
        refs: { type: "array", items: { type: "string" }, description: "post: optional referenced Canvas node IDs." },
      },
    },
  },
};

export const BOARD_SPEC: ToolSpec = {
  type: "function",
  function: {
    name: "board",
    description:
      "Read or post short coordination updates on the Research Swarm message board (separate from the durable Canvas). " +
      "Reference Canvas nodes by ID like [C3] or [Q1].",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["read", "post"] },
        text: { type: "string", description: "post: concise discovery, warning, or handoff." },
        to: { type: "string", description: "post: optional target worker ID or 'lead' / 'all'." },
        refs: { type: "array", items: { type: "string" }, description: "post: optional Canvas node IDs." },
        limit: { type: "integer", description: "read: max recent messages (default 15)." },
      },
    },
  },
};

function formatWorkerReports(workers: SwarmWorker[], canvas: canvasMod.Canvas): string {
  const sections: string[] = [];
  for (const w of workers) {
    const cards = w.cards_touched.length ? ` · canvas: ${w.cards_touched.join(", ")}` : "";
    const head = `### ${w.id} (${w.role}/${w.agent}) [${w.status}]${cards}`;
    const body = w.error ? `[error] ${w.error}` : w.report?.trim() || "(no report)";
    sections.push(`${head}\n${body}`);
  }
  const digest = canvasMod.renderFrontierDigest(canvas);
  if (digest) sections.push(`---\n${digest}`);
  return sections.join("\n\n");
}

export function makeSwarmHandler(runtime: SwarmRuntime, canvas: canvasMod.Canvas) {
  return async (args: ToolArgs): Promise<string> => {
    try {
      const action = String(args.action ?? "");
      if (action === "status") return describeSwarm(runtime.state);
      if (action === "post") {
        const msg = runtime.postBoard(
          "lead",
          String(args.text ?? ""),
          typeof args.to === "string" ? args.to : undefined,
          Array.isArray(args.refs) ? args.refs.map(String) : undefined,
        );
        return `posted ${msg.id} to swarm board`;
      }
      if (action === "steer") {
        const id = String(args.id ?? "").trim();
        const text = String(args.text ?? "");
        const item = runtime.steer(id, "lead", text);
        return `queued steering message ${item.id} for ${id}`;
      }
      if (action === "kill") {
        const id = String(args.id ?? "").trim();
        return runtime.kill(id) ? `killed worker ${id}` : `[error] worker "${id}" not found`;
      }
      if (action === "clear") {
        runtime.clear();
        return "cleared swarm state";
      }
      if (action === "launch") {
        const specs = Array.isArray(args.workers) ? (args.workers as WorkerLaunchSpec[]) : [];
        const goal = typeof args.goal === "string" ? args.goal : undefined;
        const wait = args.wait === undefined ? true : Boolean(args.wait);
        const launched = runtime.launch(specs, goal);
        const ids = launched.map((w) => w.id);
        ui.current().notice(`swarm launched ${ids.length} worker(s): ${ids.join(", ")}`);
        if (!wait) {
          return `launched ${ids.length} worker(s) asynchronously: ${ids.join(", ")}. Call swarm(action="status") or swarm(action="wait") to collect results.`;
        }
        const done = await runtime.waitFor(ids);
        return formatWorkerReports(done, canvas);
      }
      if (action === "wait") {
        const ids = Array.isArray(args.ids) ? args.ids.map(String).filter(Boolean) : undefined;
        const done = await runtime.waitFor(ids);
        return done.length ? formatWorkerReports(done, canvas) : "No matching workers.";
      }
      return `[error] unknown swarm action '${action}'`;
    } catch (error) {
      return `[error] ${errorText(error)}`;
    }
  };
}
