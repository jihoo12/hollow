/** The agent loop: call the model, run requested tools, repeat. */

import { isInterrupt } from "./abort.ts";
import * as canvasMod from "./canvas.ts";
import * as context from "./context.ts";
import { isExternalAgent, runDelegateTask, type AgentConfig, type ExternalAgent } from "./delegates.ts";
import type { LoadedHook, RecentToolCall } from "./hooks.ts";
import * as llm from "./llm.ts";
import * as oauth from "./oauth.ts";
import type { PromptFn } from "./profiles.ts";
import * as ram from "./ram.ts";
import * as swarmMod from "./swarm.ts";
import * as tools from "./tools.ts";
import type { CacheState, Handlers, Message, RamSlot, TokenUsage, ToolArgs, ToolCall, ToolSpec } from "./types.ts";
import { errorText } from "./types.ts";
import * as ui from "./ui.ts";

export const DEFAULT_CONTEXT_WARN = 100_000;
export const DEFAULT_MAX_STEPS = 0; // 0 = unlimited; set --max-steps or config.json "max_steps" to cap a turn
export const INTERRUPTED_OUTPUT = "[not run: the turn was interrupted]";
const DEFAULT_MAX_STEPS_PROMPT =
  "[hollow] You reached the step limit for this turn. Without calling any tools, briefly report:\n" +
  "- Done: what you completed\n" +
  "- Remaining: what is still unfinished\n" +
  "- Next: the concrete first step if the user continues";

/** Thrown when a turn exhausts its step budget, carrying an optional tool-free wrap-up summary. */
export class MaxStepsReached extends Error {
  maxSteps: number;
  summary: string;
  constructor(maxSteps: number, summary = "") {
    super(`stopped after max_steps=${maxSteps}`);
    this.name = "MaxStepsReached";
    this.maxSteps = maxSteps;
    this.summary = summary;
  }
}

export type Refresh = () => Promise<{ system: string; specs: ToolSpec[]; handlers: Handlers; hooks?: LoadedHook[] }>;

/** The model clients the loop calls. Tests replace them with fakes. */
export const providers = {
  chat: llm.callLlm,
  responses: oauth.callResponses,
};

/**
 * The conversation as the model receives it, with display-only fields stripped and muted blocks excluded.
 * Legacy group-chat messages with another speaker are still mapped cleanly if resumed from disk.
 */
export function modelView(messages: Message[], slots: RamSlot[] = [], cwd: string = process.cwd()): Message[] {
  return ram.composeModelView(messages, slots, cwd).payload;
}

export function buildInitialMessages(systemPrompt: string): Message[] {
  return systemPrompt.trim() ? [{ role: "system", content: systemPrompt }] : [];
}

export function stopReason(error: unknown): string {
  return isInterrupt(error) ? "interrupted by the user" : errorText(error);
}

/** Keep the work done so far, answering any tool calls that never ran so the history stays valid. */
export function closeInterruptedTurn(messages: Message[], error: unknown): void {
  const last = context.frozenFrom(messages);
  if (last < messages.length) {
    const answered = new Set(messages.slice(last + 1).map((message) => message.tool_call_id));
    for (const call of messages[last].tool_calls ?? []) {
      if (!answered.has(call.id)) messages.push({ role: "tool", tool_call_id: call.id, content: INTERRUPTED_OUTPUT });
    }
  }
  const note = `[hollow: turn stopped early: ${stopReason(error)}]`;
  const content = error instanceof MaxStepsReached && error.summary ? `${error.summary}\n\n${note}` : note;
  messages.push({ role: "assistant", content });
}

/** The profile's prompts/context-warn.md, appended to tool output once the context is past the warning size. */
export function contextFooter(
  messages: Message[], inputTokens: number | undefined, warn: number, prompt: PromptFn = noPrompts,
): string {
  const tokens = Math.max(inputTokens ?? 0, context.estimateTokens(messages));
  if (warn <= 0 || tokens < warn) return "";
  const text = prompt("context-warn", { tokens: tokens.toLocaleString("en-US") });
  return text ? `\n${text}` : "";
}

/** No profile: the harness says nothing of its own. */
export const noPrompts: PromptFn = () => "";

const SUBAGENT_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);
/** Built-in read-only tools safe to run concurrently when called together in a step. */
export const PARALLEL_TOOLS = new Set(["read", "search", "web_search", "web_fetch"]);

/** True if this tool call can safely execute concurrently with adjacent parallel-safe calls. */
function isParallelSafe(call: ToolCall): boolean {
  const name = call.function?.name ?? "";
  if (PARALLEL_TOOLS.has(name)) return true;
  if (name === "task") {
    try {
      const parsed = JSON.parse(call.function?.arguments ?? "{}");
      return Boolean(parsed && typeof parsed === "object" && (parsed as Record<string, unknown>).readonly === true);
    } catch {
      return false;
    }
  }
  return false;
}

export const TASK_SPEC: ToolSpec = {
  type: "function",
  function: {
    name: "task",
    description:
      "Delegate a self-contained job to a sub-agent that starts with a fresh, empty context and works in the " +
      "same folder; only its final report comes back so its searching and reading don't fill your context. " +
      "Multiple independent task calls in one step run in parallel. " +
      "It sees nothing of this conversation: describe the job completely (goal, relevant files, constraints, " +
      "and what to report). Defaults to 'hollow' (your own model and tools), or choose 'claude' / 'agy' to " +
      "delegate to an external coding agent when an independent perspective, review, or heavy sub-task helps.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The complete, self-contained job description." },
        agent: {
          type: "string",
          enum: ["hollow", "claude", "agy"],
          description: "Which agent runs this task (default: 'hollow').",
        },
        readonly: {
          type: "boolean",
          description: "If true, run in read-only/plan mode without editing files (ideal for reviews or research).",
        },
        effort: {
          type: "string",
          enum: ["none", "low", "medium", "high", "xhigh", "max"],
          description:
            "Reasoning effort for a 'hollow' sub-agent (e.g. 'low' for search/summary, 'high'/'xhigh' for deep analysis). " +
            "Defaults to profile subagent config or your current effort.",
        },
      },
      required: ["prompt"],
    },
  },
};

/** Counts a turn adds up as it runs (shared with its sub-agents). */
export interface TurnStats {
  steps: number;
  toolCalls: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

export function newStats(): TurnStats {
  return { steps: 0, toolCalls: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0 };
}

function addUsage(stats: TurnStats | undefined, usage: TokenUsage | undefined): void {
  if (!stats || !usage) return;
  stats.inputTokens += usage.input_tokens ?? 0;
  stats.cachedTokens += usage.cached_tokens ?? 0;
  stats.outputTokens += usage.output_tokens ?? 0;
  stats.reasoningTokens += usage.reasoning_tokens ?? 0;
}

/** The text a finished sub-agent leaves: its last words, or what it said before it was stopped. */
function taskReport(messages: Message[], from: number): string {
  const said = messages.slice(from).filter((message) => message.role === "assistant" && message.content);
  return said.length ? String(said[said.length - 1].content) : "";
}

/** True if the request failed because the conversation no longer fits the model's context window. */
export function isContextOverflow(error: unknown): boolean {
  return /context_length_exceeded|maximum context length|context window|context length|too many tokens|prompt is too long|input is too long|exceeds the (model's )?context/i.test(
    errorText(error),
  );
}

export const MAX_RECOVERIES = 2; // per turn
const RECOVERY_STEPS = 8;

/** The profile's prompts/recovery.md with the conversation's index, or the index alone. */
export function recoveryPrompt(messages: Message[], prompt: PromptFn = noPrompts): string {
  const index = context.describe(messages);
  return prompt("recovery", { index }) || index;
}

type Send = (history: Message[], specs: ToolSpec[], onText: (text: string) => void) => Promise<Message>;

/**
 * The context overflowed: show the model only an index of its conversation and let it prune with the context
 * tool (every message but the system prompt is editable now), then go on. Throws if nothing got smaller.
 */
async function recoverContext(messages: Message[], send: Send, options: TurnOptions): Promise<void> {
  const out = ui.current();
  const before = context.estimateTokens(messages);
  out.notice(`the conversation (~${before.toLocaleString("en-US")} tokens) no longer fits the model; asking it to prune`);
  const handlers: Handlers = { context: context.makeHandler(messages, true) };
  const view: Message[] = [{ role: "user", content: recoveryPrompt(messages, options.disablePrompts ? noPrompts : options.prompt) }];
  if (messages[0]?.role === "system") view.unshift(messages[0]);
  for (let step = 0; step < RECOVERY_STEPS; step++) {
    const reply = await send(view, [context.SPEC], () => {});
    const assistant: Message = { role: "assistant", content: reply.content ?? null };
    if (reply.tool_calls?.length) assistant.tool_calls = reply.tool_calls;
    if (reply.reasoning_items?.length) assistant.reasoning_items = reply.reasoning_items;
    view.push(assistant);
    if (!reply.tool_calls?.length) break;
    for (const call of reply.tool_calls) {
      const name = call.function?.name ?? "";
      const output = name === "context"
        ? await tools.executeTool(name, call.function?.arguments ?? "", { timeout: 5, confirm: false, handlers, signal: options.signal })
        : "[error] only the context tool is available while the context is pruned";
      view.push({ role: "tool", tool_call_id: call.id, content: output });
    }
  }
  const after = context.estimateTokens(messages);
  if (after >= before) throw new Error("the conversation is too long for the model and nothing was pruned");
  out.notice(`context pruned: ~${before.toLocaleString("en-US")} -> ~${after.toLocaleString("en-US")} tokens`);
}

async function wrapUpMaxSteps(messages: Message[], send: Send, maxSteps: number, options: TurnOptions): Promise<string> {
  if (options.disablePrompts) return "";
  const promptText = (options.prompt ?? noPrompts)("max-steps", { max_steps: String(maxSteps) }) || DEFAULT_MAX_STEPS_PROMPT;
  const view: Message[] = [...messages, { role: "user", content: promptText }];
  const out = ui.current();
  let streamed = false;
  try {
    const reply = await send(view, [], (text) => {
      streamed = true;
      out.text(text);
    });
    const text = String(reply.content ?? "").trim();
    if (text && !streamed) out.message(text);
    if (options.stats) {
      options.stats.steps++;
      addUsage(options.stats, reply.usage);
    }
    return text;
  } catch (error) {
    if (isInterrupt(error)) throw error;
    return "";
  } finally {
    if (streamed) out.textEnd();
  }
}

export interface DelegateAccess {
  config: (name: ExternalAgent) => AgentConfig;
}

export interface RamTurnAccess {
  slots: RamSlot[];
  getCacheState?: () => CacheState | null | undefined;
  onCacheUpdate?: (state: CacheState) => void;
  onRamChange?: () => void;
}

export interface CanvasTurnAccess {
  canvas: canvasMod.Canvas;
  journalFile?: string;
  seenBatches?: Set<string>;
  onApplied?: (event: canvasMod.CanvasAppliedEvent) => void;
  mountToRam?: (ids: string[], depth: number, title?: string, pinned?: boolean) => string;
  unmountFromRam?: (id: string) => string;
}

export interface SwarmTurnAccess {
  state: swarmMod.SwarmState;
  onSwarmChange?: (state: swarmMod.SwarmState) => void;
  canvasBridge?: (worker: swarmMod.SwarmWorker) => { url: string; token: string; revoke: () => void } | null;
  onRuntimeReady?: (runtime: swarmMod.SwarmRuntime | null) => void;
}

export interface TurnOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxSteps?: number;
  timeout?: number;
  confirm?: boolean;
  credentials?: oauth.Credentials | null;
  effort?: string | null;
  /** Sticky prompt cache key (e.g. session ID) for Responses API cache routing. */
  promptCacheKey?: string | null;
  /** Default model/effort for hollow sub-agents spawned by task (falls back to parent's). */
  subagentModel?: string | null;
  subagentEffort?: string | null;
  refresh?: Refresh;
  contextWarn?: number;
  signal?: AbortSignal;
  /** Where bash commands and tools run (default: the process's working folder). */
  cwd?: string;
  /** Filled in as the turn runs. */
  stats?: TurnStats;
  /** 0 for the user's turn, 1 inside a task or swarm worker (which can't start another). */
  depth?: number;
  /** The profile's prompts/<name>.md (subagent, delegate, recovery, context-warn, max-steps). */
  prompt?: PromptFn;
  /** Disable all harness-injected prompts (max-steps wrap-up, readonly note, delegate/subagent/swarm notes). */
  disablePrompts?: boolean;
  /** External coding agents (claude, agy) that the task/swarm tools may delegate to. */
  delegates?: DelegateAccess;
  /** Shared Live Working Memory (RAM) slots and cache-prefix tracking. */
  ram?: RamTurnAccess;
  /** Shared Research Canvas state and callbacks. */
  canvas?: CanvasTurnAccess;
  /** Research Swarm state and live runtime hooks. */
  swarm?: SwarmTurnAccess;
  /** Additional tools injected for swarm workers (e.g. scoped canvas + board). */
  extraTools?: { specs: ToolSpec[]; handlers: Handlers };
  /** Pending steering inbox messages drained between steps for swarm workers. */
  drainInbox?: () => swarmMod.SwarmInboxMessage[];
  /** Optional activity callback for swarm worker progress telemetry. */
  onStepActivity?: (text: string) => void;
}

/** What a sub-agent did, kept on the task's tool message for display: no opaque or model-only fields. */
export function subagentLog(messages: Message[]): Message[] {
  return messages.map((message) => {
    const { reasoning_items: _reasoning, usage: _usage, ...rest } = message;
    return rest;
  });
}

/**
 * Run a sub-agent for the task tool (hollow itself, or an external delegate claude/agy) and return its report.
 * The user watches it through ui.subagent(); what it did is handed to keep(). Interrupts propagate; other
 * failures are reported back to hollow so it can adapt.
 */
async function runTask(
  args: ToolArgs, system: string, options: TurnOptions, keep: (log: Message[]) => void,
): Promise<string> {
  const prompt = typeof args.prompt === "string" ? args.prompt : "";
  if (!prompt.trim()) return "[error] 'prompt' must describe the job";
  const target = typeof args.agent === "string" && args.agent.trim() ? args.agent.trim().toLowerCase() : "hollow";
  const readonly = Boolean(args.readonly);

  if (target !== "hollow") {
    if (!isExternalAgent(target)) {
      return `[error] unknown agent '${target}'. Choose 'hollow', 'claude', or 'agy'.`;
    }
    const config: AgentConfig = options.delegates?.config(target) ?? { command: target, model: null, args: [] };
    const note = options.disablePrompts
      ? ""
      : (options.prompt ?? noPrompts)("delegate", {
          name: target,
          mode: readonly ? "read-only (do not modify files)" : "read-write",
        });
    return runDelegateTask(target, prompt, {
      config,
      cwd: options.cwd ?? process.cwd(),
      readonly,
      note,
      signal: options.signal,
      keep,
    });
  }

  const rawEffort = typeof args.effort === "string" ? args.effort.trim().toLowerCase() : "";
  if (rawEffort && !SUBAGENT_EFFORTS.has(rawEffort)) {
    return `[error] invalid effort '${args.effort}'. Choose one of: ${[...SUBAGENT_EFFORTS].join(", ")}.`;
  }
  const subModel = options.subagentModel || options.model;
  const subEffort = rawEffort || options.subagentEffort || options.effort || null;
  const subCacheKey = options.promptCacheKey ? `${options.promptCacheKey}:sub` : null;

  const baseNote = options.disablePrompts ? "" : (options.prompt ?? noPrompts)("subagent");
  const readonlyNote = !options.disablePrompts && readonly ? "Read-only task: do not modify files; inspect and report only." : "";
  const note = [baseNote, readonlyNote].filter(Boolean).join("\n\n");
  const withNote = (text: string) => [text, note].filter(Boolean).join("\n\n");
  const messages: Message[] = buildInitialMessages(withNote(system));
  const start = messages.length;
  const parent = options.refresh;
  const refresh: Refresh | undefined = parent && (async () => {
    const loaded = await parent();
    if (!readonly) return { ...loaded, system: loaded.system ? withNote(loaded.system) : "" };
    const specs = loaded.specs.filter((spec) => spec.function.name !== "write" && spec.function.name !== "edit");
    const handlers = Object.fromEntries(Object.entries(loaded.handlers).filter(([name]) => name !== "write" && name !== "edit"));
    return { system: loaded.system ? withNote(loaded.system) : "", specs, handlers };
  });
  const title = readonly ? `readonly: ${prompt}` : prompt;
  const view = ui.subagent(ui.current(), title);
  try {
    await ui.use(view, () =>
      runTurn(messages, prompt, {
        ...options,
        model: subModel,
        effort: subEffort,
        promptCacheKey: subCacheKey,
        refresh,
        ram: undefined,
        depth: 1,
      }),
    );
  } catch (error) {
    if (isInterrupt(error)) throw error;
    const summary = error instanceof MaxStepsReached && error.summary ? error.summary : "";
    const kept = messages.at(-1)?.content?.startsWith("[hollow: turn stopped early") ? messages.slice(0, -1) : messages;
    const partial = summary || taskReport(kept, start);
    return `[task stopped early: ${stopReason(error)}]` + (partial ? `\nIts last words:\n${partial}` : "");
  } finally {
    view.close();
    keep(subagentLog(messages.slice(start + 1))); // after the prompt, which the task call shows
  }
  return taskReport(messages, start) || "[the task finished without a report]";
}

/**
 * Run one user turn, mutating messages. A null userInput answers the conversation as it stands.
 *
 * On failure before the model answered, messages are restored. After that, the work done so far is kept
 * (with the turn marked as stopped) and the error is re-thrown, so callers may still save it.
 */
export async function runTurn(messages: Message[], userInput: string | null, options: TurnOptions): Promise<void> {
  const { maxSteps = DEFAULT_MAX_STEPS, timeout = 30, confirm = false, credentials = null, effort = null, refresh, signal } = options;
  const depth = options.depth ?? 0;
  const stats = options.stats;
  const contextWarn = options.contextWarn ?? DEFAULT_CONTEXT_WARN;
  const cwd = options.cwd ?? process.cwd();
  const ramAccess = depth === 0 ? options.ram : undefined;
  const ramToolCtx: context.RamToolContext | undefined = ramAccess
    ? {
        slots: ramAccess.slots,
        getCacheState: ramAccess.getCacheState,
        cwd,
        onChange: ramAccess.onRamChange,
      }
    : undefined;
  let lastSentHashes: string[] | null = null;
  const rawSend: Send = (raw, specs, onText) => {
    const history = modelView(raw);
    return credentials
      ? providers.responses(history, {
          credentials, model: options.model, tools: specs, effort, promptCacheKey: options.promptCacheKey, onText, signal,
        })
      : providers.chat(history, {
          baseUrl: options.baseUrl, apiKey: options.apiKey, model: options.model, tools: specs, effort, onText, signal,
        });
  };
  const request: Send = (raw, specs, onText) => {
    const composed = ram.composeModelView(raw, ramAccess?.slots ?? [], cwd, false, depth === 0 ? options.canvas?.canvas : undefined);
    lastSentHashes = composed.hashes;
    const history = composed.payload;
    return credentials
      ? providers.responses(history, {
          credentials, model: options.model, tools: specs, effort, promptCacheKey: options.promptCacheKey, onText, signal,
        })
      : providers.chat(history, {
          baseUrl: options.baseUrl, apiKey: options.apiKey, model: options.model, tools: specs, effort, onText, signal,
        });
  };
  let startLen = messages.length;
  let stepTools: ToolSpec[] = tools.TOOLS;
  let handlers: Handlers = {};
  let stepHooks: LoadedHook[] = [];
  const recentCalls: RecentToolCall[] = [];
  let progressed = false;
  let recoveries = 0;
  const out = ui.current();

  const canvasAccess = depth === 0 ? options.canvas : undefined;
  const swarmAccess = depth === 0 ? options.swarm : undefined;
  let swarmRuntime: swarmMod.SwarmRuntime | null = null;
  if (swarmAccess && canvasAccess) {
    swarmRuntime = new swarmMod.SwarmRuntime({
      state: swarmAccess.state,
      canvas: canvasAccess.canvas,
      cwd,
      journalFile: canvasAccess.journalFile,
      seenBatches: canvasAccess.seenBatches,
      parentSignal: signal,
      delegateConfig: (name) => options.delegates?.config(name) ?? { command: name, model: null, args: [] },
      disablePrompts: options.disablePrompts,
      delegatePromptNote: (name, ro) =>
        options.disablePrompts
          ? ""
          : (options.prompt ?? noPrompts)("delegate", {
              name,
              mode: ro ? "read-only (do not modify files)" : "read-write",
            }),
      onCanvasApplied: canvasAccess.onApplied,
      onSwarmChange: swarmAccess.onSwarmChange,
      canvasBridge: swarmAccess.canvasBridge,
      runHollowWorker: async (wArgs) => {
        const baseSystem = messages[0]?.role === "system" ? String(messages[0].content ?? "") : "";
        const withWorkerNote = (text: string) => [text, wArgs.systemNote].filter(Boolean).join("\n\n");
        const wMessages: Message[] = buildInitialMessages(withWorkerNote(baseSystem));
        const wStart = wMessages.length;
        const parentRefresh = options.refresh;
        const wRefresh: Refresh | undefined = parentRefresh && (async () => {
          const loaded = await parentRefresh();
          if (!wArgs.worker.readonly) return { ...loaded, system: loaded.system ? withWorkerNote(loaded.system) : "" };
          const specs = loaded.specs.filter((spec) => spec.function.name !== "write" && spec.function.name !== "edit");
          const filtered = Object.fromEntries(
            Object.entries(loaded.handlers).filter(([name]) => name !== "write" && name !== "edit"),
          );
          return { system: loaded.system ? withWorkerNote(loaded.system) : "", specs, handlers: filtered };
        });
        const wStats = newStats();
        const wModel = options.subagentModel || options.model;
        const wEffort = wArgs.worker.effort || options.subagentEffort || options.effort || null;
        const view = ui.subagent(ui.current(), `swarm:${wArgs.worker.id} (${wArgs.worker.role})`);
        try {
          await ui.use(view, () =>
            runTurn(wMessages, wArgs.prompt, {
              ...options,
              model: wModel,
              effort: wEffort,
              promptCacheKey: options.promptCacheKey ? `${options.promptCacheKey}:swarm:${wArgs.worker.id}` : null,
              refresh: wRefresh,
              signal: wArgs.signal,
              stats: wStats,
              ram: undefined,
              canvas: undefined,
              swarm: undefined,
              depth: 1,
              extraTools: {
                specs: [canvasMod.SPEC, swarmMod.BOARD_SPEC],
                handlers: { canvas: wArgs.canvasHandler, board: wArgs.boardHandler },
              },
              drainInbox: wArgs.drainInbox,
              onStepActivity: wArgs.onActivity,
            }),
          );
        } finally {
          view.close();
          if (stats) {
            stats.steps += wStats.steps;
            stats.toolCalls += wStats.toolCalls;
            stats.inputTokens += wStats.inputTokens;
            stats.cachedTokens += wStats.cachedTokens;
            stats.outputTokens += wStats.outputTokens;
            stats.reasoningTokens += wStats.reasoningTokens;
          }
        }
        return {
          report: taskReport(wMessages, wStart) || "(worker finished without a final report)",
          stats: {
            steps: wStats.steps,
            toolCalls: wStats.toolCalls,
            inputTokens: wStats.inputTokens,
            outputTokens: wStats.outputTokens,
          },
        };
      },
    });
    swarmAccess.onRuntimeReady?.(swarmRuntime);
  }

  try {
    if (userInput !== null) messages.push({ role: "user", content: userInput });
    for (let step = 0; maxSteps <= 0 || step < maxSteps; step++) {
      if (options.drainInbox) {
        const incoming = options.drainInbox();
        if (incoming.length) {
          const text = incoming
            .map((m) => `[hollow: live steering from ${m.from}]: ${m.text}`)
            .join("\n");
          messages.push({ role: "user", content: text });
        }
      }
      if (refresh) {
        const loaded = await refresh();
        stepTools = loaded.specs;
        handlers = loaded.handlers;
        stepHooks = loaded.hooks ?? [];
        if (loaded.system) {
          if (messages.length && messages[0].role === "system") messages[0] = { role: "system", content: loaded.system };
        } else if (messages.length && messages[0].role === "system") {
          messages.shift();
          if (!progressed && startLen > 0) startLen--;
        }
      }
      const stepHandlers: Handlers = {
        ...handlers,
        context: context.makeHandler(messages, false, ramToolCtx),
        ...(options.extraTools?.handlers ?? {}),
      };
      const builtins: ToolSpec[] = [context.SPEC, ...(options.extraTools?.specs ?? [])];
      const system = messages[0]?.role === "system" ? String(messages[0].content ?? "") : "";
      if (depth === 0) builtins.push(TASK_SPEC);
      if (canvasAccess) {
        builtins.push(canvasMod.SPEC);
        stepHandlers.canvas = canvasMod.makeHandler({
          canvas: canvasAccess.canvas,
          author: { id: "lead", kind: "lead" },
          cwd,
          journalFile: canvasAccess.journalFile,
          seenBatches: canvasAccess.seenBatches,
          onApplied: canvasAccess.onApplied,
          mountToRam: canvasAccess.mountToRam,
          unmountFromRam: canvasAccess.unmountFromRam,
        });
      }
      if (swarmRuntime && canvasAccess) {
        builtins.push(swarmMod.SWARM_SPEC);
        stepHandlers.swarm = swarmMod.makeSwarmHandler(swarmRuntime, canvasAccess.canvas);
      }
      let streamed = false;
      let msg: Message;
      try {
        msg = await request(messages, [...stepTools, ...builtins], (text) => {
          streamed = true;
          out.text(text);
        });
      } catch (error) {
        if (streamed || !isContextOverflow(error) || recoveries >= MAX_RECOVERIES) throw error;
        recoveries++;
        await recoverContext(messages, rawSend, options);
        progressed = true; // the history changed: keep it even if the turn stops later
        step--; // the pruning doesn't count as a step: ask again
        continue;
      } finally {
        if (streamed) out.textEnd();
      }
      if (ramAccess && lastSentHashes) {
        ramAccess.onCacheUpdate?.(ram.recordCacheState(lastSentHashes, msg.usage));
      }
      const assistant: Message = { role: "assistant", content: msg.content ?? null };
      const toolCalls = msg.tool_calls ?? [];
      if (toolCalls.length) assistant.tool_calls = toolCalls;
      if (credentials && msg.reasoning_items?.length) assistant.reasoning_items = msg.reasoning_items;
      messages.push(assistant);
      progressed = true;
      if (stats) {
        stats.steps++;
        stats.toolCalls += toolCalls.length;
        addUsage(stats, msg.usage);
      }

      if (msg.content && !streamed) out.message(msg.content);
      if (!toolCalls.length) return;

      const runOne = async (call: ToolCall): Promise<Message> => {
        const fn = call.function ?? { name: "", arguments: "" };
        const name = fn.name ?? "";
        options.onStepActivity?.(`calling ${name}…`);
        let callTaskLog: Message[] | null = null;
        const callHandlers: Handlers =
          depth === 0 && name === "task"
            ? { ...stepHandlers, task: (args) => runTask(args, system, options, (log) => void (callTaskLog = log)) }
            : stepHandlers;
        const rawToolArgs = fn.arguments ?? "";
        const output = await tools.executeTool(name, rawToolArgs, {
          timeout, confirm, handlers: callHandlers, hooks: stepHooks, step: step + 1, recentCalls: recentCalls.slice(-20), signal, cwd: options.cwd,
        });
        const cleanArgs = rawToolArgs.replace(/\s+/g, " ").trim();
        recentCalls.push({
          step: step + 1,
          tool: name,
          argsPreview: cleanArgs.length > 120 ? cleanArgs.slice(0, 119) + "…" : cleanArgs,
          error: output.startsWith("[error]") || /\[exit_code=(?!0\])/.test(output),
        });
        if (recentCalls.length > 40) recentCalls.splice(0, recentCalls.length - 40);
        const result: Message = { role: "tool", tool_call_id: call.id, content: output };
        if (callTaskLog) result.subagent = callTaskLog;
        return result;
      };

      // Group consecutive parallel-safe tool calls (read, search, readonly tasks) so they run concurrently,
      // while keeping write-capable tasks, stateful tools, and confirmed calls sequential in exact order.
      for (let i = 0; i < toolCalls.length; ) {
        if (!confirm && isParallelSafe(toolCalls[i])) {
          let end = i + 1;
          while (end < toolCalls.length && isParallelSafe(toolCalls[end])) end++;
          const batch = toolCalls.slice(i, end);
          if (batch.length === 1) {
            messages.push(await runOne(batch[0]));
          } else {
            const settled = await Promise.allSettled(batch.map((call) => runOne(call)));
            let failure: unknown = null;
            for (const outcome of settled) {
              if (outcome.status === "fulfilled") {
                messages.push(outcome.value);
              } else if (failure === null || isInterrupt(outcome.reason)) {
                failure = outcome.reason;
              }
            }
            if (failure !== null) throw failure;
          }
          i = end;
        } else {
          messages.push(await runOne(toolCalls[i]));
          i++;
        }
      }
      const activeView = ramAccess
        ? ram.composeModelView(messages, ramAccess.slots, cwd, false, canvasAccess?.canvas).payload
        : messages;
      const footer = options.disablePrompts ? "" : contextFooter(activeView, msg.usage?.input_tokens, contextWarn, options.prompt);
      if (footer) {
        const last = messages[messages.length - 1];
        messages[messages.length - 1] = { ...last, content: (last.content ?? "") + footer };
      }
    }
    const summary = progressed ? await wrapUpMaxSteps(messages, rawSend, maxSteps, options) : "";
    throw new MaxStepsReached(maxSteps, summary);
  } catch (error) {
    if (progressed) closeInterruptedTurn(messages, error);
    else messages.splice(startLen);
    throw error;
  } finally {
    if (swarmRuntime) {
      if (swarmRuntime.hasRunning()) await swarmRuntime.killAll();
      swarmAccess?.onRuntimeReady?.(null);
    }
  }
}
