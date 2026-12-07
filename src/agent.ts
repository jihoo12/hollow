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
}

/**
 * Run one user turn, mutating messages.
 *
 * On failure before the model answered, messages are restored. After that, the work done so far is kept
 * (with the turn marked as stopped) and the error is re-thrown, so callers may still save it.
 */
export async function runTurn(messages: Message[], userInput: string, options: TurnOptions): Promise<void> {
  const { maxSteps = 20, timeout = 30, confirm = false, credentials = null, effort = null, refresh, signal } = options;
  const contextWarn = options.contextWarn ?? DEFAULT_CONTEXT_WARN;
  const request = (history: Message[], specs: ToolSpec[], onText: (text: string) => void) =>
    credentials
      ? providers.responses(history, { credentials, model: options.model, tools: specs, effort, onText, signal })
      : providers.chat(history, {
          baseUrl: options.baseUrl, apiKey: options.apiKey, model: options.model, tools: specs, effort, onText, signal,
        });
  const startLen = messages.length;
  let stepTools: ToolSpec[] = tools.TOOLS;
  let handlers: Handlers = {};
  let progressed = false;
  const out = ui.current();

  try {
    messages.push({ role: "user", content: userInput });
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
      let streamed = false;
      let msg: Message;
      try {
        msg = await request(messages, [...stepTools, context.SPEC], (text) => {
          streamed = true;
          out.text(text);
        });
      } finally {
        if (streamed) out.textEnd();
      }
      const assistant: Message = { role: "assistant", content: msg.content ?? null };
      const toolCalls = msg.tool_calls ?? [];
      if (toolCalls.length) assistant.tool_calls = toolCalls;
      if (credentials && msg.reasoning_items?.length) assistant.reasoning_items = msg.reasoning_items;
      messages.push(assistant);
      progressed = true;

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
