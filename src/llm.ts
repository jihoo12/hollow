/** OpenAI-compatible Chat Completions client, plus HTTP, streaming and retry helpers shared with oauth. */

import { Interrupted, sleep } from "./abort.ts";
import type { Message, TextCallback, TokenUsage, ToolSpec } from "./types.ts";
import { errorText, isRecord } from "./types.ts";
import * as ui from "./ui.ts";

export const DEFAULT_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_MODEL = "gpt-4o-mini";
export const RETRY_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);
export const MAX_ATTEMPTS = 4;
export const MAX_RETRY_DELAY = 30;
export const IDLE_TIMEOUT_MS = 120_000;

/** A response with a non-2xx status; its body is already read. */
export class HttpError extends Error {
  status: number;
  headers: Headers;
  body: string;

  constructor(status: number, headers: Headers, body: string) {
    super(`HTTP ${status}`);
    this.name = "HttpError";
    this.status = status;
    this.headers = headers;
    this.body = body;
  }
}

/** The server went quiet for too long (no response, or no stream data). */
export class IdleTimeout extends Error {
  constructor(ms: number) {
    super(`timed out after ${Math.round(ms / 1000)}s without data`);
    this.name = "IdleTimeout";
  }
}

/** Wraps an error raised after output was already shown: retrying would repeat it. */
export class Streamed extends Error {
  constructor(cause: unknown) {
    super(errorText(cause), { cause });
    this.name = "Streamed";
  }
}

/** A network failure fetch reports as TypeError("fetch failed"), or a socket error. */
function isNetworkError(error: unknown): boolean {
  if (error instanceof IdleTimeout) return true;
  if (error instanceof TypeError && /fetch failed|terminated|network/i.test(error.message)) return true;
  const code = (error as NodeJS.ErrnoException)?.code ?? ((error as { cause?: NodeJS.ErrnoException })?.cause?.code);
  return typeof code === "string" && /^(ECONN|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|UND_ERR)/.test(code);
}

/** Seconds to wait before retrying, or null if the error is not transient. */
export function retryDelay(error: unknown, attempt: number): number | null {
  const backoff = Math.min(2 ** attempt, MAX_RETRY_DELAY);
  if (error instanceof HttpError) {
    if (!RETRY_STATUS.has(error.status)) return null;
    const after = error.headers.get("Retry-After");
    const seconds = after === null || after.trim() === "" ? NaN : Number(after);
    return Number.isFinite(seconds) ? Math.min(seconds, MAX_RETRY_DELAY) : backoff;
  }
  return isNetworkError(error) ? backoff : null;
}

/** Call send(), retrying transient HTTP and network failures with backoff. */
export async function withRetries<T>(send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      if (error instanceof Streamed) throw error.cause;
      if (signal?.aborted || error instanceof Interrupted) throw error;
      const delay = attempt + 1 < MAX_ATTEMPTS ? retryDelay(error, attempt) : null;
      if (delay === null) throw error;
      const reason = error instanceof HttpError ? `HTTP ${error.status}` : errorText(error);
      ui.current().notice(`retrying in ${delay.toFixed(0)}s: ${reason}`);
      await sleep(delay * 1000, signal);
    }
  }
}

export interface Connection {
  response: Response;
  /** The body as text lines (without line endings), failing with IdleTimeout if it stalls. */
  lines(): AsyncGenerator<string>;
  close(): void;
}

/**
 * fetch() that gives up when the server stays silent for idleMs (before the response, or between
 * stream chunks) and stops at once when signal aborts. Non-2xx responses throw HttpError.
 */
export async function connect(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
  idleMs = IDLE_TIMEOUT_MS,
): Promise<Connection> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new IdleTimeout(idleMs)), idleMs);
  };
  const forward = () => controller.abort(signal?.reason ?? new Interrupted());
  if (signal?.aborted) forward();
  signal?.addEventListener("abort", forward, { once: true });
  const close = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", forward);
  };
  const rethrow = (error: unknown): never => {
    throw controller.signal.aborted ? controller.signal.reason : error;
  };

  arm();
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    close();
    return rethrow(error);
  }
  if (!response.ok) {
    let body = "";
    try {
      body = await response.text();
    } catch {
      // the error status is what matters
    }
    close();
    throw new HttpError(response.status, response.headers, body);
  }

  async function* lines(): AsyncGenerator<string> {
    if (!response.body) return;
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of response.body) {
        arm();
        buffer += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          yield buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
        }
      }
      buffer += decoder.decode();
      if (buffer) yield buffer.replace(/\r$/, "");
    } catch (error) {
      rethrow(error);
    } finally {
      close();
    }
  }

  return { response, lines, close };
}

/** The data of each server-sent event, with multi-line data joined by newlines. */
export async function* sseData(lines: AsyncIterable<string>): AsyncGenerator<string> {
  let data: string[] = [];
  for await (const line of lines) {
    if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ +/, ""));
    } else if (!line && data.length) {
      yield data.join("\n");
      data = [];
    }
  }
  if (data.length) yield data.join("\n");
}

/** Extract normalized token usage from OpenAI-compatible Chat Completions usage objects. */
export function extractChatUsage(raw: unknown): TokenUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const usage: TokenUsage = {};
  const input = typeof raw.prompt_tokens === "number" ? raw.prompt_tokens : typeof raw.input_tokens === "number" ? raw.input_tokens : undefined;
  const output = typeof raw.completion_tokens === "number" ? raw.completion_tokens : typeof raw.output_tokens === "number" ? raw.output_tokens : undefined;
  const promptDetails = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : isRecord(raw.input_tokens_details) ? raw.input_tokens_details : null;
  const completionDetails = isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details : isRecord(raw.output_tokens_details) ? raw.output_tokens_details : null;
  const cached = promptDetails && typeof promptDetails.cached_tokens === "number" ? promptDetails.cached_tokens : undefined;
  const reasoning = completionDetails && typeof completionDetails.reasoning_tokens === "number" ? completionDetails.reasoning_tokens : undefined;
  if (input !== undefined) usage.input_tokens = input;
  if (cached !== undefined) usage.cached_tokens = cached;
  if (output !== undefined) usage.output_tokens = output;
  if (reasoning !== undefined) usage.reasoning_tokens = reasoning;
  return Object.keys(usage).length ? usage : undefined;
}

export async function parseChatStream(lines: AsyncIterable<string>, onText?: TextCallback): Promise<Message> {
  const content: string[] = [];
  const calls = new Map<number, { id: string; type: "function"; function: { name: string; arguments: string } }>();
  let usage: TokenUsage | undefined;
  for await (const data of sseData(lines)) {
    if (data === "[DONE]") break;
    const chunk = JSON.parse(data);
    if (chunk.error) throw new Error(`Chat stream error: ${JSON.stringify(chunk.error)}`);
    const chunkUsage = extractChatUsage(chunk.usage);
    if (chunkUsage) usage = chunkUsage;
    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta ?? {};
      if (delta.content) {
        content.push(delta.content);
        onText?.(delta.content);
      }
      for (const part of delta.tool_calls ?? []) {
        const index = typeof part.index === "number" ? part.index : calls.size;
        let call = calls.get(index);
        if (!call) {
          call = { id: "", type: "function", function: { name: "", arguments: "" } };
          calls.set(index, call);
        }
        call.id = part.id || call.id;
        const fn = part.function ?? {};
        call.function.name += fn.name ?? "";
        call.function.arguments += fn.arguments ?? "";
      }
    }
  }
  const message: Message = { role: "assistant", content: content.join("") || null };
  if (calls.size) message.tool_calls = [...calls.keys()].sort((a, b) => a - b).map((key) => calls.get(key)!);
  if (usage) message.usage = usage;
  return message;
}

/** Parse an SSE stream, or a plain JSON body from servers that ignore "stream". */
export async function readChatResponse(lines: AsyncIterable<string>, onText?: TextCallback): Promise<Message> {
  const iterator = lines[Symbol.asyncIterator]();
  let first = "";
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    first = next.value;
    if (first.trim()) break;
  }
  const rest: AsyncIterable<string> = { [Symbol.asyncIterator]: () => iterator };
  const head = first.trimStart();
  if (head.startsWith("data:") || head.startsWith(":") || head.startsWith("event:")) {
    async function* all() {
      yield first;
      yield* rest;
    }
    return parseChatStream(all(), onText);
  }
  const body = [first];
  for await (const line of rest) body.push(line);
  const data = JSON.parse(body.join("\n"));
  const message: Message = { ...data.choices[0].message };
  const usage = extractChatUsage(data.usage);
  if (usage) message.usage = usage;
  return message;
}

export interface ChatOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  tools?: ToolSpec[];
  effort?: string | null;
  onText?: TextCallback;
  signal?: AbortSignal;
}

export async function callLlm(messages: Message[], options: ChatOptions): Promise<Message> {
  const { baseUrl, apiKey, model, tools, effort, onText, signal } = options;
  const url = baseUrl.replace(/\/+$/, "") + "/chat/completions";
  const chatMessages = messages.map(({ reasoning_items: _, turn: _turn, ...rest }) => rest);
  const payload: Record<string, unknown> = { model, messages: chatMessages };
  if (tools?.length) payload.tools = tools;
  if (effort) payload.reasoning_effort = effort;
  if (onText) {
    payload.stream = true;
    payload.stream_options = { include_usage: true };
  }
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const sendPayload = async (data: Record<string, unknown>): Promise<Message> => {
    const body = JSON.stringify(data);
    let shown = false;
    const show = (text: string) => {
      shown = true;
      onText!(text);
    };
    const connection = await connect(url, { method: "POST", headers, body }, signal);
    try {
      return await readChatResponse(connection.lines(), onText ? show : undefined);
    } catch (error) {
      if (shown && !(error instanceof Interrupted)) throw new Streamed(error);
      throw error;
    } finally {
      connection.close();
    }
  };

  try {
    return await withRetries(() => sendPayload(payload), signal);
  } catch (error) {
    // Some OpenAI-compatible servers reject stream_options: retry once without it.
    if (error instanceof HttpError && error.status === 400 && payload.stream_options && /stream_options/i.test(error.body)) {
      const { stream_options: _ignored, ...fallback } = payload;
      try {
        return await withRetries(() => sendPayload(fallback), signal);
      } catch (retryError) {
        if (retryError instanceof HttpError) throw new Error(`HTTP ${retryError.status}: ${retryError.body}`, { cause: retryError });
        throw retryError;
      }
    }
    if (error instanceof HttpError) throw new Error(`HTTP ${error.status}: ${error.body}`, { cause: error });
    throw error;
  }
}
