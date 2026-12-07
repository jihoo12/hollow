/**
 * Group chat: the user, hollow's own agent and other agents' command-line tools (claude, agy) in one
 * conversation.
 *
 * session.messages is the room's one record, and hollow's model keeps it small with its context tool. The
 * other agents keep no conversation of their own: each call starts their CLI afresh with a brief of that
 * record (its newest part that fits "brief_tokens", context notes included), so what hollow prunes or folds
 * is pruned for everyone, and nothing grows behind its back. Another agent's reply is stored as an assistant
 * message with a speaker (and its tool activity, for display); hollow's model sees it as "[name]: text". A
 * message naming @agents goes to them; otherwise the agent the user addressed last answers. An agent that
 * writes @name in its reply hands over, a few times at most.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { Interrupted, isInterrupt } from "./abort.ts";
import { estimateTokens, NOTE_PREFIX } from "./context.ts";
import type * as oauth from "./oauth.ts";
import { makePrompts, profileConfig, profileName } from "./profiles.ts";
import {
  authModeOf, checkpointProfile, reportProfileChanges, runSessionTurn, sessionEffort, sessionModel, type TurnHooks,
} from "./sessions.ts";
import { saveSession } from "./storage.ts";
import { killGroup, truncate } from "./tools.ts";
import type { Args, Message, Room, Session, ToolActivity } from "./types.ts";
import { errorText, isRecord } from "./types.ts";
import * as ui from "./ui.ts";

export const HOLLOW = "hollow";
export const EXTERNAL = ["claude", "agy"] as const;
export const DEFAULT_HANDOFFS = 4;
export const DEFAULT_BRIEF_TOKENS = 12_000;
const MESSAGE_CHARS = 6_000; // per message in a brief: everyone shares the folder and can look for themselves

export interface AgentConfig {
  command: string;
  model: string | null;
  args: string[];
}

/** config.json "agents": {"claude": {"command", "model", "args"}, "agy": {...}}, and "handoffs". */
export function agentConfig(args: Args, session: Session, name: string): AgentConfig {
  const all = profileConfig(args, session).agents;
  const mine = isRecord(all) && isRecord(all[name]) ? all[name] : {};
  return {
    command: typeof mine.command === "string" && mine.command.trim() ? mine.command : name,
    model: typeof mine.model === "string" && mine.model.trim() ? mine.model : null,
    args: Array.isArray(mine.args) ? mine.args.map(String) : [],
  };
}

export function maxHandoffs(args: Args, session: Session): number {
  const value = profileConfig(args, session).handoffs;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : DEFAULT_HANDOFFS;
}

/** config.json "brief_tokens": how much of the record another agent gets per call. */
export function briefTokens(args: Args, session: Session): number {
  const value = profileConfig(args, session).brief_tokens;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : DEFAULT_BRIEF_TOKENS;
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

export interface Participant {
  name: string;
  available: boolean;
  model: string | null;
  command: string;
}

export function participants(args: Args, session: Session): Participant[] {
  const list: Participant[] = [{ name: HOLLOW, available: true, model: null, command: "" }];
  for (const name of EXTERNAL) {
    const config = agentConfig(args, session, name);
    list.push({ name, available: findCommand(config.command) !== null, model: config.model, command: config.command });
  }
  return list;
}

export function room(session: Session): Room {
  if (!session.room) session.room = { last: HOLLOW };
  if ("agents" in session.room) delete (session.room as Room & { agents?: unknown }).agents; // from older versions
  return session.room;
}

/** Text without code, so "@name" inside a code sample is not a mention. */
function prose(text: string): string {
  return text.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`\n]*`/g, " ");
}

/** The agents a text @mentions, in order of appearance. "@all" names every agent. */
export function mentions(text: string, names: string[]): string[] {
  const found: string[] = [];
  for (const match of prose(text).matchAll(/(?:^|[^\w@])@([A-Za-z][\w-]*)/g)) {
    const name = match[1].toLowerCase();
    if (name === "all") return [...names];
    if (names.includes(name) && !found.includes(name)) found.push(name);
  }
  return found;
}

/** Who answers the user: the agents named, else the one addressed last. */
export function route(text: string, session: Session, everyone: Participant[]): { targets: string[]; missing: string[] } {
  const names = everyone.map((participant) => participant.name);
  const named = mentions(text, names);
  const wanted = named.length ? named : [room(session).last];
  const available = new Set(everyone.filter((participant) => participant.available).map((participant) => participant.name));
  return {
    targets: wanted.filter((name) => available.has(name)),
    missing: wanted.filter((name) => !available.has(name)),
  };
}

/** One record message as another agent reads it, or null to leave it out. */
function asLine(message: Message): string | null {
  if (message.role === "system" || message.role === "tool") return null;
  const text = String(message.content ?? "").trim();
  if (!text) return null; // a step that only called tools: the files they touched are there to look at
  if (message.role === "user") {
    if (text.startsWith(NOTE_PREFIX)) return `[summary]: ${clip(text.slice(NOTE_PREFIX.length).trim())}`;
    return `[user]: ${clip(text)}`;
  }
  return `[${message.speaker ?? HOLLOW}]: ${clip(text)}`;
}

const clip = (text: string) => (text.length > MESSAGE_CHARS ? `${text.slice(0, MESSAGE_CHARS)} …[cut]` : text);

/**
 * The record as another agent gets it: the newest messages that fit the budget (the last one, which it
 * answers, always), oldest first, with a line saying how many earlier ones were left out.
 */
export function brief(messages: Message[], budget: number): string {
  const lines = messages.map(asLine).filter((line): line is string => line !== null);
  const kept: string[] = [];
  let tokens = 0;
  for (let index = lines.length - 1; index >= 0; index--) {
    const size = estimateTokens([{ role: "user", content: lines[index] }]);
    if (kept.length && tokens + size > budget) break;
    kept.unshift(lines[index]);
    tokens += size;
  }
  const dropped = lines.length - kept.length;
  if (dropped) kept.unshift(`[${dropped} earlier message${dropped === 1 ? "" : "s"} left out]`);
  return kept.join("\n\n");
}

/** What another agent's CLI is started with: the profile's prompts/room.md, then the brief. */
export function promptFor(note: string, messages: Message[], budget: number): string {
  return [note, brief(messages, budget)].filter(Boolean).join("\n\n");
}

// ---- running another agent's CLI ------------------------------------------------------------------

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

/** A fresh conversation every time: the brief in the prompt is all the agent gets. */
export function cliArgs(name: string, prompt: string, config: AgentConfig): string[] {
  if (name === "claude") {
    return [
      "-p", prompt, "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      ...(config.model ? ["--model", config.model] : []),
      ...config.args,
    ];
  }
  return [
    "-p", prompt, "--output-format", "stream-json",
    ...nodeDir().flatMap((dir) => ["--add-dir", dir]),
    ...(config.model ? ["--model", config.model] : []),
    ...config.args,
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

/** Run an agent's CLI, streaming its events to the current front end. Stop kills it and everything it started. */
export function runCli(name: string, prompt: string, config: AgentConfig, cwd: string, signal?: AbortSignal): Promise<CliResult> {
  const parser: Parser = name === "claude" ? new ClaudeParser() : new AgyParser();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Interrupted());
    const child = spawn(config.command, cliArgs(name, prompt, config), {
      cwd, stdio: ["ignore", "pipe", "pipe"], detached: true,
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
    const onAbort = () => {
      failure = signal?.reason ?? new Interrupted();
      killGroup(child.pid);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let settled = false;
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
 * Passes everything on, and keeps what the agent said and its tools did, for the record. A sub-agent's work
 * is kept on the tool call that started it.
 */
class Recorder implements ui.Subagent {
  parent: ui.Frontend;
  activity: ToolActivity[] = [];
  said = "";
  private open: ToolActivity[] = [];
  private view: ui.Subagent | null; // when this records a sub-agent: its front end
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
  asMessage(): Message {
    const message: Message = { role: "assistant", content: this.said.trim() };
    if (this.activity.length) message.activity = this.activity;
    return message;
  }
}

// ---- a room turn ----------------------------------------------------------------------------------

/** Exposed so tests can swap in fakes. */
export const runners = { cli: runCli };

/** Another agent answers: brief it from the record, run its CLI, add its reply to the record and save. */
async function externalTurn(
  args: Args, session: Session, credentials: oauth.Credentials | null, name: string, userInput: string | null,
  base: Message[], signal: AbortSignal | undefined, hooks: TurnHooks,
): Promise<void> {
  const config = agentConfig(args, session, name);
  const added: Message[] = userInput === null ? [] : [{ role: "user", content: userInput }];
  const record = [...base, ...added];
  const everyone = participants(args, session).filter((participant) => participant.available).map((participant) => participant.name);
  const note = makePrompts(args, session)("room", { name, others: everyone.filter((other) => other !== name).join(", ") });
  const prompt = promptFor(note, record, briefTokens(args, session));
  const recorder = new Recorder(ui.current());
  const label = String(record.at(-1)?.content ?? "").split(/\s+/).join(" ").slice(0, 60);
  const saved = checkpointProfile(args, session, `before ${name}: ${label}`);
  const authMode = authModeOf(credentials);
  const save = (messages: Message[]) =>
    saveSession(
      args.sessionsDir, session, sessionModel(args, authMode, session), authMode, messages, sessionEffort(args, session),
      profileName(args, session),
    );
  let result: CliResult;
  try {
    result = await ui.use(recorder, () => runners.cli(name, prompt, config, process.cwd(), signal));
  } catch (error) {
    reportProfileChanges(saved, hooks);
    if (recorder.said.trim() || recorder.activity.length) {
      const reason = isInterrupt(error) ? "interrupted by the user" : errorText(error);
      const reply = { ...recorder.asMessage(), speaker: name };
      reply.content = `${reply.content}\n[hollow: ${name} stopped early: ${reason}]`.trim();
      await save([...record, reply]);
    }
    throw error;
  }
  reportProfileChanges(saved, hooks);
  const reply: Message = { ...recorder.asMessage(), speaker: name };
  if (result.text) reply.content = result.text;
  await save([...record, reply]);
}

/**
 * Run the user's message in the room: the agents it names (or the one addressed last) answer in turn, and
 * an agent that @mentions another hands over, up to the hand-off limit. With hooks.from, the user message at
 * that index and everything after it are replaced first.
 */
export async function runRoomTurn(
  args: Args, session: Session, credentials: oauth.Credentials | null, input: string, signal?: AbortSignal,
  hooks: TurnHooks = {},
): Promise<void> {
  const out = ui.current();
  const everyone = participants(args, session);
  const { targets, missing } = route(input, session, everyone);
  for (const name of missing) {
    const config = agentConfig(args, session, name);
    out.notice(`${name} is not available: '${config.command}' was not found (install it, or set its "command" in config.json "agents")`);
  }
  if (!targets.length) throw new Error("Nobody here can answer that message.");
  room(session).last = targets[targets.length - 1];
  const queue = [...targets];
  const names = everyone.filter((participant) => participant.available).map((participant) => participant.name);
  let handoffs = 0;
  const limit = maxHandoffs(args, session);
  for (let turn = 0; queue.length; turn++) {
    const name = queue.shift()!;
    const first = turn === 0;
    const userInput = first ? input : null;
    out.speaker?.(name, first);
    if (name === HOLLOW) {
      await runSessionTurn(args, session, credentials, userInput, signal, { ...hooks, from: first ? hooks.from : undefined });
    } else {
      const base = first && hooks.from !== undefined ? session.messages.slice(0, hooks.from) : session.messages;
      await externalTurn(args, session, credentials, name, userInput, base, signal, hooks);
    }
    const reply = session.messages.at(-1);
    const said = reply?.role === "assistant" ? String(reply.content ?? "") : "";
    for (const next of mentions(said, names)) {
      if (next === name || queue.includes(next)) continue;
      if (handoffs >= limit) {
        out.notice(`${name} mentioned @${next}, but the hand-off limit (${limit}) is reached`);
        break;
      }
      handoffs++;
      queue.push(next);
    }
  }
}
