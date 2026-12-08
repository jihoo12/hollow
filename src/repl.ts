/** Interactive REPL and its slash commands. */

import readline from "node:readline";

import { Interrupted, interrupt, isInterrupt } from "./abort.ts";
import * as context from "./context.ts";
import * as graph from "./graph.ts";
import * as oauth from "./oauth.ts";
import { buildInitialMessages, MaxStepsReached } from "./agent.ts";
import { applySystemPrompt, createProfile, listProfiles, loadSystemPrompt, profileDir, profileName } from "./profiles.ts";
import {
  activateSession, authModeOf, EFFORT_LEVELS, normalizeEffort, printSessions, profileDiffText, replaceMessages,
  runSessionGraphBuild, runSessionMission, runSessionTurn, sessionDelegates, sessionEffort, sessionModel, showSessionId, undoProfile,
} from "./sessions.ts";
import type { Args, Session } from "./types.ts";
import { errorText } from "./types.ts";
import * as ui from "./ui.ts";

export const BLOCK = '"""';
export const PASTE_WAIT_MS = 30; // lines arriving this fast after Enter are part of a paste

/** Ctrl+C while writing a multi-line message: drop it, keep the REPL. */
export class Cancelled extends Error {}
/** Ctrl+D (or the end of piped input). */
export class EndOfInput extends ui.EndOfInput {}

export type Read = (prompt: string) => Promise<string>;
export type Pending = () => Promise<boolean>;

/** Where the REPL reads lines from. */
export interface Reader {
  read: Read;
  pending: Pending;
  onInterrupt: (() => void) | null;
  close(): void;
}

/** Makes the REPL's reader. Tests replace it to feed scripted lines. */
export const input = { reader: (): Reader => new LineReader() };

/**
 * Lines from stdin, one at a time. Typed-ahead and pasted lines queue up. Ctrl+C rejects the read in
 * progress with Interrupted, or (with no read waiting, e.g. during a turn) calls onInterrupt.
 */
export class LineReader implements Reader {
  rl: readline.Interface;
  tty: boolean;
  onInterrupt: (() => void) | null = null;
  private queue: string[] = [];
  private waiting: { resolve: (line: string) => void; reject: (error: Error) => void } | null = null;
  private closed = false;
  private arrived: (() => void) | null = null;

  constructor(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout) {
    this.tty = Boolean((input as NodeJS.ReadStream).isTTY);
    this.rl = readline.createInterface({ input, output, terminal: this.tty, historySize: 1000 });
    this.rl.on("line", (line) => {
      if (this.waiting) {
        const { resolve } = this.waiting;
        this.waiting = null;
        resolve(line);
      } else {
        this.queue.push(line);
        this.arrived?.();
      }
    });
    this.rl.on("close", () => {
      this.closed = true;
      this.arrived?.();
      if (this.waiting) {
        const { reject } = this.waiting;
        this.waiting = null;
        reject(new EndOfInput());
      }
    });
    this.rl.on("SIGINT", () => this.sigint()); // Ctrl+C typed on a terminal
    if (!this.tty) process.on("SIGINT", this.onSignal); // Ctrl+C with stdin piped in
  }

  private onSignal = () => this.sigint();

  sigint(): void {
    if (this.waiting) {
      const { reject } = this.waiting;
      this.waiting = null;
      if (this.tty) this.rl.write(null, { ctrl: true, name: "u" }); // drop the half-typed line
      reject(new Interrupted());
    }
    this.onInterrupt?.();
  }

  read: Read = (prompt) => {
    if (this.queue.length) return Promise.resolve(this.queue.shift()!);
    if (this.closed) return Promise.reject(new EndOfInput());
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject };
      this.rl.setPrompt(prompt);
      this.rl.prompt();
    });
  };

  /** True if more typed or pasted input is already waiting (on a terminal; piped lines are separate messages). */
  pending: Pending = async () => {
    if (!this.tty) return false;
    if (this.queue.length) return true;
    if (this.closed) return false;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, PASTE_WAIT_MS);
      this.arrived = done;
      function done() {
        clearTimeout(timer);
        resolve();
      }
    });
    this.arrived = null;
    return this.queue.length > 0;
  };

  close(): void {
    process.off("SIGINT", this.onSignal);
    this.rl.close();
  }
}

/**
 * Read one message, which may span lines:
 * - a line starting with three double quotes opens a block, closed by a line ending with them
 * - a line ending with a backslash continues on the next line
 * - lines pasted together are kept together
 */
export async function readMessage(read: Read, pending: Pending): Promise<string> {
  const first = await read("\n> ");
  if (first.trimStart().startsWith(BLOCK)) {
    const text = first.trimStart().slice(BLOCK.length);
    if (text.trimEnd().endsWith(BLOCK)) return text.trimEnd().slice(0, -BLOCK.length);
    const lines = text.trim() ? [text] : [];
    try {
      for (;;) {
        const line = await read("... ");
        if (line.trimEnd().endsWith(BLOCK)) {
          lines.push(line.trimEnd().slice(0, -BLOCK.length));
          break;
        }
        lines.push(line);
      }
    } catch (error) {
      if (isInterrupt(error)) throw new Cancelled();
      throw error;
    }
    return lines.join("\n").replace(/^\n+|\n+$/g, "");
  }
  const lines = [first];
  try {
    for (;;) {
      if (lines[lines.length - 1].endsWith("\\")) {
        lines[lines.length - 1] = lines[lines.length - 1].slice(0, -1);
        lines.push(await read("... "));
      } else if (await pending()) {
        lines.push(await read(""));
      } else {
        break;
      }
    }
  } catch (error) {
    if (isInterrupt(error)) throw new Cancelled();
    throw error;
  }
  return lines.join("\n");
}

export class Repl {
  args: Args;
  credentials: oauth.Credentials | null;
  authMode: string;
  session: Session;
  commands: Record<string, (argument: string, signal?: AbortSignal) => Promise<void> | void>;

  constructor(args: Args, credentials: oauth.Credentials | null, session: Session) {
    this.args = args;
    this.credentials = credentials;
    this.authMode = authModeOf(credentials);
    this.session = session;
    this.commands = {
      "/model": (argument) => this.model(argument),
      "/effort": (argument) => this.effort(argument),
      "/profile": (argument) => this.profile(argument),
      "/continue": (argument, signal) => this.continueTurn(argument, signal),
      "/sessions": () => printSessions(this.args.sessionsDir),
      "/resume": (argument) => this.switchSession(argument),
      "/new": () => this.switchSession(null),
      "/clear": () => this.clear(),
      "/context": () => ui.print(context.describe(this.session.messages)),
      "/graph": (argument, signal) => this.graphCommand(argument, signal),
      "/auto": (argument, signal) => this.autoCommand(argument, signal),
      "/agents": () => this.agents(),
      "/diff": () => ui.print(profileDiffText(this.args, this.session)),
      "/undo": async () => ui.eprint(`[${await undoProfile(this.args, this.session)}]`),
    };
  }

  async run(reader: Reader = input.reader()): Promise<void> {
    const console = new ui.Console(reader.read);
    const model = sessionModel(this.args, this.authMode, this.session);
    const effort = sessionEffort(this.args, this.session) ?? "default";
    ui.eprint(
      `hollow (${model}, ${this.authMode}, effort=${effort}, profile=${profileName(this.args, this.session)})  ` +
        "/auto  /model  /effort  /profile  /graph  /continue  /context  /diff  /undo  /agents  /sessions  /resume [id]  /new  /clear  /quit  " +
        '(multi-line: """ ... """ or end a line with \\)',
    );
    try {
      await ui.use(console, () => this.loop(reader));
    } finally {
      reader.close();
    }
  }

  /** Handle one line of input. Returns false to quit. */
  async handle(input: string, signal?: AbortSignal): Promise<boolean> {
    if (!input) return true;
    if (input === "/quit" || input === "/exit") return false;
    const space = input.indexOf(" ");
    const command = space < 0 ? input : input.slice(0, space);
    const argument = space < 0 ? "" : input.slice(space + 1).trim();
    const handler = Object.hasOwn(this.commands, command) ? this.commands[command] : null;
    if (handler) await handler(argument, signal);
    else await runSessionTurn(this.args, this.session, this.credentials, input, signal);
    return true;
  }

  private async loop(reader: Reader): Promise<void> {
    for (;;) {
      let input: string;
      try {
        input = (await readMessage(reader.read, reader.pending)).trim();
      } catch (error) {
        if (error instanceof Cancelled) {
          ui.eprint("\n[cancelled]");
          continue;
        }
        if (error instanceof ui.EndOfInput || isInterrupt(error)) {
          ui.print();
          return;
        }
        throw error;
      }
      const controller = new AbortController();
      reader.onInterrupt = () => interrupt(controller);
      try {
        if (!(await this.handle(input, controller.signal))) return;
      } catch (error) {
        if (isInterrupt(error)) ui.eprint("\n[interrupted]");
        else if (!(error instanceof MaxStepsReached)) ui.eprint(`[error] ${errorText(error)}`);
      } finally {
        reader.onInterrupt = null;
      }
    }
  }

  async model(argument: string): Promise<void> {
    if (argument) {
      this.args.model = argument;
      ui.eprint(`[model: ${argument}]`);
      return;
    }
    const current = sessionModel(this.args, this.authMode, this.session);
    ui.print(`model: ${current}`);
    if (!this.credentials) return;
    try {
      for (const [slug, name] of await oauth.listModels(this.credentials)) {
        const label = name !== slug ? `${slug}\t${name}` : slug;
        ui.print(`  ${slug === current ? "*" : " "} ${label}`);
      }
    } catch (error) {
      ui.eprint(`[could not list models: ${errorText(error)}]`);
    }
  }

  async effort(argument: string): Promise<void> {
    if (argument) {
      const normalized = normalizeEffort(argument);
      this.args.effort = normalized ?? "default";
      ui.eprint(`[effort: ${normalized ?? "default"}]`);
      return;
    }
    const current = sessionEffort(this.args, this.session) ?? "default";
    let choices: string[] = [...EFFORT_LEVELS];
    if (this.credentials) {
      try {
        const model = sessionModel(this.args, this.authMode, this.session);
        const supported = ((await oauth.supportedEfforts(this.credentials, model)) ?? []).filter((level) =>
          (EFFORT_LEVELS as readonly string[]).includes(level),
        );
        if (supported.length) choices = supported;
      } catch {
        // fall back to every level
      }
    }
    ui.print(`effort: ${current}  (choices: ${choices.join(", ")}, default)`);
  }

  async profile(argument: string): Promise<void> {
    const args = this.args;
    const parts = argument.split(/\s+/).filter(Boolean);
    const current = profileName(args, this.session);
    if (!parts.length) {
      for (const name of listProfiles(args.profilesDir).length ? listProfiles(args.profilesDir) : [current]) {
        ui.print(`  ${name === current ? "*" : " "} ${name}`);
      }
      return;
    }
    let name: string;
    if (parts[0] === "new") {
      if (parts.length !== 2 && parts.length !== 3) throw new Error("Usage: /profile new <name> [source]");
      const source = parts.length === 3 ? parts[2] : current;
      const sourceDir = profileDir({ profile: source, profilesDir: args.profilesDir });
      createProfile(args.profilesDir, parts[1], sourceDir);
      ui.eprint(`[created profile ${parts[1]} from ${source}]`);
      name = parts[1];
    } else if (parts.length === 1) {
      name = parts[0];
    } else {
      throw new Error("Usage: /profile [name | new <name> [source]]");
    }
    const previous = args.profile;
    args.profile = name;
    try {
      await applySystemPrompt(args, this.session);
    } catch (error) {
      args.profile = previous;
      throw error;
    }
    ui.eprint(`[profile: ${name}]`);
  }

  /** External coding agents available for hollow's task tool to delegate to. */
  agents(): void {
    ui.print(`  * hollow   primary agent`);
    for (const delegate of sessionDelegates(this.args, this.session)) {
      const state = delegate.available ? "delegate (available)" : `not found: ${delegate.command}`;
      ui.print(`    ${delegate.name.padEnd(8)} ${state}${delegate.model ? `  (model ${delegate.model})` : ""}`);
    }
    ui.print("hollow owns the conversation and delegates to installed agents via its task tool when helpful.");
  }

  async continueTurn(argument: string, signal?: AbortSignal): Promise<void> {
    const text = argument ? `continue: ${argument}` : "continue";
    await runSessionTurn(this.args, this.session, this.credentials, text, signal);
  }

  async switchSession(resume: string | null): Promise<void> {
    this.session = await activateSession(this.args, this.authMode, resume);
    showSessionId(this.session);
  }

  async clear(): Promise<void> {
    const initial = buildInitialMessages(await loadSystemPrompt(this.args, this.session));
    await replaceMessages(this.args, this.session, this.authMode, initial);
    ui.eprint("[cleared]");
  }

  async graphCommand(argument: string, signal?: AbortSignal): Promise<void> {
    const cwd = process.cwd();
    const trimmed = argument.trim();
    if (!trimmed || trimmed === "status") {
      const g = graph.loadGraph(cwd);
      if (g) await graph.saveGraph(g, cwd);
      ui.print(graph.formatGraphStatus(g, cwd));
      return;
    }
    const [sub, ...rest] = trimmed.split(/\s+/);
    const arg = rest.join(" ").trim();
    if (sub === "inspect" || sub === "show") {
      const g = graph.loadGraph(cwd);
      if (!g) throw new Error(`No architecture graph at ${graph.GRAPH_FILE}.`);
      if (!arg) throw new Error("Usage: /graph inspect <node-id>");
      ui.print(graph.formatNodeDetail(g, arg.toLowerCase(), cwd));
      return;
    }
    if (sub === "verify") {
      const g = graph.loadGraph(cwd);
      if (!g) throw new Error(`No architecture graph at ${graph.GRAPH_FILE}.`);
      const results = await graph.verifyGraph(g, cwd, { target: arg ? arg.toLowerCase() : null, timeout: this.args.timeout, signal });
      for (const r of results) ui.print(`${r.passed ? "PASS" : "FAIL"}  ${r.id}`);
      ui.print(`\n${graph.formatGraphStatus(g, cwd)}`);
      return;
    }
    if (sub === "build" || sub === "node") {
      let target: string | null = null;
      let instruction: string | undefined;
      let force = false;
      if (sub === "node") {
        const [nodeId, ...instrParts] = rest;
        if (!nodeId) throw new Error("Usage: /graph node <node-id> <instruction>");
        target = nodeId.toLowerCase();
        instruction = instrParts.join(" ").trim() || undefined;
        force = Boolean(instruction);
      } else {
        const flags = rest.filter((t) => t === "--force");
        force = flags.length > 0;
        const pos = rest.filter((t) => t !== "--force");
        target = pos[0] ? pos[0].toLowerCase() : null;
        if (pos.length > 1) instruction = pos.slice(1).join(" ").trim();
      }
      const report = await runSessionGraphBuild(this.args, this.session, this.credentials, {
        target,
        instruction,
        force,
        signal,
        onChange: (_g, event) => {
          if (!event?.node) return;
          if (event.kind === "node_cached") ui.eprint(`[graph] ● ${event.node}: cached (0 tokens)`);
          else if (event.kind === "node_start") ui.eprint(`[graph] ◉ ${event.node}: building...`);
          else if (event.kind === "node_verify") ui.eprint(`[graph] ◎ ${event.node}: verifying...`);
          else if (event.kind === "node_escalated") ui.eprint(`[graph] ▲ ${event.node}: escalated ${event.detail ?? ""}`);
          else if (event.kind === "node_done") ui.eprint(`[graph] ${event.status === "green" ? "●" : "✖"} ${event.node}: ${event.detail ?? event.status}`);
        },
      });
      ui.print(`\n${report.summary}\n\n${graph.formatGraphStatus(graph.loadGraph(cwd), cwd)}`);
      return;
    }
    throw new Error("Usage: /graph [status | inspect <id> | verify [id] | build [id] [--force] | node <id> <instruction>]");
  }

  async autoCommand(argument: string, signal?: AbortSignal): Promise<void> {
    const goal = argument.trim();
    if (!goal) throw new Error("Usage: /auto <goal>");
    const result = await runSessionMission(this.args, this.session, this.credentials, goal, { signal });
    ui.print(`\n${result.final_report}`);
  }
}
