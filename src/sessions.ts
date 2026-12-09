/** Active session state: model, effort, profile, and running a turn. */

import { isInterrupt } from "./abort.ts";
import * as agent from "./agent.ts";
import * as canvasMod from "./canvas.ts";
import { agentConfigFrom, listDelegatesFrom, type AgentConfig, type DelegateInfo } from "./delegates.ts";
import * as llm from "./llm.ts";
import * as oauth from "./oauth.ts";
import * as checkpoints from "./checkpoints.ts";
import { estimateTokens, NOTE_PREFIX } from "./context.ts";
import * as feedback from "./feedback.ts";
import { applySystemPrompt, makePrompts, makeRefresh, profileConfig, profileDir, profileName, promptsDisabled } from "./profiles.ts";
import * as ram from "./ram.ts";
import { listSessions, loadSession, newSession, saveSession } from "./storage.ts";
import * as swarmMod from "./swarm.ts";
import * as treeMod from "./tree.ts";
import type { Args, CacheState, Message, Session } from "./types.ts";
import { errorText, isRecord } from "./types.ts";
import * as ui from "./ui.ts";

export const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;

export function normalizeEffort(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = value.trim().toLowerCase();
  if (["", "default", "off", "clear"].includes(cleaned)) return null;
  if (!(EFFORT_LEVELS as readonly string[]).includes(cleaned)) {
    throw new Error(`Invalid effort '${value}'. Choose one of: ${EFFORT_LEVELS.join(", ")}, default.`);
  }
  return cleaned;
}

/** Effort precedence: --effort > profile config.json > saved session > model default. */
export function sessionEffort(args: Args, session?: Session | null): string | null {
  if (args.effort !== null) return normalizeEffort(args.effort);
  const configured = profileConfig(args, session).effort;
  if (typeof configured === "string") {
    try {
      return normalizeEffort(configured);
    } catch {
      // a bad value in config.json falls through
    }
  }
  if (session && typeof session.effort === "string") return normalizeEffort(session.effort);
  return null;
}

/** Model precedence: -m > profile config.json > environment > saved session (same auth) > default. */
export function sessionModel(args: Args, authMode: string, session?: Session | null): string {
  const [envName, fallback] =
    authMode === "oauth" ? ["OPENAI_OAUTH_MODEL", oauth.DEFAULT_MODEL] : ["OPENAI_MODEL", llm.DEFAULT_MODEL];
  const saved = session && session.auth_mode === authMode ? session.model : null;
  const configured = profileConfig(args, session).model;
  const fromConfig = typeof configured === "string" && configured.trim() ? configured : null;
  return args.model || fromConfig || process.env[envName] || saved || fallback;
}

export function contextWarn(args: Args, session?: Session | null): number {
  if (args.contextWarn !== null) return args.contextWarn;
  const configured = profileConfig(args, session).context_warn;
  if (typeof configured === "number" && Number.isInteger(configured)) return configured;
  return agent.DEFAULT_CONTEXT_WARN;
}

/** Max steps precedence: --max-steps > profile config.json "max_steps" > fallback (0 = unlimited). */
export function sessionMaxSteps(args: Args, session?: Session | null, fallback = agent.DEFAULT_MAX_STEPS): number {
  if (args.maxSteps !== null) return args.maxSteps;
  const configured = profileConfig(args, session).max_steps;
  if (typeof configured === "number" && Number.isInteger(configured) && configured >= 0) return configured;
  return fallback;
}

export function sessionDelegates(args: Args, session?: Session | null): DelegateInfo[] {
  return listDelegatesFrom(profileConfig(args, session));
}

export function sessionAgentConfig(args: Args, session: Session | null | undefined, name: string): AgentConfig {
  return agentConfigFrom(profileConfig(args, session), name);
}

/** Optional config.json "subagent": {"model": "...", "effort": "..."} for hollow's own sub-agents. */
export function sessionSubagentConfig(args: Args, session?: Session | null): { model: string | null; effort: string | null } {
  const cfg = profileConfig(args, session);
  const sub = isRecord(cfg.subagent) ? cfg.subagent : {};
  const model = typeof sub.model === "string" && sub.model.trim() ? sub.model.trim() : null;
  let effort: string | null = null;
  if (typeof sub.effort === "string") {
    try {
      effort = normalizeEffort(sub.effort);
    } catch {
      // ignore invalid effort in config.json
    }
  }
  return { model, effort };
}

export async function activateSession(args: Args, authMode: string, resume: string | null): Promise<Session> {
  const session = resume === null ? newSession(sessionModel(args, authMode), authMode, []) : loadSession(args.sessionsDir, resume);
  if (resume !== null) {
    const jFile = canvasMod.journalPath(args.sessionsDir, session.id);
    if (session.canvas || canvasMod.isCanvas(session.canvas)) {
      canvasMod.replayJournal(canvasMod.ensureCanvas(session), jFile);
    } else {
      const probe = canvasMod.emptyCanvas();
      if (canvasMod.replayJournal(probe, jFile) > 0) session.canvas = probe;
    }
  }
  await applySystemPrompt(args, session);
  return session;
}

export function firstUserText(session: Session): string {
  // With a conversation tree, the session is named after its first turn, whichever branch is active.
  const tree = isRecord(session.tree) ? session.tree : null;
  const first = isRecord(tree?.nodes) ? Object.keys(tree.nodes)[0] : undefined;
  if (first) {
    const stashed = isRecord(tree?.stash) ? tree.stash[first] : undefined;
    const list = Array.isArray(stashed) ? (stashed as Message[]) : session.messages;
    const message = list.find((m) => m.turn === first);
    if (message) return String(message.content ?? "");
  }
  const message = session.messages.find((m) => m.role === "user");
  return String(message?.content ?? "");
}

export function printSessions(directory: string): void {
  const sessions = listSessions(directory);
  if (!sessions.length) ui.print("No saved sessions.");
  for (const session of sessions) {
    let preview = firstUserText(session).split(/\s+/).filter(Boolean).join(" ");
    if (Array.from(preview).length > 48) preview = Array.from(preview).slice(0, 47).join("") + "…";
    const count = String(session.messages.length).padStart(3);
    ui.print(`${session.id}  ${session.updated_at}  ${count} messages  ${preview}`.trimEnd());
  }
}

export function authModeOf(credentials: oauth.Credentials | null): string {
  return credentials ? "oauth" : "api-key";
}

export interface TurnHooks {
  /** Called after the turn if it changed the profile's files. */
  onProfileChange?: (changes: checkpoints.Change[]) => void;
  /** Called whenever Working Memory (RAM) slots, muting, or cache frontier changes during a turn. */
  onRamChange?: (snapshot: ram.RamSnapshot) => void;
  /** Called whenever the Research Canvas changes during a turn (or from a swarm worker). */
  onCanvasChange?: (canvas: canvasMod.Canvas, event: canvasMod.CanvasAppliedEvent) => void;
  /** Called whenever Research Swarm state changes. */
  onSwarmChange?: (state: swarmMod.SwarmState) => void;
  /** Exposes the active SwarmRuntime while a turn is running (for live human steer/kill). */
  onSwarmRuntime?: (runtime: swarmMod.SwarmRuntime | null) => void;
  /** Optional scoped HTTP canvas bridge for write-capable external delegates. */
  canvasBridge?: (worker: swarmMod.SwarmWorker) => { url: string; token: string; revoke: () => void } | null;
  /** Start from the session's first `from` messages instead of all of them (edit and re-run a message). */
  from?: number;
  /** Filled in with the turn's counts. */
  stats?: agent.TurnStats;
}

/** A message the user wrote (not a context note or live steering): where a turn of the tree begins. */
export function isTurnStart(message: Message): boolean {
  return (
    message.role === "user" &&
    typeof message.content === "string" &&
    !message.content.startsWith(NOTE_PREFIX) &&
    !message.content.startsWith("[hollow: live steering")
  );
}

/** The session's conversation tree; sessions saved before trees existed get one on first use. */
export function sessionTree(session: Session): treeMod.ConvTree {
  return treeMod.ensureTree(session, isTurnStart);
}

/**
 * Make turn id the head of the conversation: the next message continues from it (null: starts a new
 * root). Other branches stay in the tree. Open feedback turns are frozen, since the next message no longer follows them.
 */
export async function checkoutTurn(args: Args, session: Session, authMode: string, id: string | null): Promise<void> {
  const tree = structuredClone(sessionTree(session));
  const messages = treeMod.checkout(tree, session.messages, id);
  feedback.detachTurns(feedback.feedbackOf(session));
  session.tree = tree;
  await replaceMessages(args, session, authMode, messages);
}

/**
 * The tree as the UI draws it: every turn with its estimated tokens and the implicit-feedback label it
 * earned (records written before turns were linked to the tree are matched by message index).
 */
export function sessionTreeView(session: Session, withMessages = false): treeMod.TreeView {
  const tree = treeMod.view(sessionTree(session), session.messages, true);
  const turns = feedback.feedbackOf(session);
  const byNode = new Map(turns.filter((t) => t.node).map((t) => [t.node, t]));
  for (const node of tree.nodes) {
    node.tokens = Math.round(estimateTokens(node.body ?? []));
    const turn = byNode.get(node.id) ?? (node.index !== null ? turns.find((t) => !t.node && t.index === node.index) : undefined);
    if (turn && turn.label !== "pending") node.label = turn.label;
    if (!withMessages) delete node.body;
  }
  return tree;
}

/** /tree: the conversation's turns as an indented outline; `*` marks the active path, `>` the head. */
export function describeTree(session: Session): string {
  const { head, nodes } = treeMod.view(sessionTree(session), session.messages);
  if (!nodes.length) return "No turns yet.";
  const children = new Map<string | null, typeof nodes>();
  for (const node of nodes) {
    const key = node.parent && nodes.some((n) => n.id === node.parent) ? node.parent : null;
    children.set(key, [...(children.get(key) ?? []), node]);
  }
  const lines: string[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const node of children.get(parent) ?? []) {
      const mark = node.id === head ? ">" : node.active ? "*" : " ";
      lines.push(`${mark} ${"  ".repeat(depth)}${node.id}  ${node.prompt.slice(0, 70)}`);
      walk(node.id, depth + 1);
    }
  };
  walk(null, 0);
  return lines.join("\n") + "\n\n/checkout <turn> continues from that turn; other branches are kept.";
}

/** Save the profile before a turn, so its changes can be shown and undone. Failures only warn. */
export function checkpointProfile(args: Args, session: Session, label: string): { dir: string; snapshot: checkpoints.Snapshot } | null {
  try {
    const dir = profileDir(args, session);
    const name = profileName(args, session);
    return { dir, snapshot: checkpoints.checkpoint(args.profilesDir, name, dir, label) };
  } catch (error) {
    ui.current().notice(`could not checkpoint the profile: ${errorText(error)}`);
    return null;
  }
}

export function reportProfileChanges(saved: ReturnType<typeof checkpointProfile>, hooks: TurnHooks): void {
  if (!saved) return;
  const changes = checkpoints.changesSince(saved.snapshot, saved.dir);
  if (!changes.length) return;
  ui.current().notice(`profile changed: ${checkpoints.describeChanges(changes)} (/diff to review, /undo to revert)`);
  hooks.onProfileChange?.(changes);
}

/** Run a turn and save it. A turn that fails after the model made progress is saved too. */
export async function runSessionTurn(
  args: Args,
  session: Session,
  credentials: oauth.Credentials | null,
  userInput: string | null,
  signal?: AbortSignal,
  hooks: TurnHooks = {},
): Promise<void> {
  const authMode = authModeOf(credentials);
  const model = sessionModel(args, authMode, session);
  const effort = sessionEffort(args, session);
  const refresh = makeRefresh(args, session);
  // The tree is worked on in a copy that reaches the session only when the turn is saved. An edit
  // branches: the turns from the edited message on move to the stash instead of being dropped.
  const tree = structuredClone(sessionTree(session));
  if (hooks.from !== undefined) treeMod.stashFrom(tree, session.messages, hooks.from);
  const base = hooks.from === undefined ? session.messages : session.messages.slice(0, hooks.from);
  const messages: Message[] = [...base];
  const tagTurn = () => {
    const first = messages[base.length];
    if (userInput !== null && first?.role === "user" && typeof first.turn !== "string") treeMod.startTurn(tree, messages, base.length);
  };
  const slots = ram.ensureSlots(session).map((s) => ({ ...s }));
  const canvas = canvasMod.ensureCanvas(session);
  const swarm = swarmMod.ensureSwarm(session);
  const jFile = canvasMod.journalPath(args.sessionsDir, session.id);
  const seenBatches = new Set<string>();
  let cacheState: CacheState | undefined = session.cache_state;
  const profile = profileName(args, session);
  const hasCanvasData = () => canvas.rev > 0 || Object.keys(canvas.nodes).length > 0 || canvas.report.length > 0;
  const hasSwarmData = () => swarm.workers.length > 0 || swarm.board.length > 0 || Boolean(swarm.goal);
  const save = async () => {
    tagTurn();
    await saveSession(args.sessionsDir, session, model, authMode, messages, effort, profile, {
      tree,
      ...(slots.length || session.slots ? { slots } : {}),
      ...(cacheState ? { cache_state: cacheState } : {}),
      ...(hasCanvasData() ? { canvas } : {}),
      ...(hasSwarmData() ? { swarm } : {}),
      ...(turns.length ? { feedback: turns } : {}),
    });
    if (hasCanvasData()) canvasMod.compactJournal(jFile, canvas.rev);
  };
  const emitRam = () => {
    hooks.onRamChange?.(
      ram.inspectRam(
        { ...session, messages, slots, cache_state: cacheState, ...(hasCanvasData() ? { canvas } : {}) },
        process.cwd(),
        false,
      ),
    );
  };
  const label = userInput ?? String([...messages].reverse().find((message) => message.content)?.content ?? "");
  const saved = checkpointProfile(args, session, `before: ${label.split(/\s+/).join(" ").slice(0, 60)}`);
  // Feedback is worked on in a copy that reaches the session only when the turn is saved.
  const turns: feedback.FeedbackTurn[] = structuredClone(feedback.feedbackOf(session));
  const started = feedback.beginTurn(turns, process.cwd(), userInput, base.length, hooks.from);
  const profileChanged = () => Boolean(saved && checkpoints.changesSince(saved.snapshot, saved.dir).length);
  const subagent = sessionSubagentConfig(args, session);
  try {
    await agent.runTurn(messages, userInput, {
      baseUrl: args.baseUrl || llm.DEFAULT_BASE_URL,
      apiKey: args.apiKey,
      model,
      maxSteps: sessionMaxSteps(args, session),
      timeout: args.timeout,
      confirm: args.confirm,
      credentials,
      effort,
      promptCacheKey: session.id,
      subagentModel: subagent.model,
      subagentEffort: subagent.effort,
      refresh,
      prompt: makePrompts(args, session),
      disablePrompts: promptsDisabled(profileConfig(args, session)),
      delegates: {
        config: (name) => sessionAgentConfig(args, session, name),
      },
      ram: {
        slots,
        getCacheState: () => cacheState,
        onCacheUpdate: (next) => {
          cacheState = next;
        },
        onRamChange: emitRam,
      },
      canvas: {
        canvas,
        journalFile: jFile,
        seenBatches,
        onApplied: (event) => {
          hooks.onCanvasChange?.(canvas, event);
          emitRam();
        },
        mountToRam: (ids, depth, title, pinned) => {
          const slot = ram.mountCanvasSlot(slots, ids, canvas, { depth, title, pinned });
          emitRam();
          return `mounted canvas cluster [${ids.join(",")}] as ${slot.id} (${slot.pinned ? "pinned snapshot" : "live frontier"})`;
        },
        unmountFromRam: (id) => {
          const removed = ram.unmountSlot(slots, id);
          if (!removed) return `[error] slot '${id}' not found`;
          emitRam();
          return `unmounted ${removed.title} (${removed.id})`;
        },
      },
      swarm: {
        state: swarm,
        onSwarmChange: hooks.onSwarmChange,
        onRuntimeReady: hooks.onSwarmRuntime,
        canvasBridge: hooks.canvasBridge,
      },
      contextWarn: contextWarn(args, session),
      signal,
      stats: hooks.stats,
    });
  } catch (error) {
    reportProfileChanges(saved, hooks);
    if (JSON.stringify(messages) !== JSON.stringify(base)) {
      tagTurn(); // feedback records the tree turn it is about
      feedback.endTurn(turns, started, {
        messages,
        userInput,
        interrupted: isInterrupt(error),
        error: isInterrupt(error) || error instanceof agent.MaxStepsReached ? undefined : errorText(error),
        profileChanged: profileChanged(),
      });
      await save(); // the model made progress: keep it
      if (error instanceof agent.MaxStepsReached) {
        ui.current().notice(`reached max_steps=${error.maxSteps}; progress saved. Use /continue (or say 'continue') to pick up.`);
      } else {
        const reason = isInterrupt(error) ? "interrupted" : errorText(error);
        ui.current().notice(`turn stopped (${reason}); progress saved. Say 'continue' to pick up.`);
      }
    }
    throw error;
  }
  reportProfileChanges(saved, hooks);
  tagTurn();
  feedback.endTurn(turns, started, { messages, userInput, profileChanged: profileChanged() });
  await save();
}

/** /diff: what /undo would revert, as unified diffs. */
export function profileDiffText(args: Args, session: Session): string {
  const result = checkpoints.profileDiff(args.profilesDir, profileName(args, session), profileDir(args, session));
  if (!result.snapshot) return "No profile changes to show.";
  return `Profile changes since ${result.snapshot.created} (${result.snapshot.label}):\n\n` + result.files.map((file) => file.diff).join("\n");
}

/** /undo: put the profile back to the newest snapshot that differs from it. */
export async function undoProfile(args: Args, session: Session): Promise<string> {
  const result = checkpoints.undo(args.profilesDir, profileName(args, session), profileDir(args, session));
  if (!result) return "Nothing to undo: the profile matches every saved snapshot.";
  await applySystemPrompt(args, session); // PROMPT.md or tools may have changed back
  if (feedback.markProfileUndo(feedback.feedbackOf(session))) {
    try {
      await feedback.persist(args.sessionsDir, session);
    } catch {
      // saved with the next turn instead
    }
  }
  return `Reverted ${checkpoints.describeChanges(result.changes)} (back to ${result.snapshot.created}, ${result.snapshot.label}).`;
}

/** Replace the session's messages, saving them if the session is already on disk. */
export async function replaceMessages(args: Args, session: Session, authMode: string, messages: Message[]): Promise<void> {
  if (session.updated_at === null) {
    session.messages = messages;
    return;
  }
  await saveSession(
    args.sessionsDir, session, sessionModel(args, authMode, session), authMode, messages,
    sessionEffort(args, session), profileName(args, session),
  );
}

export function showSessionId(session: Session): void {
  ui.eprint(`[session ${session.id}]`);
}
