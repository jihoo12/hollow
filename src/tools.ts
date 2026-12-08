/** The built-in bash tool, and profile tools loaded from tools/*.ts. */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Interrupted, throwIfAborted } from "./abort.ts";
import { runAfterHooks, runBeforeHooks, type LoadedHook, type RecentToolCall } from "./hooks.ts";
import type { Handler, Handlers, ToolArgs, ToolContext, ToolSpec } from "./types.ts";
import { errorText, isRecord } from "./types.ts";
import * as ui from "./ui.ts";

export const MAX_OUTPUT_CHARS = 12_000;
export const RESERVED_NAMES = new Set(["bash", "context", "task", "canvas", "swarm", "board"]);
export const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
export const TOOL_FILE = /^[^_.].*(?<!\.d)\.(ts|mts|js|mjs)$/;
const KILL_GRACE_MS = 5_000;
// Match CSI (\x1b[...X) and OSC (\x1b]...BEL/ST) terminal escape sequences.
const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export const TOOLS: ToolSpec[] = [
  {
    type: "function",
    function: {
      name: "bash",
      description: "Execute a bash command and return its output and exit code.",
      parameters: {
        type: "object",
        properties: { command: { type: "string", description: "The bash command to run." } },
        required: ["command"],
      },
    },
  },
];

/** Remove terminal color/control escape sequences that waste tokens and clutter tool outputs. */
export function stripAnsi(text: string): string {
  return text.includes("\x1b") ? text.replace(ANSI_RE, "") : text;
}

let offloadDir: string | null = null;
const offloadFiles: string[] = [];
const MAX_OFFLOAD_FILES = 32;

function ensureOffloadDir(): string {
  if (!offloadDir || !fs.existsSync(offloadDir)) {
    offloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "hollow-out-"));
    fs.chmodSync(offloadDir, 0o700);
    process.once("exit", () => {
      if (!offloadDir) return;
      try {
        fs.rmSync(offloadDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    });
  }
  return offloadDir;
}

/** Save oversized tool output privately in a per-process 0700 temp dir with exclusive creation and bounded retention. */
function offloadOutput(text: string): string | null {
  try {
    const dir = ensureOffloadDir();
    const file = path.join(dir, `out-${Date.now()}-${crypto.randomBytes(6).toString("hex")}.txt`);
    fs.writeFileSync(file, text, { flag: "wx", mode: 0o600 });
    offloadFiles.push(file);
    while (offloadFiles.length > MAX_OFFLOAD_FILES) {
      const oldest = offloadFiles.shift();
      if (oldest) {
        try {
          fs.rmSync(oldest, { force: true });
        } catch {
          // ignore
        }
      }
    }
    return file;
  } catch {
    return null;
  }
}

/** Keep the head and the tail: errors and summaries usually come last. */
export function truncate(text: string, limit = MAX_OUTPUT_CHARS): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  let head = half;
  let tail = text.length - half;
  if (/[\uD800-\uDBFF]/.test(text[head - 1])) head--; // don't split a surrogate pair
  if (/[\uDC00-\uDFFF]/.test(text[tail])) tail++;
  return `${text.slice(0, head)}\n...[truncated ${tail - head} chars]...\n${text.slice(tail)}`;
}

/** Truncate oversized tool output while saving the full text to a private temp file for on-demand inspection. */
export function truncateOutput(text: string, limit = MAX_OUTPUT_CHARS): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  let head = half;
  let tail = text.length - half;
  if (/[\uD800-\uDBFF]/.test(text[head - 1])) head--;
  if (/[\uDC00-\uDFFF]/.test(text[tail])) tail++;
  const saved = offloadOutput(text);
  const lines = text.split("\n").length;
  const pointer = saved ? `; full ${lines}-line output saved to ${saved} (use read/search to inspect)` : "";
  return `${text.slice(0, head)}\n...[truncated ${tail - head} chars${pointer}]...\n${text.slice(tail)}`;
}

/** Kill the command and everything it started (its own process group). */
export function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

function signalCode(signal: NodeJS.Signals | null): number {
  return signal ? -(os.constants.signals[signal] ?? 1) : -1;
}

/**
 * Run a command in bash with empty stdin and stderr merged into stdout. The command gets its own process
 * group, so a timeout or an interrupt kills whatever it started in the background too.
 */
export function runBash(command: string, timeout = 30, signal?: AbortSignal, cwd?: string): Promise<string> {
  throwIfAborted(signal);
  const shell = fs.existsSync("/bin/bash") ? "/bin/bash" : "bash";
  // The outer shell sends stderr into the same pipe as stdout (so the two interleave exactly as written),
  // then becomes "bash -c <command>".
  const child = spawn(shell, ["-c", 'exec 2>&1; exec "$0" -c "$1"', shell, command], {
    stdio: ["ignore", "pipe", "ignore"],
    detached: true,
    cwd,
  });
  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));

  return new Promise((resolve, reject) => {
    let note = "";
    let forced: number | null = null;
    let exitCode: number | null = null;
    let finished = false;
    let graceTimer: NodeJS.Timeout | undefined;

    const finish = (error?: unknown) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      signal?.removeEventListener("abort", onAbort);
      child.stdout.destroy();
      if (error) return reject(error);
      const output = truncateOutput(stripAnsi(Buffer.concat(chunks).toString("utf8")) + note);
      resolve(`${output}\n[exit_code=${forced ?? exitCode}]`.replace(/^\n+/, ""));
    };
    // Wait for the pipe to close, but not forever: a descendant may have escaped the group and hold it.
    const stopAndDrain = (then: () => void) => {
      killGroup(child.pid);
      graceTimer = setTimeout(then, KILL_GRACE_MS);
      child.once("close", then);
    };
    const onAbort = () => stopAndDrain(() => finish(signal?.reason ?? new Interrupted()));
    const timer = setTimeout(() => {
      note = `\n[timed out after ${timeout}s]`;
      forced = 124;
      stopAndDrain(() => finish());
    }, timeout * 1000);

    signal?.addEventListener("abort", onAbort, { once: true });
    child.once("error", (error) => finish(error));
    child.once("exit", (code, sig) => {
      exitCode = code ?? signalCode(sig);
    });
    child.once("close", () => {
      if (forced === null && !signal?.aborted) finish();
    });
  });
}

export interface ExecuteOptions {
  timeout: number;
  confirm: boolean;
  handlers?: Handlers;
  hooks?: LoadedHook[];
  step?: number;
  recentCalls?: RecentToolCall[];
  signal?: AbortSignal;
  cwd?: string;
}

/** Settle like promise, but reject as soon as signal aborts (a tool that ignores the signal can't hold the turn). */
export function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Interrupted());
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export async function executeTool(name: string, rawArgs: string, options: ExecuteOptions): Promise<string> {
  const handlers = options.handlers ?? {};
  if (name !== "bash" && !Object.hasOwn(handlers, name)) return `[error] unknown tool: ${name}`;
  let args: ToolArgs;
  let command = "";
  try {
    const parsed: unknown = rawArgs ? JSON.parse(rawArgs) : {};
    if (!isRecord(parsed)) throw new TypeError("arguments must be a JSON object");
    args = parsed;
    if (name === "bash") {
      if (typeof args.command !== "string") throw new TypeError("'command' must be a string");
      command = args.command;
    }
  } catch (error) {
    return `[error] invalid arguments: ${errorText(error)}`;
  }

  const out = ui.current();
  const cwd = options.cwd ?? process.cwd();
  const activeHooks = options.hooks ?? [];
  const step = options.step ?? 0;
  const recentCalls = options.recentCalls ?? [];
  let beforeNotes: string[] = [];

  if (activeHooks.length) {
    const before = await runBeforeHooks(
      activeHooks,
      { tool: name, cwd, step, recentCalls, signal: options.signal },
      args,
    );
    if (before.blocked) {
      const blockedResult = `[error] [hook:${before.hookName ?? "guard"} blocked] ${before.reason ?? "blocked"}`;
      out.toolCall(name, name === "bash" ? command : rawArgs);
      out.toolResult(name, blockedResult);
      return blockedResult;
    }
    args = before.args;
    if (name === "bash" && typeof args.command === "string") command = args.command;
    beforeNotes = before.notes;
  }

  const detail = name === "bash" ? command : name === "task" && typeof args.prompt === "string" ? taskDetail(args) : JSON.stringify(args);
  out.toolCall(name, detail);
  if (options.confirm && !(await out.confirm(options.signal))) return "[denied by user]";

  let result: string;
  if (name === "bash") {
    result = await runBash(command, options.timeout, options.signal, cwd);
  } else {
    const ctx: ToolContext = {
      signal: options.signal,
      cwd,
      timeout: options.timeout,
      log: (text) => out.notice(`${name}: ${text}`),
    };
    try {
      throwIfAborted(options.signal);
      const value = await untilAborted(Promise.resolve().then(() => handlers[name](args, ctx)), options.signal);
      result = truncateOutput(typeof value === "string" ? value : (JSON.stringify(value, jsonSafe) ?? "null"));
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      const trace = error instanceof Error ? (error.stack ?? errorText(error)) : String(error);
      result = "[error] tool raised:\n" + truncateOutput(trace);
    }
  }
  if (beforeNotes.length) result = `${result}\n${beforeNotes.join("\n")}`;
  if (activeHooks.length) {
    const isErr = result.startsWith("[error]") || /\[exit_code=(?!0\])/.test(result);
    const after = await runAfterHooks(
      activeHooks,
      { tool: name, args, error: isErr, cwd, step, recentCalls, signal: options.signal },
      result,
    );
    result = after.output;
  }
  out.toolResult(name, result);
  return result;
}

function taskDetail(args: ToolArgs): string {
  const prompt = String(args.prompt ?? "");
  const agent = typeof args.agent === "string" && args.agent.trim() && args.agent.trim().toLowerCase() !== "hollow"
    ? args.agent.trim().toLowerCase()
    : "";
  const tags = [agent, args.readonly ? "readonly" : ""].filter(Boolean);
  return tags.length ? `[${tags.join(" · ")}] ${prompt}` : prompt;
}

function jsonSafe(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? String(value) : value;
}

export interface LoadedTools {
  specs: ToolSpec[];
  handlers: Handlers;
  errors: string[];
}

/**
 * Load profile tools from tools/*.ts (or .js/.mjs). Each file exports SPEC = {name, description, parameters}
 * and run(args). A file is imported again whenever it changes, so an edit applies on the next step.
 */
export async function loadTools(profile: string): Promise<LoadedTools> {
  const specs: ToolSpec[] = [...TOOLS];
  const handlers: Handlers = {};
  const errors: string[] = [];
  const dir = path.join(profile, "tools");
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((file) => TOOL_FILE.test(file)).sort();
  } catch {
    return { specs, handlers, errors };
  }
  for (const file of files) {
    try {
      const full = path.join(dir, file);
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      const url = `${pathToFileURL(full).href}?v=${stat.mtimeMs}-${stat.size}`;
      const module = await import(url);
      const spec: unknown = module.SPEC;
      if (!isRecord(spec)) throw new TypeError("missing SPEC export (an object with name, description, parameters)");
      const name = spec.name;
      if (typeof name !== "string" || !TOOL_NAME.test(name)) throw new Error(`invalid tool name ${JSON.stringify(name)}`);
      if (RESERVED_NAMES.has(name) || Object.hasOwn(handlers, name)) throw new Error(`duplicate tool name '${name}'`);
      if (typeof module.run !== "function") throw new TypeError("missing run(args) export");
      const parameters = isRecord(spec.parameters) ? spec.parameters : { type: "object", properties: {} };
      specs.push({
        type: "function",
        function: { name, description: String(spec.description ?? ""), parameters },
      });
      handlers[name] = module.run as Handler;
    } catch (error) {
      const kind = error instanceof Error ? error.name : "Error";
      errors.push(`tools/${file}: ${kind}: ${errorText(error).split("\n")[0]}`);
    }
  }
  return { specs, handlers, errors };
}
