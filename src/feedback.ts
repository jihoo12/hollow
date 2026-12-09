/**
 * Implicit feedback (`src/feedback.ts`): what the user did after a turn, read as a label for that turn.
 *
 * hollow already sees the strongest evidence of whether a turn worked, and none of it needs a check
 * script written by hand:
 * - the user edited, rewrote or deleted a file the turn had just written (the diff is the correction),
 * - the user asked again in other words, or opened the next message with "no", "wrong", "아니", "다시"…,
 * - the user pressed Stop, edited and re-ran the message (web UI), or ran /undo on the profile,
 * - or the user committed the turn's files as they were, said thanks, or moved on to something else.
 *
 * Each turn gets a record in `session.feedback` with enough context to stand on its own (prompt, reply
 * excerpt, tool trace, file snapshots), because a re-run drops the turn's messages. Signals that depend on
 * what happens later ("after" signals) are recomputed until the next message arrives, then frozen.
 * `--feedback` reports the labels; `--harvest` distills the negative turns into verified evals.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { unifiedDiff } from "./checkpoints.ts";
import { buildTrace } from "./evals.ts";
import { listSessions, saveSession, utcNow } from "./storage.ts";
import type { Message, Session } from "./types.ts";
import { isRecord } from "./types.ts";

export type SignalKind =
  | "interrupted" // the user pressed Stop / Ctrl+C during the turn
  | "failed" // the turn ended with an error
  | "rerun" // the user edited the message and ran it again (the turn was thrown away)
  | "profile_undo" // the user reverted the profile changes this turn made
  | "edited_after" // the user changed a file the turn wrote, before the next message
  | "rephrased" // the next message asks the same thing in other words
  | "negative_reply" // the next message opens with a correction ("no", "wrong", "아니", "다시")
  | "positive_reply" // the next message opens with thanks or approval
  | "committed" // the turn's files were committed unchanged
  | "moved_on"; // the next message came with no sign of trouble

export type FeedbackLabel = "pending" | "accepted" | "neutral" | "interrupted" | "rejected" | "corrected" | "retried";

export interface FeedbackSignal {
  kind: SignalKind;
  weight: number;
  /** "turn": known when the turn ended. "after": recomputed from the workspace until the turn is final. */
  phase: "turn" | "after";
  detail?: string;
  /** For edited_after: the user's change, from what the turn left to what the user made of it. */
  diff?: string;
}

export interface FileTouch {
  path: string; // absolute
  hash: string | null; // null: the turn left no file there
  text?: string; // the content the turn left, when small text
}

export interface FeedbackTurn {
  id: string;
  index: number; // the turn's user message in session.messages (stale once a re-run drops it)
  at: string;
  cwd: string;
  prompt: string;
  reply: string;
  tools: string[];
  files: FileTouch[];
  head: string | null; // git HEAD when the turn ended
  profile_changed: boolean;
  signals: FeedbackSignal[];
  score: number;
  label: FeedbackLabel;
  final: boolean;
  harvested?: { at: string; file?: string; rejected?: string };
  /** The conversation-tree turn (T1, T2, …) this record is about, when the session has a tree. */
  node?: string;
}

export const WEIGHTS: Record<SignalKind, number> = {
  interrupted: -2,
  failed: -1,
  rerun: -3,
  profile_undo: -2,
  edited_after: -3,
  rephrased: -2,
  negative_reply: -2,
  positive_reply: 2,
  committed: 3,
  moved_on: 1,
};

const MAX_TEXT = 64 * 1024; // larger files keep a hash only
const MAX_FILE = 1 << 20; // larger files are not tracked at all
const MAX_FILES = 40;
const MAX_DIFF = 4000;
const MAX_TURNS = 200; // records kept per session

// ---- labels -------------------------------------------------------------------------------------

export function labelFor(signals: FeedbackSignal[], final: boolean): { score: number; label: FeedbackLabel } {
  const score = signals.reduce((sum, s) => sum + s.weight, 0);
  const has = (kind: SignalKind) => signals.some((s) => s.kind === kind);
  let label: FeedbackLabel;
  if (has("rerun")) label = "retried";
  else if (has("edited_after")) label = "corrected";
  else if (has("interrupted")) label = "interrupted";
  else if (score <= -2) label = "rejected";
  else if (score >= 1) label = "accepted";
  else label = final ? "neutral" : "pending";
  return { score, label };
}

/**
 * A turn worth turning into a regression eval. A hand correction or a re-run counts even when the user
 * was polite about it afterwards ("thanks"): the diff or the new wording is the evidence.
 */
export function isNegative(turn: FeedbackTurn): boolean {
  if (turn.label === "corrected" || turn.label === "retried") return true;
  return (turn.label === "interrupted" || turn.label === "rejected") && turn.score <= -2;
}

function relabel(turn: FeedbackTurn): void {
  Object.assign(turn, labelFor(turn.signals, turn.final));
}

function addSignal(turn: FeedbackTurn, kind: SignalKind, phase: "turn" | "after", extra: Partial<FeedbackSignal> = {}): void {
  if (phase === "turn" && turn.signals.some((s) => s.kind === kind)) return;
  turn.signals.push({ kind, weight: WEIGHTS[kind], phase, ...extra });
}

// ---- the next message ---------------------------------------------------------------------------

const NEGATIVE = [
  /^\s*(no|nope|wrong|incorrect|not (?:what|quite|right)|that'?s not|that is not|still|again|undo|revert|stop)\b/i,
  /^\s*(it|this|that)\s+(?:still\s+)?(?:doesn'?t|does not|didn'?t|did not|isn'?t|won'?t)\s+work/i,
  /^\s*(아니|아냐|아닌데|틀렸|틀린|잘못|안\s?돼|안\s?되|안\s?된|다시|여전히|아직도|되돌|원래대로|그게 아니|그거 말고|왜 안)/,
];
const POSITIVE = [
  /^\s*(thanks|thank you|thx|great|perfect|awesome|nice|works|it works|lgtm|looks good|good job)\b/i,
  /^\s*(고마|감사|좋아|좋네|좋다|완벽|잘\s?(?:돼|되|됐)|됐다|됐어|굿|최고)/,
];

export function replyTone(text: string): "negative" | "positive" | null {
  const head = text.trim().slice(0, 80);
  if (NEGATIVE.some((re) => re.test(head))) return "negative";
  if (POSITIVE.some((re) => re.test(head))) return "positive";
  return null;
}

function shingles(text: string): Set<string> {
  const clean = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const out = new Set<string>();
  const words = clean.split(" ").filter(Boolean);
  for (const word of words) {
    if (word.length <= 2) out.add(word);
    else for (let i = 0; i + 2 <= word.length; i++) out.add(word.slice(i, i + 2)); // works for Hangul too
  }
  return out;
}

/** Jaccard similarity of character bigrams: how much two prompts say the same thing. */
export function similarity(a: string, b: string): number {
  const x = shingles(a);
  const y = shingles(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const s of x) if (y.has(s)) both++;
  return both / (x.size + y.size - both);
}

export const REPHRASE_THRESHOLD = 0.55;

// ---- the workspace ------------------------------------------------------------------------------

function sha(data: Buffer): string {
  return crypto.createHash("sha1").update(data).digest("hex");
}

function readFile(file: string): Buffer | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE) return null;
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

function isText(data: Buffer): boolean {
  return data.length <= MAX_TEXT && !data.subarray(0, 8000).includes(0);
}

function git(cwd: string, args: string[]): string | null {
  try {
    const out = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] });
    return out.status === 0 ? out.stdout : null;
  } catch {
    return null;
  }
}

export interface WorkspaceState {
  cwd: string;
  head: string | null;
  root: string | null;
  dirty: Map<string, string | null>; // absolute path -> hash (null: deleted)
}

/** HEAD and the hashes of uncommitted files, so a turn's own changes can be told apart. */
export function captureWorkspace(cwd: string): WorkspaceState {
  const root = git(cwd, ["rev-parse", "--show-toplevel"])?.trim() || null;
  const state: WorkspaceState = { cwd, head: null, root, dirty: new Map() };
  if (!root) return state;
  state.head = git(root, ["rev-parse", "HEAD"])?.trim() || null;
  const status = git(root, ["status", "--porcelain", "-z", "--untracked-files=all"]) ?? "";
  const entries = status.split("\0").filter(Boolean);
  for (let i = 0; i < entries.length && state.dirty.size < 400; i++) {
    const entry = entries[i];
    if (entry[0] === "R" || entry[0] === "C") i++; // the next entry is the old name
    const file = path.join(root, entry.slice(3));
    const data = readFile(file);
    state.dirty.set(file, data ? sha(data) : null);
  }
  return state;
}

const WRITE_TOOL = /write|edit|patch|create|replace|apply|save/i;

/** Files a turn's tool calls name as written (write, edit and the like, with a path argument). */
export function writtenPaths(messages: Message[], cwd: string): string[] {
  const out: string[] = [];
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) {
      if (!WRITE_TOOL.test(call.function?.name ?? "")) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(call.function.arguments || "{}");
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;
      for (const key of ["path", "file_path", "file"]) {
        const value = parsed[key];
        if (typeof value === "string" && value.trim()) out.push(path.resolve(cwd, value.replace(/^~(?=\/|$)/, process.env.HOME ?? "~")));
      }
    }
  }
  return out;
}

/** What the turn left in each file it touched: tool paths, plus files whose git state changed during it. */
export function touchedFiles(before: WorkspaceState, after: WorkspaceState, written: string[]): FileTouch[] {
  const paths = new Set(written);
  for (const [file, hash] of after.dirty) if (before.dirty.get(file) !== hash) paths.add(file);
  for (const file of before.dirty.keys()) if (!after.dirty.has(file)) paths.add(file); // reverted or committed in the turn
  const touches: FileTouch[] = [];
  for (const file of paths) {
    if (touches.length >= MAX_FILES) break;
    if (file.includes(`${path.sep}.git${path.sep}`) || file.includes(`${path.sep}node_modules${path.sep}`)) continue;
    const data = readFile(file);
    const touch: FileTouch = { path: file, hash: data ? sha(data) : null };
    if (data && isText(data)) touch.text = data.toString("utf8");
    touches.push(touch);
  }
  return touches;
}

// ---- recording turns ----------------------------------------------------------------------------

/** The session's turn records (the array itself, so changes stick; an empty one if there are none). */
export function feedbackOf(session: Session): FeedbackTurn[] {
  return Array.isArray(session.feedback) ? (session.feedback as FeedbackTurn[]) : [];
}

function lastOpen(turns: FeedbackTurn[]): FeedbackTurn | undefined {
  return turns.findLast((turn) => !turn.final);
}

export interface TurnStart {
  workspace: WorkspaceState;
  base: number;
  continuing: boolean;
}

/**
 * Before a turn: freeze the previous turn with what the user did since (and how the new message reads),
 * and mark turns a re-run throws away. Never throws: feedback must not get in the way of a turn.
 */
export function beginTurn(turns: FeedbackTurn[], cwd: string, userInput: string | null, base: number, from?: number): TurnStart {
  const workspace = safe(() => captureWorkspace(cwd), { cwd, head: null, root: null, dirty: new Map() });
  safe(() => {
    if (from !== undefined) {
      // The turn whose message was edited was not what the user wanted; later ones are dropped with it.
      for (const turn of turns) {
        if (turn.index < from) continue;
        if (turn.index === from) {
          addSignal(turn, "rerun", "turn", { detail: userInput ? `re-ran as: ${userInput.slice(0, 200)}` : undefined });
          relabel(turn);
        }
        settle(turn, { final: true });
        turn.index = -1; // its messages are gone
      }
    }
    const previous = lastOpen(turns);
    if (previous && userInput !== null) settle(previous, { next: userInput, final: true });
  }, undefined);
  return { workspace, base, continuing: userInput === null };
}

export interface TurnEnd {
  messages: Message[];
  userInput: string | null;
  interrupted?: boolean;
  error?: string;
  profileChanged?: boolean;
}

/** After a turn (finished or not): record what it did and the state it left the files in. */
export function endTurn(turns: FeedbackTurn[], start: TurnStart, end: TurnEnd): FeedbackTurn | null {
  return safe(() => {
    const { cwd } = start.workspace;
    const after = captureWorkspace(cwd);
    const added = end.messages.slice(start.base);
    if (!added.length) return null;
    const continued = start.continuing ? lastOpen(turns) : undefined;
    let index = end.messages.findIndex((m, i) => i >= start.base && m.role === "user");
    if (index < 0) index = start.base;
    const turn: FeedbackTurn = continued ?? {
      id: crypto.randomBytes(4).toString("hex"),
      index,
      at: utcNow(),
      cwd,
      prompt: (end.userInput ?? "").slice(0, 2000),
      reply: "",
      tools: [],
      files: [],
      head: null,
      profile_changed: false,
      signals: [],
      score: 0,
      label: "pending",
      final: false,
    };
    const node = end.messages[index]?.turn;
    if (!turn.node && typeof node === "string") turn.node = node;
    const reply = [...added].reverse().find((m) => m.role === "assistant" && typeof m.content === "string" && m.content.trim());
    if (reply) turn.reply = String(reply.content).slice(-1500);
    const tools = buildTrace(added).flatMap((step) => step.tools.map((t) => `${t.name}(${t.preview})${t.error ? " [ERR]" : ""}`));
    turn.tools = [...turn.tools, ...tools].slice(-40);
    const touched = touchedFiles(start.workspace, after, writtenPaths(added, cwd));
    const byPath = new Map(turn.files.map((f) => [f.path, f]));
    for (const file of touched) byPath.set(file.path, file);
    turn.files = [...byPath.values()].slice(0, MAX_FILES);
    turn.head = after.head;
    turn.profile_changed ||= Boolean(end.profileChanged);
    if (start.continuing) turn.signals = turn.signals.filter((s) => s.kind !== "interrupted" && s.kind !== "failed");
    if (end.interrupted) addSignal(turn, "interrupted", "turn");
    else if (end.error) addSignal(turn, "failed", "turn", { detail: end.error.slice(0, 300) });
    relabel(turn);
    if (!continued) {
      turns.push(turn);
      if (turns.length > MAX_TURNS) turns.splice(0, turns.length - MAX_TURNS);
    }
    return turn;
  }, null);
}

/** /undo of the profile: the latest turn that changed it got it wrong. */
export function markProfileUndo(turns: FeedbackTurn[]): FeedbackTurn | null {
  const turn = turns.findLast((t) => t.profile_changed && !t.signals.some((s) => s.kind === "profile_undo"));
  if (!turn) return null;
  addSignal(turn, "profile_undo", "turn");
  relabel(turn);
  return turn;
}

/**
 * The user switched branches in the conversation tree: freeze open turns (the next message does not follow
 * them) and forget message indices, which no longer point at the same messages.
 */
export function detachTurns(turns: FeedbackTurn[]): void {
  safe(() => {
    for (const turn of turns) {
      settle(turn, { final: true });
      turn.index = -1;
    }
  }, undefined);
}

/**
 * Recompute a turn's "after" signals from the workspace as it is now and, with next, from the message
 * that followed. With final, the label is frozen. Reading files only: it never writes the workspace.
 */
export function settle(turn: FeedbackTurn, options: { next?: string; final?: boolean } = {}): FeedbackTurn {
  if (turn.final) return turn;
  turn.signals = turn.signals.filter((s) => s.phase === "turn");
  let edited = false;
  const unchanged: FileTouch[] = [];
  for (const file of turn.files) {
    const data = readFile(file.path);
    const hash = data ? sha(data) : null;
    if (hash === file.hash) {
      if (hash) unchanged.push(file);
      continue;
    }
    edited = true;
    const rel = path.relative(turn.cwd, file.path) || file.path;
    let diff: string | undefined;
    const now = data && isText(data) ? data : null;
    const knownBefore = file.text !== undefined || file.hash === null;
    const knownNow = !data || now !== null;
    if (knownBefore && knownNow) {
      diff = unifiedDiff(rel, file.text !== undefined ? Buffer.from(file.text) : null, now);
      if (diff.length > MAX_DIFF) diff = diff.slice(0, MAX_DIFF) + "\n… (diff truncated)";
    }
    addSignal(turn, "edited_after", "after", { detail: data ? `edited ${rel}` : `deleted ${rel}`, diff });
  }
  if (!edited && turn.head && unchanged.length) {
    const root = git(turn.cwd, ["rev-parse", "--show-toplevel"])?.trim();
    const head = root ? git(root, ["rev-parse", "HEAD"])?.trim() : null;
    if (root && head && head !== turn.head) {
      const changed = new Set(
        (git(root, ["diff", "--name-only", turn.head, head]) ?? "").split("\n").filter(Boolean).map((f) => path.join(root, f)),
      );
      const committed = unchanged.filter((f) => changed.has(f.path));
      if (committed.length) {
        addSignal(turn, "committed", "after", {
          detail: `committed ${committed.map((f) => path.relative(turn.cwd, f.path)).join(", ").slice(0, 200)}`,
        });
      }
    }
  }
  if (options.next !== undefined) {
    const tone = replyTone(options.next);
    if (tone === "negative") addSignal(turn, "negative_reply", "after", { detail: options.next.slice(0, 200) });
    else if (tone === "positive") addSignal(turn, "positive_reply", "after", { detail: options.next.slice(0, 200) });
    const sim = turn.prompt ? similarity(turn.prompt, options.next) : 0;
    if (sim >= REPHRASE_THRESHOLD) addSignal(turn, "rephrased", "after", { detail: `similarity ${sim.toFixed(2)}: ${options.next.slice(0, 200)}` });
    if (!turn.signals.some((s) => s.weight < 0)) addSignal(turn, "moved_on", "after");
  }
  if (options.final) turn.final = true;
  relabel(turn);
  return turn;
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback; // feedback is best effort: a turn never fails because of it
  }
}

// ---- reports ------------------------------------------------------------------------------------

export interface FeedbackEntry {
  session: Session;
  turn: FeedbackTurn;
}

/** Every recorded turn across saved sessions, newest first, with open turns settled against the workspace now. */
export function collectFeedback(sessionsDir: string): FeedbackEntry[] {
  const entries: FeedbackEntry[] = [];
  for (const session of listSessions(sessionsDir)) {
    for (const turn of feedbackOf(session)) {
      safe(() => settle(turn), turn);
      entries.push({ session, turn });
    }
  }
  return entries.sort((a, b) => (a.turn.at < b.turn.at ? 1 : a.turn.at > b.turn.at ? -1 : 0));
}

function oneLine(text: string, max: number): string {
  const flat = text.split(/\s+/).filter(Boolean).join(" ");
  return Array.from(flat).length > max ? Array.from(flat).slice(0, max - 1).join("") + "…" : flat;
}

export function describeTurn(turn: FeedbackTurn): string {
  const signals = turn.signals.map((s) => `${s.kind}${s.weight > 0 ? "+" : ""}${s.weight}`).join(" ");
  const mark = turn.harvested ? (turn.harvested.file ? "  [harvested]" : "  [harvest rejected]") : "";
  return `${turn.label.padEnd(11)} ${String(turn.score).padStart(3)}  ${oneLine(turn.prompt || "(continue)", 60)}  ${signals ? `(${signals})` : ""}${mark}`.trimEnd();
}

/** /feedback: the current session's turns and how they were received. */
export function describeSession(session: Session): string {
  const turns = feedbackOf(session);
  if (!turns.length) return "No turns recorded yet.";
  return turns.map((turn) => describeTurn(safe(() => settle(turn), turn))).join("\n");
}

/** --feedback: labels across all saved sessions, then the turns worth harvesting. */
export function report(sessionsDir: string, limit = 15): string {
  const entries = collectFeedback(sessionsDir);
  if (!entries.length) return "No feedback recorded yet: it is collected as you use hollow (REPL, --web or one-shot prompts).";
  const counts = new Map<FeedbackLabel, number>();
  for (const { turn } of entries) counts.set(turn.label, (counts.get(turn.label) ?? 0) + 1);
  const order: FeedbackLabel[] = ["accepted", "neutral", "pending", "interrupted", "rejected", "corrected", "retried"];
  const lines = [
    `${entries.length} turns: ` + order.filter((l) => counts.get(l)).map((l) => `${l} ${counts.get(l)}`).join(", "),
  ];
  const negative = entries.filter((e) => isNegative(e.turn));
  const open = negative.filter((e) => !e.turn.harvested);
  lines.push(`${negative.length} negative, ${open.length} not yet harvested (hollow --harvest turns them into evals).`, "");
  for (const { session, turn } of negative.slice(0, limit)) lines.push(`${session.id.slice(0, 22)}  ${describeTurn(turn)}`);
  return lines.join("\n");
}

/** What the distiller is told about a turn the user received badly. */
export function evidenceText(turn: FeedbackTurn): string {
  const parts = [
    `Label: ${turn.label} (score ${turn.score})`,
    `Signals:\n${turn.signals.map((s) => `- ${s.kind} (${s.weight})${s.detail ? `: ${s.detail}` : ""}`).join("\n")}`,
    `User request:\n${turn.prompt || "(continue)"}`,
  ];
  if (turn.tools.length) parts.push(`Agent tool calls:\n${turn.tools.slice(-20).join("\n")}`);
  if (turn.reply) parts.push(`Agent's final reply (end):\n${turn.reply.slice(-800)}`);
  const diffs = turn.signals.filter((s) => s.diff);
  if (diffs.length) {
    parts.push(
      "Human correction (unified diff from what the agent left to what the user changed it to — " +
        "this is ground truth for the expected result):\n" + diffs.map((s) => s.diff).join("\n"),
    );
  }
  return parts.join("\n\n");
}

/** Persist a session that was loaded from disk (feedback changed outside a turn). */
export async function persist(sessionsDir: string, session: Session): Promise<void> {
  if (session.updated_at === null) return;
  await saveSession(
    sessionsDir, session, session.model, session.auth_mode, session.messages,
    typeof session.effort === "string" ? session.effort : null, typeof session.profile === "string" ? session.profile : null,
  );
}
