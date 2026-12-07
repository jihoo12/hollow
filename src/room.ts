/**
 * Group chat: the user, hollow's own agent and other agents' command-line tools (claude, agy) in one
 * conversation.
 *
 * session.messages is the room's transcript. Another agent's reply is stored as an assistant message with
 * a speaker (and its tool activity, for display); hollow's model sees it as "[name]: text". Each other agent
 * keeps its own CLI conversation, and the room remembers how much of the transcript it has seen, so a call
 * sends only what it missed. A message naming @agents goes to them; otherwise the agent the user addressed
 * last answers. An agent that writes @name in its reply hands over, a few times at most.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

import { Interrupted, isInterrupt } from "./abort.ts";
import { NOTE_PREFIX } from "./context.ts";
import type * as oauth from "./oauth.ts";
import { profileConfig, profileName } from "./profiles.ts";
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
const MESSAGE_CHARS = 6_000; // per message, when catching an agent up
const CATCH_UP_MESSAGES = 40; // at most, for an agent that starts fresh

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
  if (!session.room) session.room = { last: HOLLOW, agents: {} };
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

export function roomNote(name: string, everyone: string[], cwd: string): string {
  const others = everyone.filter((other) => other !== name).join(", ");
  return (
    `[hollow] You are "${name}" in a group chat between the user and AI agents (${others}), run by hollow, a local ` +
    `agent harness. You all work in the same folder (${cwd}). Messages from the others reach you as "[name]: text"; ` +
    "your reply is shown to everyone. Write @name in your reply to hand the conversation to another agent, only " +
    "when you need them. Keep replies concise."
  );
}

/** One transcript message as another agent reads it, or null to leave it out. */
function asLine(message: Message): string | null {
  if (message.role === "system" || message.role === "tool") return null;
  const text = String(message.content ?? "");
  if (message.role === "user") {
    if (text.startsWith(NOTE_PREFIX)) return null;
    return `[user]: ${truncate(text).slice(0, MESSAGE_CHARS)}`;
  }
  const speaker = message.speaker ?? HOLLOW;
  const ran = (message.tool_calls ?? []).map((call) => {
    const fn = call.function;
    let detail = fn.arguments;
    try {
      const parsed = JSON.parse(fn.arguments);
      if (fn.name === "bash" && typeof parsed.command === "string") detail = parsed.command;
    } catch {
      // keep the raw arguments
    }
    return `${fn.name}: ${detail.split("\n")[0].slice(0, 200)}`;
  });
  if (!text.trim() && !ran.length) return null;
  const tools = ran.length ? `${text.trim() ? "\n" : ""}(ran ${ran.join("; ")})` : "";
  return `[${speaker}]: ${text.slice(0, MESSAGE_CHARS)}${tools}`;
}

/**
 * What to send an agent: the transcript it hasn't seen (minus its own messages). A lone user message is
 * sent as it is. An agent starting a fresh conversation first gets the room note.
 */
export function promptFor(name: string, messages: Message[], seen: number, fresh: boolean, note: string): string {
  let unseen = messages.slice(seen).filter((message) => message.speaker !== name);
  if (fresh) unseen = unseen.slice(-CATCH_UP_MESSAGES);
  const lines = unseen.map(asLine).filter((line): line is string => line !== null);
  const last = unseen.at(-1);
  let body: string;
  if (lines.length === 1 && last?.role === "user") body = String(last.content);
  else body = `Messages since you last spoke:\n\n${lines.join("\n\n")}` + (last?.role === "user" ? "" : `\n\nYou were mentioned: it's your turn.`);
  return fresh ? `${note}\n\n${body}` : body;
}

// ---- running another agent's CLI ------------------------------------------------------------------

export interface CliResult {
  conversation: string | null;
  text: string;
}

/** Turns one CLI's JSON lines into front-end calls, and remembers the conversation and final text. */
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

/** claude -p --output-format stream-json --verbose --include-partial-messages */
export class ClaudeParser implements Parser {
  conversation: string | null = null;
  text = "";
  final: string | null = null;
  private blocks = new Map<number, string>();
  private calls = new Map<string, string>();
  private streaming = false;

  line(event: Record<string, unknown>): void {
    const out = ui.current();
    if (typeof event.session_id === "string") this.conversation = event.session_id;
    const nested = event.parent_tool_use_id !== null && event.parent_tool_use_id !== undefined; // a sub-agent's
    if (event.type === "stream_event" && isRecord(event.event) && !nested) {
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
        if (!isRecord(part) || part.type !== "tool_use") continue;
        const name = (nested ? "task › " : "") + shownName(String(part.name));
        this.calls.set(String(part.id), name);
        out.toolCall(name, commandOf(String(part.name), isRecord(part.input) ? part.input : {}));
      }
    } else if (event.type === "user" && isRecord(event.message) && Array.isArray(event.message.content)) {
      for (const part of event.message.content) {
        if (!isRecord(part) || part.type !== "tool_result") continue;
        const name = this.calls.get(String(part.tool_use_id)) ?? "tool";
        const result = truncate(contentText(part.content));
        out.toolResult(name, part.is_error ? `[error] ${result}` : result);
      }
    } else if (event.type === "result") {
      if (typeof event.result === "string") this.final = event.result;
      const denied = Array.isArray(event.permission_denials) ? event.permission_denials : [];
      if (denied.length) {
        const names = [...new Set(denied.map((item) => (isRecord(item) ? String(item.tool_name) : "?")))].join(", ");
        out.notice(`claude was not allowed to use: ${names} (allow it in claude's settings or config.json "agents")`);
      }
      if (event.is_error) throw new Error(`claude: ${this.final || String(event.subtype ?? "error")}`);
    }
  }

  finish(): CliResult {
    if (this.streaming) ui.current().textEnd();
    return { conversation: this.conversation, text: (this.final ?? this.text).trim() };
  }
}

/** agy -p --output-format stream-json */
export class AgyParser implements Parser {
  conversation: string | null = null;
  text = "";
  final: string | null = null;
  private started = new Set<number>();
  private streaming = false;

  line(event: Record<string, unknown>): void {
    const out = ui.current();
    const kind = event.event;
    if (kind === "init" && typeof event.conversation_id === "string") this.conversation = event.conversation_id;
    if (kind === "step_update" && isRecord(event.step_update)) {
      const step = event.step_update;
      if (typeof step.conversation_id === "string") this.conversation = step.conversation_id;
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
      if (typeof result.conversation_id === "string") this.conversation = result.conversation_id;
      if (typeof result.response === "string") this.final = result.response;
      if (result.status !== undefined && result.status !== "SUCCESS") {
        throw new Error(`agy: ${String(result.error ?? result.status)}`);
      }
    }
  }

  finish(): CliResult {
    if (this.streaming) ui.current().textEnd();
    return { conversation: this.conversation, text: (this.final ?? this.text).trim() };
  }
}

export function cliArgs(name: string, prompt: string, conversation: string | null, config: AgentConfig): string[] {
  if (name === "claude") {
    return [
      "-p", prompt, "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      ...(conversation ? ["--resume", conversation] : []),
      ...(config.model ? ["--model", config.model] : []),
      ...config.args,
    ];
  }
  return [
    "-p", prompt, "--output-format", "stream-json",
    ...(conversation ? ["--conversation", conversation] : []),
    ...(config.model ? ["--model", config.model] : []),
    ...config.args,
  ];
}

/** Run an agent's CLI, streaming its events to the current front end. Stop kills it and everything it started. */
export function runCli(
  name: string, prompt: string, conversation: string | null, config: AgentConfig, cwd: string, signal?: AbortSignal,
): Promise<CliResult> {
  const parser: Parser = name === "claude" ? new ClaudeParser() : new AgyParser();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Interrupted());
    const child = spawn(config.command, cliArgs(name, prompt, conversation, config), {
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
      if (failure) return reject(failure);
      const result = parser.finish();
      if (code !== 0 && !result.text) {
        return reject(new Error(`${name} exited with code ${code}${stderr.trim() ? `: ${stderr.trim().split("\n").slice(-3).join(" ")}` : ""}`));
      }
      resolve(result);
    });
  });
}

/** Passes everything on, and keeps what the agent's tools did and said, for the transcript. */
class Recorder implements ui.Frontend {
  parent: ui.Frontend;
  activity: ToolActivity[] = [];
  said = "";
  private open: ToolActivity[] = [];

  constructor(parent: ui.Frontend) {
    this.parent = parent;
  }
  text(chunk: string): void {
    this.said += chunk;
    this.parent.text(chunk);
  }
  textEnd(): void {
    this.parent.textEnd();
  }
  message(content: string): void {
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
}

// ---- a room turn ----------------------------------------------------------------------------------

/** Exposed so tests can swap in fakes. */
export const runners = { cli: runCli };

/** Another agent answers: catch it up, run its CLI, add its reply to the transcript and save. */
async function externalTurn(
  args: Args, session: Session, credentials: oauth.Credentials | null, name: string, userInput: string | null,
  base: Message[], signal: AbortSignal | undefined, hooks: TurnHooks,
): Promise<void> {
  const state = room(session);
  const config = agentConfig(args, session, name);
  const known = state.agents[name] ?? { conversation: null, seen: 0 };
  const added: Message[] = userInput === null ? [] : [{ role: "user", content: userInput }];
  const transcript = [...base, ...added];
  const fresh = !known.conversation;
  const everyone = participants(args, session).filter((participant) => participant.available).map((participant) => participant.name);
  const prompt = promptFor(name, transcript, fresh ? 0 : known.seen, fresh, roomNote(name, everyone, process.cwd()));
  const recorder = new Recorder(ui.current());
  const saved = checkpointProfile(args, session, `before ${name}: ${prompt.split(/\s+/).join(" ").slice(-60)}`);
  const authMode = authModeOf(credentials);
  const save = (messages: Message[], conversation: string | null) => {
    state.agents[name] = { conversation, seen: messages.length };
    return saveSession(
      args.sessionsDir, session, sessionModel(args, authMode, session), authMode, messages, sessionEffort(args, session),
      profileName(args, session),
    );
  };
  let result: CliResult;
  try {
    result = await ui.use(recorder, () => runners.cli(name, prompt, known.conversation, config, process.cwd(), signal));
  } catch (error) {
    reportProfileChanges(saved, hooks);
    if (recorder.said.trim() || recorder.activity.length) {
      const reason = isInterrupt(error) ? "interrupted by the user" : errorText(error);
      const reply: Message = {
        role: "assistant", speaker: name, content: `${recorder.said.trim()}\n[hollow: ${name} stopped early: ${reason}]`.trim(),
      };
      if (recorder.activity.length) reply.activity = recorder.activity;
      await save([...transcript, reply], known.conversation);
    }
    throw error;
  }
  reportProfileChanges(saved, hooks);
  const reply: Message = { role: "assistant", speaker: name, content: result.text || recorder.said.trim() };
  if (recorder.activity.length) reply.activity = recorder.activity;
  await save([...transcript, reply], result.conversation ?? known.conversation);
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
  const state = room(session);
  if (hooks.from !== undefined) {
    for (const [name, known] of Object.entries(state.agents)) {
      if (known.seen > hooks.from) state.agents[name] = { conversation: null, seen: 0 }; // its conversation has what was dropped
    }
  }
  state.last = targets[targets.length - 1];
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
