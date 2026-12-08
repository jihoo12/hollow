/** Active session state: model, effort, profile, and running a turn. */

import { isInterrupt } from "./abort.ts";
import * as agent from "./agent.ts";
import { agentConfigFrom, listDelegatesFrom, type AgentConfig, type DelegateInfo } from "./delegates.ts";
import * as graph from "./graph.ts";
import * as llm from "./llm.ts";
import * as mission from "./mission.ts";
import * as oauth from "./oauth.ts";
import * as checkpoints from "./checkpoints.ts";
import { applySystemPrompt, loadSystemPrompt, makePrompts, makeRefresh, profileConfig, profileDir, profileName } from "./profiles.ts";
import { listSessions, loadSession, newSession, saveSession } from "./storage.ts";
import type { Args, Message, Session } from "./types.ts";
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
  await applySystemPrompt(args, session);
  return session;
}

export function firstUserText(session: Session): string {
  const first = session.messages.find((message) => message.role === "user");
  return String(first?.content ?? "");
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
  /** Called whenever the architecture DAG updates during the turn. */
  onGraphChange?: (g: graph.Graph, event?: graph.GraphEvent) => void;
  /** Start from the session's first `from` messages instead of all of them (edit and re-run a message). */
  from?: number;
  /** Filled in with the turn's counts. */
  stats?: agent.TurnStats;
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
  const base = hooks.from === undefined ? session.messages : session.messages.slice(0, hooks.from);
  const messages: Message[] = [...base];
  const profile = profileName(args, session);
  const save = () => saveSession(args.sessionsDir, session, model, authMode, messages, effort, profile);
  const label = userInput ?? String([...messages].reverse().find((message) => message.content)?.content ?? "");
  const saved = checkpointProfile(args, session, `before: ${label.split(/\s+/).join(" ").slice(0, 60)}`);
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
      delegates: {
        config: (name) => sessionAgentConfig(args, session, name),
      },
      onGraphChange: hooks.onGraphChange,
      contextWarn: contextWarn(args, session),
      signal,
      stats: hooks.stats,
    });
  } catch (error) {
    reportProfileChanges(saved, hooks);
    if (JSON.stringify(messages) !== JSON.stringify(base)) {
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

/** Run an incremental DAG build using the active session's model, effort, profile, and delegates. */
export async function runSessionGraphBuild(
  args: Args,
  session: Session,
  credentials: oauth.Credentials | null,
  options: graph.BuildGraphOptions & { cwd?: string; stats?: agent.TurnStats } = {},
): Promise<graph.BuildReport> {
  const cwd = options.cwd ?? process.cwd();
  const g = graph.loadGraph(cwd);
  if (!g) throw new Error(`No architecture graph found at ${graph.GRAPH_FILE}. Ask hollow to design one first.`);
  const authMode = authModeOf(credentials);
  const model = sessionModel(args, authMode, session);
  const effort = sessionEffort(args, session);
  const subagent = sessionSubagentConfig(args, session);
  const system = await loadSystemPrompt(args, session, undefined, { cwd });
  const refresh = makeRefresh(args, session, cwd);
  const turnOptions: agent.TurnOptions = {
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
    delegates: {
      config: (name) => sessionAgentConfig(args, session, name),
    },
    contextWarn: contextWarn(args, session),
    signal: options.signal,
    cwd,
    stats: options.stats,
  };
  const executeNode = agent.makeGraphNodeExecutor(system, turnOptions);
  return graph.buildGraph(g, cwd, executeNode, {
    ...options,
    confirm: options.confirm ?? args.confirm,
    concurrency: options.concurrency ?? Math.max(1, args.concurrency || 2),
  });
}

/** Run an autonomous Autopilot mission and save its final deliverable into the active session. */
export async function runSessionMission(
  args: Args,
  session: Session,
  credentials: oauth.Credentials | null,
  goal: string,
  options: {
    cwd?: string;
    maxRounds?: number;
    reviewer?: "auto" | "hollow" | "claude" | "agy";
    signal?: AbortSignal;
    onUpdate?: (state: mission.MissionState) => void;
    onGraphChange?: (g: graph.Graph, event?: graph.GraphEvent) => void;
  } = {},
): Promise<mission.MissionState> {
  const cwd = options.cwd ?? process.cwd();
  const authMode = authModeOf(credentials);
  const model = sessionModel(args, authMode, session);
  const effort = sessionEffort(args, session);
  const profile = profileName(args, session);
  const subagent = sessionSubagentConfig(args, session);
  const system = await loadSystemPrompt(args, session, undefined, { cwd });
  const refresh = makeRefresh(args, session, cwd);
  const turnOptions: agent.TurnOptions = {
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
    delegates: {
      config: (name) => sessionAgentConfig(args, session, name),
    },
    contextWarn: contextWarn(args, session),
    signal: options.signal,
    cwd,
    stats: agent.newStats(),
  };

  let state: mission.MissionState | null = null;
  try {
    state = await mission.runMission(goal, {
      turnOptions,
      system,
      cwd,
      maxRounds: options.maxRounds ?? args.maxRounds,
      reviewer: options.reviewer ?? args.reviewer,
      profileConfig: profileConfig(args, session),
      signal: options.signal,
      onUpdate: options.onUpdate,
      onGraphChange: options.onGraphChange,
    });
    const nextMessages: Message[] = [
      ...session.messages,
      { role: "user", content: `[autopilot] ${goal.trim()}` },
      { role: "assistant", content: state.final_report },
    ];
    await saveSession(args.sessionsDir, session, model, authMode, nextMessages, effort, profile);
    return state;
  } catch (error) {
    if (state) {
      const nextMessages: Message[] = [
        ...session.messages,
        { role: "user", content: `[autopilot] ${goal.trim()}` },
        { role: "assistant", content: state.final_report },
      ];
      await saveSession(args.sessionsDir, session, model, authMode, nextMessages, effort, profile);
    }
    throw error;
  }
}
