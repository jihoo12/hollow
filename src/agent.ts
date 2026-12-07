/** The agent loop: call the model, run requested tools, repeat. */

import { isInterrupt } from "./abort.ts";
import * as context from "./context.ts";
import * as llm from "./llm.ts";
import * as oauth from "./oauth.ts";
import * as tools from "./tools.ts";
import type { Handlers, Message, ToolSpec } from "./types.ts";
import { errorText } from "./types.ts";
import * as ui from "./ui.ts";

export const DEFAULT_CONTEXT_WARN = 100_000;
export const INTERRUPTED_OUTPUT = "[not run: the turn was interrupted]";

export type Refresh = () => Promise<{ system: string; specs: ToolSpec[]; handlers: Handlers }>;

/** The model clients the loop calls. Tests replace them with fakes. */
export const providers = {
  chat: llm.callLlm,
  responses: oauth.callResponses,
};

/**
 * The conversation as the model receives it. In a group chat, another agent's reply is shown as a user
 * message "[name]: text" (the model didn't write it), and display-only fields are left out.
 */
export function modelView(messages: Message[]): Message[] {
  return messages.map((message) => {
    const { speaker, activity: _activity, ...rest } = message;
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
  messages.push({ role: "assistant", content: `[hollow: turn stopped early: ${stopReason(error)}]` });
}

export function contextFooter(messages: Message[], inputTokens: number | undefined, warn: number): string {
  const tokens = Math.max(inputTokens ?? 0, context.estimateTokens(messages));
  if (warn <= 0 || tokens < warn) return "";
  return (
    `\n[hollow: context is ~${tokens.toLocaleString("en-US")} tokens. Prune what you no longer need with the ` +
    "context tool (list, then set/replace).]"
  );
}

export const TASK_SPEC: ToolSpec = {
  type: "function",
  function: {
    name: "task",
    description:
      "Hand a self-contained job to a sub-agent that starts with a fresh, empty context. It has your tools " +
      "(except task) and works in the same folder; only its final report comes back, so its searching and reading " +
      "don't fill your context. It sees nothing of this conversation: describe the job completely (goal, where to " +
      "look, what to report). Good for broad searches, answering a question about a codebase, or a well-specified change.",
    parameters: {
      type: "object",
      properties: { prompt: { type: "string", description: "The complete job description." } },
      required: ["prompt"],
    },
  },
};

export const SUBAGENT_NOTE =
  "\n\n[hollow] You are a sub-agent doing one job for another agent. Your final message is all it will see: " +
  "make it a complete, concise report (what you found or did, with file paths and evidence). You cannot ask it questions.";

/** Counts a turn adds up as it runs (shared with its sub-agents). */
export interface TurnStats {
  steps: number;
  toolCalls: number;
  inputTokens: number;
}

export function newStats(): TurnStats {
  return { steps: 0, toolCalls: 0, inputTokens: 0 };
}

/** A sub-agent's output: its tool calls are shown (marked as the task's), its own text is not. */
export class TaskFrontend implements ui.Frontend {
  parent: ui.Frontend;

  constructor(parent: ui.Frontend) {
    this.parent = parent;
  }

  text(): void {}
  textEnd(): void {}
  message(): void {}
  toolCall(name: string, detail: string): void {
    this.parent.toolCall(`task › ${name}`, detail);
  }
  confirm(signal?: AbortSignal): Promise<boolean> {
    return this.parent.confirm(signal);
  }
  toolResult(name: string, result: string): void {
    this.parent.toolResult(`task › ${name}`, result);
  }
  notice(text: string): void {
    this.parent.notice(`task: ${text}`);
  }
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

export function recoveryPrompt(messages: Message[]): string {
  return (
    `[hollow] Your conversation no longer fits the model's context window, so the last request failed. You see ` +
    "only this index of it. Use the context tool now to make it much smaller (aim for under half): cut large tool " +
    "outputs down to their point (set) and fold finished stretches into short notes (replace). Keep the user's " +
    "requests, decisions, facts you still need and open threads; the newest messages matter most. Every message " +
    "except 0 can be edited now. When you are done, reply with one line saying what you cut, and the turn will go on.\n\n" +
    context.describe(messages)
  );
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
  const view: Message[] = [{ role: "user", content: recoveryPrompt(messages) }];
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
}

/** Run a sub-agent for the task tool and return its report. Interrupts propagate; other failures are reported. */
async function runTask(prompt: string, system: string, options: TurnOptions): Promise<string> {
  if (!prompt.trim()) return "[error] 'prompt' must describe the job";
  const messages: Message[] = buildInitialMessages(system ? system + SUBAGENT_NOTE : SUBAGENT_NOTE.trim());
  const start = messages.length;
  const parent = options.refresh;
  const refresh: Refresh | undefined = parent && (async () => {
    const loaded = await parent();
    return { ...loaded, system: loaded.system ? loaded.system + SUBAGENT_NOTE : "" };
  });
  try {
    await ui.use(new TaskFrontend(ui.current()), () => runTurn(messages, prompt, { ...options, refresh, depth: 1 }));
  } catch (error) {
    if (isInterrupt(error)) throw error;
    const kept = messages.at(-1)?.content?.startsWith("[hollow: turn stopped early") ? messages.slice(0, -1) : messages;
    const partial = taskReport(kept, start);
    return `[task stopped early: ${stopReason(error)}]` + (partial ? `\nIts last words:\n${partial}` : "");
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
  const { maxSteps = 20, timeout = 30, confirm = false, credentials = null, effort = null, refresh, signal } = options;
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
    if (userInput !== null) messages.push({ role: "user", content: userInput }); // null: answer what's there (a hand-off)
    for (let step = 0; step < maxSteps; step++) {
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
      if (depth === 0) {
        const system = messages[0]?.role === "system" ? String(messages[0].content ?? "") : "";
        stepHandlers.task = (args) => runTask(String(args.prompt ?? ""), system, options);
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
        messages.push({ role: "tool", tool_call_id: call.id, content: output });
      }
      const footer = contextFooter(messages, msg.usage?.input_tokens, contextWarn);
      if (footer) {
        const last = messages[messages.length - 1];
        messages[messages.length - 1] = { ...last, content: (last.content ?? "") + footer };
      }
    }
    throw new Error(`stopped after max_steps=${maxSteps}`);
  } catch (error) {
    if (progressed) closeInterruptedTurn(messages, error);
    else messages.splice(startLen);
    throw error;
  }
}
