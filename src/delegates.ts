/**
 * External coding-agent delegates (claude, agy) invoked by hollow's task tool.
 *
 * hollow stays the sole owner of the conversation and delegates self-contained work to external CLIs
 * when useful. Their streamed text and tool activity flow through ui.subagent() and are returned to
 * hollow as a normal tool result, so hollow can inspect, verify, and integrate the outcome.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { Interrupted, isInterrupt } from "./abort.ts";
import { killGroup, truncate } from "./tools.ts";
import type { Message, ToolActivity } from "./types.ts";
import { errorText, isRecord } from "./types.ts";
import * as ui from "./ui.ts";

export const EXTERNAL = ["claude", "agy"] as const;
export type ExternalAgent = (typeof EXTERNAL)[number];

export function isExternalAgent(name: string): name is ExternalAgent {
  return (EXTERNAL as readonly string[]).includes(name);
}

export interface AgentConfig {
  command: string;
  model: string | null;
  args: string[];
}

export interface DelegateInfo {
  name: ExternalAgent;
  available: boolean;
  model: string | null;
  command: string;
}

/** config.json "agents": {"claude": {"command", "model", "args"}, "agy": {...}}. */
export function agentConfigFrom(config: Record<string, unknown>, name: string): AgentConfig {
  const all = config.agents;
  const mine = isRecord(all) && isRecord(all[name]) ? all[name] : {};
  return {
    command: typeof mine.command === "string" && mine.command.trim() ? mine.command : name,
    model: typeof mine.model === "string" && mine.model.trim() ? mine.model : null,
    args: Array.isArray(mine.args) ? mine.args.map(String) : [],
  };
}

/** The program a command names: a path, or the first match on PATH. */
export function findCommand(command: string): string | null {
  const executable = (file: string) => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  if (command.includes("/")) return executable(command) ? command : null;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (dir && executable(path.join(dir, command))) return path.join(dir, command);
  }
  return null;
}

export function listDelegatesFrom(config: Record<string, unknown>): DelegateInfo[] {
  return EXTERNAL.map((name) => {
    const cfg = agentConfigFrom(config, name);
    return {
      name,
      available: findCommand(cfg.command) !== null,
      model: cfg.model,
      command: cfg.command,
    };
  });
}

// ---- running an external agent's CLI --------------------------------------------------------------

export interface CliResult {
  text: string;
}

/** Turns one CLI's JSON lines into front-end calls, and remembers the final text. */
interface Parser {
  line(event: Record<string, unknown>): void;
  finish(): CliResult;
}

const commandOf = (name: string, input: Record<string, unknown>): string => {
  for (const key of ["command", "CommandLine", "file_path", "path", "pattern", "url", "query"]) {
    if (typeof input[key] === "string") return input[key] as string;
  }
  return JSON.stringify(input);
};

const shownName = (name: string) => (/^(Bash|run_command)$/.test(name) ? "bash" : name);

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("");
  }
  return content === undefined || content === null ? "" : JSON.stringify(content);
}

/** The name claude's sub-agent tool goes by. */
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);

/**
 * claude -p --output-format stream-json --verbose --include-partial-messages
 *
 * Events with a parent_tool_use_id come from a sub-agent claude started with its Task tool: they go to a
 * sub-agent front end (ui.subagent) of their own, so the user sees that work too, until the Task call's result.
 */
export class ClaudeParser implements Parser {
  text = "";
  final: string | null = null;
  private blocks = new Map<number, string>();
  private calls = new Map<string, { name: string; out: ui.Frontend }>();
  private titles = new Map<string, string>(); // Task call id -> what it was asked
  private subagents = new Map<string, ui.Subagent>(); // Task call id -> where its sub-agent's events go
  private streaming = false;

  private subagentFor(parent: string): ui.Subagent {
    let view = this.subagents.get(parent);
    if (!view) {
      view = ui.subagent(ui.current(), this.titles.get(parent) ?? "sub-agent");
      this.subagents.set(parent, view);
    }
    return view;
  }

  line(event: Record<string, unknown>): void {
    const top = ui.current();
    const parent = typeof event.parent_tool_use_id === "string" ? event.parent_tool_use_id : null;
    const out = parent === null ? top : this.subagentFor(parent);
    if (event.type === "stream_event" && isRecord(event.event)) {
      if (parent !== null) return; // a sub-agent's text comes whole, in its assistant events
      const inner = event.event;
      const index = typeof inner.index === "number" ? inner.index : -1;
      if (inner.type === "message_start") this.blocks.clear();
      if (inner.type === "content_block_start" && isRecord(inner.content_block)) {
        this.blocks.set(index, String(inner.content_block.type));
        if (inner.content_block.type === "text") this.text = "";
      }
      if (inner.type === "content_block_delta" && isRecord(inner.delta) && inner.delta.type === "text_delta") {
        const chunk = String(inner.delta.text ?? "");
        this.text += chunk;
        this.streaming = true;
        out.text(chunk);
      }
      if (inner.type === "content_block_stop" && this.blocks.get(index) === "text" && this.streaming) {
        this.streaming = false;
        out.textEnd();
      }
    } else if (event.type === "assistant" && isRecord(event.message) && Array.isArray(event.message.content)) {
      for (const part of event.message.content) {
        if (!isRecord(part)) continue;
        if (part.type === "text" && parent !== null && typeof part.text === "string" && part.text.trim()) {
          out.message(part.text.trim());
        }
        if (part.type !== "tool_use") continue;
        const raw = String(part.name);
        const input = isRecord(part.input) ? part.input : {};
        const id = String(part.id);
        if (SUBAGENT_TOOLS.has(raw)) {
          const asked = [input.description, input.prompt].find((value) => typeof value === "string" && value.trim());
          this.titles.set(id, String(asked ?? "sub-agent"));
        }
        const name = SUBAGENT_TOOLS.has(raw) ? "task" : shownName(raw);
        this.calls.set(id, { name, out });
        out.toolCall(name, SUBAGENT_TOOLS.has(raw) && typeof input.prompt === "string" ? input.prompt : commandOf(raw, input));
      }
    } else if (event.type === "user" && isRecord(event.message) && Array.isArray(event.message.content)) {
      for (const part of event.message.content) {
        if (!isRecord(part) || part.type !== "tool_result") continue;
        const id = String(part.tool_use_id);
        this.subagents.get(id)?.close(); // a Task call's result: its sub-agent is done
        this.subagents.delete(id);
        const call = this.calls.get(id) ?? { name: "tool", out };
        const result = truncate(contentText(part.content));
        call.out.toolResult(call.name, part.is_error ? `[error] ${result}` : result);
      }
    } else if (event.type === "result") {
      if (typeof event.result === "string") this.final = event.result;
      const denied = Array.isArray(event.permission_denials) ? event.permission_denials : [];
      if (denied.length) {
        const names = [...new Set(denied.map((item) => (isRecord(item) ? String(item.tool_name) : "?")))].join(", ");
        top.notice(`claude was not allowed to use: ${names} (allow it in claude's settings or config.json "agents")`);
      }
      if (event.is_error) throw new Error(`claude: ${this.final || String(event.subtype ?? "error")}`);
    }
  }

  finish(): CliResult {
    for (const view of this.subagents.values()) view.close();
    this.subagents.clear();
    if (this.streaming) ui.current().textEnd();
    return { text: (this.final ?? this.text).trim() };
  }
}

/** agy -p --output-format stream-json */
export class AgyParser implements Parser {
  text = "";
  final: string | null = null;
  private started = new Set<number>();
  private streaming = false;

  line(event: Record<string, unknown>): void {
    const out = ui.current();
    const kind = event.event;
    if (kind === "step_update" && isRecord(event.step_update)) {
      const step = event.step_update;
      const index = typeof step.step_index === "number" ? step.step_index : -1;
      if (step.step_type === "agent_response") {
        if (!this.started.has(index)) {
          this.started.add(index);
          this.text = "";
        }
        if (typeof step.text_delta === "string" && step.text_delta) {
          this.text += step.text_delta;
          this.streaming = true;
          out.text(step.text_delta);
        }
        if (step.state === "DONE" && this.streaming) {
          this.streaming = false;
          out.textEnd();
        }
      } else if (step.step_type === "tool") {
        const info = isRecord(step.tool_info) ? step.tool_info : {};
        const raw = String(step.tool_name ?? info.name ?? "tool");
        const name = shownName(raw);
        if (!this.started.has(index)) {
          this.started.add(index);
          out.toolCall(name, commandOf(raw, isRecord(info.parameters) ? info.parameters : {}));
        }
        if (step.state === "DONE" || step.state === "ERROR") {
          const output = typeof info.output === "string" ? info.output : typeof step.error === "string" ? `[error] ${step.error}` : "";
          out.toolResult(name, truncate(output.replace(/\r\n/g, "\n")));
        }
      }
    }
    if (kind === "result" && isRecord(event.result)) {
      const result = event.result;
      if (typeof result.response === "string") this.final = result.response;
      if (result.status !== undefined && result.status !== "SUCCESS") {
        throw new Error(`agy: ${String(result.error ?? result.status)}`);
      }
    }
  }

  finish(): CliResult {
    if (this.streaming) ui.current().textEnd();
    return { text: (this.final ?? this.text).trim() };
  }
}

/**
 * Build CLI arguments for a fresh one-shot delegated task.
 * When readonly is true, uses plan/sandbox flags so the agent can inspect files without modifying them.
 */
export function cliArgs(name: ExternalAgent, prompt: string, config: AgentConfig, readonly = false): string[] {
  const common = ["-p", prompt, "--output-format", "stream-json"];
  const model = config.model ? ["--model", config.model] : [];
  if (name === "claude") {
    return [
      ...common, "--verbose", "--include-partial-messages", "--no-session-persistence", ...model,
      ...(readonly ? ["--permission-mode", "plan", "--disable-slash-commands"] : config.args),
    ];
  }
  return [
    ...common,
    ...nodeDir().flatMap((dir) => ["--add-dir", dir]),
    ...model,
    ...(readonly ? ["--mode", "plan", "--sandbox", "--disable-slash-commands"] : config.args),
  ];
}

/**
 * agy runs commands in a sandbox that sees only the workspace, so a Node.js installed under the home folder
 * (nvm, fnm, volta and the like) is missing there: let it see the one running hollow.
 */
export function nodeDir(): string[] {
  const prefix = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
  const home = os.homedir();
  const inside = (dir: string, parent: string) => dir === parent || dir.startsWith(parent + path.sep);
  return inside(prefix, home) && !inside(process.cwd(), prefix) ? [prefix] : [];
}

/** Run an external agent's CLI, streaming its events to the current front end. Stop kills its process group. */
export function runCli(
  name: ExternalAgent,
  prompt: string,
  config: AgentConfig,
  cwd: string,
  signal?: AbortSignal,
  readonly = false,
  env?: Record<string, string>,
): Promise<CliResult> {
  const parser: Parser = name === "claude" ? new ClaudeParser() : new AgyParser();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Interrupted());
    const child = spawn(config.command, cliArgs(name, prompt, config, readonly), {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    let failure: unknown = null;
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => void (stderr = (stderr + chunk.toString("utf8")).slice(-4000)));
    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (failure || !line.trim()) return;
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return; // not an event (a warning printed to stdout)
      }
      try {
        if (isRecord(event)) parser.line(event);
      } catch (error) {
        failure = error;
      }
    });
    let settled = false;
    const onAbort = () => {
      failure = signal?.reason ?? new Interrupted();
      killGroup(child.pid);
      if (settled) return;
      settled = true;
      lines.close();
      parser.finish();
      reject(failure);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      reject(new Error(`${name}: could not start '${config.command}': ${errorText(error)}`));
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      const result = parser.finish(); // closes sub-agents left open, also when stopped
      if (failure) return reject(failure);
      if (code !== 0 && !result.text) {
        return reject(new Error(`${name} exited with code ${code}${stderr.trim() ? `: ${stderr.trim().split("\n").slice(-3).join(" ")}` : ""}`));
      }
      resolve(result);
    });
  });
}

/**
 * Passes events on to a sub-agent front end and records what the external agent said and did,
 * so its work is saved on the task's tool message for display after reload.
 */
export class Recorder implements ui.Subagent {
  parent: ui.Frontend;
  activity: ToolActivity[] = [];
  said = "";
  private open: ToolActivity[] = [];
  private view: ui.Subagent | null;
  private onClose: ((recorder: Recorder) => void) | null;

  constructor(parent: ui.Frontend, view: ui.Subagent | null = null, onClose: ((recorder: Recorder) => void) | null = null) {
    this.parent = view ?? parent;
    this.view = view;
    this.onClose = onClose;
  }
  text(chunk: string): void {
    this.said += chunk;
    this.parent.text(chunk);
  }
  textEnd(): void {
    this.parent.textEnd();
  }
  message(content: string): void {
    this.said += (this.said ? "\n\n" : "") + content;
    this.parent.message(content);
  }
  toolCall(name: string, detail: string): void {
    const item = { name, detail, result: "" };
    this.activity.push(item);
    this.open.push(item);
    this.parent.toolCall(name, detail);
  }
  confirm(signal?: AbortSignal): Promise<boolean> {
    return this.parent.confirm(signal);
  }
  toolResult(name: string, result: string): void {
    const item = this.open.find((candidate) => candidate.name === name) ?? this.open[0];
    if (item) {
      item.result = result;
      this.open.splice(this.open.indexOf(item), 1);
    }
    this.parent.toolResult(name, result);
  }
  notice(text: string): void {
    this.parent.notice(text);
  }
  subagent(title: string): ui.Subagent {
    const owner = [...this.open].reverse().find((item) => item.name === "task") ?? this.open.at(-1);
    return new Recorder(this.parent, ui.subagent(this.parent, title), (child) => {
      if (owner && (child.said.trim() || child.activity.length)) owner.subagent = [child.asMessage()];
    });
  }
  close(): void {
    this.view?.close();
    this.onClose?.(this);
  }
  asMessage(speaker?: string): Message {
    const message: Message = { role: "assistant", content: this.said.trim() };
    if (speaker) message.speaker = speaker;
    if (this.activity.length) message.activity = this.activity;
    return message;
  }
}

/** Exposed so tests can swap in fakes. */
export const runners = { cli: runCli };

export interface DelegateTaskOptions {
  config: AgentConfig;
  cwd: string;
  readonly: boolean;
  note?: string;
  signal?: AbortSignal;
  env?: Record<string, string>;
  keep: (log: Message[]) => void;
}

/** Run an external coding agent as a hollow task sub-agent and return its report to hollow. */
export async function runDelegateTask(
  name: ExternalAgent,
  prompt: string,
  options: DelegateTaskOptions,
): Promise<string> {
  if (runners.cli === runCli && findCommand(options.config.command) === null) {
    return (
      `[error] ${name} is not available: '${options.config.command}' was not found on PATH ` +
      `(install it, or configure "agents.${name}.command" in config.json)`
    );
  }
  const fullPrompt = [options.note?.trim(), prompt.trim()].filter(Boolean).join("\n\n");
  const title = `${name}${options.readonly ? " (readonly)" : ""}: ${prompt}`;
  const view = ui.subagent(ui.current(), title);
  const recorder = new Recorder(view);
  let finalText = "";
  try {
    const result = await ui.use(recorder, () =>
      runners.cli(name, fullPrompt, options.config, options.cwd, options.signal, options.readonly, options.env),
    );
    finalText = (result.text || recorder.said).trim();
    return finalText || `[${name} finished without a report]`;
  } catch (error) {
    if (isInterrupt(error)) throw error;
    const partial = recorder.said.trim();
    return `[task (${name}) stopped early: ${errorText(error)}]` + (partial ? `\nIts last words:\n${partial}` : "");
  } finally {
    view.close();
    if (finalText || recorder.said.trim() || recorder.activity.length) {
      const msg = recorder.asMessage(name);
      if (finalText) msg.content = finalText;
      options.keep([msg]);
    }
  }
}
