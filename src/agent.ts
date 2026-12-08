/** The agent loop: call the model, run requested tools, repeat. */

import { isInterrupt } from "./abort.ts";
import * as context from "./context.ts";
import { isExternalAgent, runDelegateTask, type AgentConfig, type ExternalAgent } from "./delegates.ts";
import * as llm from "./llm.ts";
import * as oauth from "./oauth.ts";
import type { PromptFn } from "./profiles.ts";
import * as tools from "./tools.ts";
import type { Handlers, Message, ToolArgs, ToolSpec } from "./types.ts";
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

export type Refresh = () => Promise<{ system: string; specs: ToolSpec[]; handlers: Handlers }>;

/** The model clients the loop calls. Tests replace them with fakes. */
export const providers = {
  chat: llm.callLlm,
  responses: oauth.callResponses,
};

/**
 * The conversation as the model receives it, with display-only fields stripped.
 * Legacy group-chat messages with another speaker are still mapped cleanly if resumed from disk.
 */
export function modelView(messages: Message[]): Message[] {
  return messages.map((message) => {
    const { speaker, activity: _activity, subagent: _subagent, draft: _draft, ...rest } = message;
    if (speaker && speaker !== "hollow") return { role: "user", content: `[${speaker}]: ${message.content ?? ""}` };
    return rest;
  });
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

export const TASK_SPEC: ToolSpec = {
  type: "function",
  function: {
    name: "task",
    description:
      "Delegate a self-contained job to a sub-agent that starts with a fresh, empty context and works in the " +
      "same folder; only its final report comes back so its searching and reading don't fill your context. " +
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
}

export function newStats(): TurnStats {
  return { steps: 0, toolCalls: 0, inputTokens: 0 };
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
  const view: Message[] = [{ role: "user", content: recoveryPrompt(messages, options.prompt) }];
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
      options.stats.inputTokens += reply.usage?.input_tokens ?? 0;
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

export interface TurnOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxSteps?: number;
  timeout?: number;
  confirm?: boolean;
  credentials?: oauth.Credentials | null;
  effort?: string | null;
  refresh?: Refresh;
  contextWarn?: number;
  signal?: AbortSignal;
  /** Where bash commands and tools run (default: the process's working folder). */
  cwd?: string;
  /** Filled in as the turn runs. */
  stats?: TurnStats;
  /** 0 for the user's turn, 1 inside a task (which can't start another). */
  depth?: number;
  /** The profile's prompts/<name>.md (subagent, delegate, recovery, context-warn, max-steps). */
  prompt?: PromptFn;
  /** External coding agents (claude, agy) that the task tool may delegate to. */
  delegates?: DelegateAccess;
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
    const note = (options.prompt ?? noPrompts)("delegate", {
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

  const baseNote = (options.prompt ?? noPrompts)("subagent");
  const readonlyNote = readonly ? "Read-only task: do not modify files; inspect and report only." : "";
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
    await ui.use(view, () => runTurn(messages, prompt, { ...options, refresh, depth: 1 }));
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
  const request: Send = (raw, specs, onText) => {
    const history = modelView(raw);
    return credentials
      ? providers.responses(history, { credentials, model: options.model, tools: specs, effort, onText, signal })
      : providers.chat(history, {
          baseUrl: options.baseUrl, apiKey: options.apiKey, model: options.model, tools: specs, effort, onText, signal,
        });
  };
  const startLen = messages.length;
  let stepTools: ToolSpec[] = tools.TOOLS;
  let handlers: Handlers = {};
  let progressed = false;
  let recoveries = 0;
  const out = ui.current();

  try {
    if (userInput !== null) messages.push({ role: "user", content: userInput });
    for (let step = 0; maxSteps <= 0 || step < maxSteps; step++) {
      if (refresh) {
        const loaded = await refresh();
        stepTools = loaded.specs;
        handlers = loaded.handlers;
        if (loaded.system && messages.length && messages[0].role === "system") {
          messages[0] = { role: "system", content: loaded.system };
        }
      }
      const stepHandlers: Handlers = { ...handlers, context: context.makeHandler(messages) };
      const builtins: ToolSpec[] = [context.SPEC];
      let taskLog = null as Message[] | null; // set by a task call, kept on its tool message
      if (depth === 0) {
        const system = messages[0]?.role === "system" ? String(messages[0].content ?? "") : "";
        stepHandlers.task = (args) => runTask(args, system, options, (log) => void (taskLog = log));
        builtins.push(TASK_SPEC);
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
        await recoverContext(messages, request, options);
        progressed = true; // the history changed: keep it even if the turn stops later
        step--; // the pruning doesn't count as a step: ask again
        continue;
      } finally {
        if (streamed) out.textEnd();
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
        stats.inputTokens += msg.usage?.input_tokens ?? 0;
      }

      if (msg.content && !streamed) out.message(msg.content);
      if (!toolCalls.length) return;

      for (const call of toolCalls) {
        const fn = call.function ?? { name: "", arguments: "" };
        const output = await tools.executeTool(fn.name ?? "", fn.arguments ?? "", {
          timeout, confirm, handlers: stepHandlers, signal, cwd: options.cwd,
        });
        const result: Message = { role: "tool", tool_call_id: call.id, content: output };
        if (taskLog) {
          result.subagent = taskLog;
          taskLog = null;
        }
        messages.push(result);
      }
      const footer = contextFooter(messages, msg.usage?.input_tokens, contextWarn, options.prompt);
      if (footer) {
        const last = messages[messages.length - 1];
        messages[messages.length - 1] = { ...last, content: (last.content ?? "") + footer };
      }
    }
    const summary = progressed ? await wrapUpMaxSteps(messages, request, maxSteps, options) : "";
    throw new MaxStepsReached(maxSteps, summary);
  } catch (error) {
    if (progressed) closeInterruptedTurn(messages, error);
    else messages.splice(startLen);
    throw error;
  }
}
