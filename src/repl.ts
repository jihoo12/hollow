/** Interactive REPL and its slash commands. */

import readline from "node:readline";

import { Interrupted, interrupt, isInterrupt } from "./abort.ts";
import * as canvasMod from "./canvas.ts";
import * as context from "./context.ts";
import * as feedback from "./feedback.ts";
import * as oauth from "./oauth.ts";
import { buildInitialMessages, MaxStepsReached } from "./agent.ts";
import { applySystemPrompt, createProfile, listProfiles, loadSystemPrompt, profileDir, profileName } from "./profiles.ts";
import * as ram from "./ram.ts";
import * as swarmMod from "./swarm.ts";
import {
  activateSession, authModeOf, EFFORT_LEVELS, normalizeEffort, printSessions, profileDiffText, replaceMessages,
  runSessionTurn, sessionDelegates, sessionEffort, sessionModel, showSessionId, undoProfile, checkoutTurn, describeTree,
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
      "/tree": () => ui.print(describeTree(this.session)),
      "/checkout": (argument) => this.checkout(argument),
      "/context": () => ui.print(context.describe(this.session.messages)),
      "/ram": () => ui.print(ram.describeRam(this.session)),
      "/mount": (argument) => this.mount(argument),
      "/unmount": (argument) => this.unmount(argument),
      "/pin": (argument) => this.pin(argument),
      "/mute": (argument) => this.toggleMute(argument, true),
      "/unmute": (argument) => this.toggleMute(argument, false),
      "/dedupe": () => this.dedupe(),
      "/canvas": (argument) => this.canvasCmd(argument),
      "/swarm": () => ui.print(swarmMod.describeSwarm(swarmMod.ensureSwarm(this.session))),
      "/agents": () => this.agents(),
      "/diff": () => ui.print(profileDiffText(this.args, this.session)),
      "/feedback": () => ui.print(feedback.describeSession(this.session)),
      "/undo": async () => ui.eprint(`[${await undoProfile(this.args, this.session)}]`),
    };
  }

  async run(reader: Reader = input.reader()): Promise<void> {
    const console = new ui.Console(reader.read);
    const model = sessionModel(this.args, this.authMode, this.session);
    const effort = sessionEffort(this.args, this.session) ?? "default";
    ui.eprint(
      `hollow (${model}, ${this.authMode}, effort=${effort}, profile=${profileName(this.args, this.session)})  ` +
        "/model  /effort  /profile  /continue  /canvas  /swarm  /ram  /mount  /pin  /mute  /dedupe  /context  /diff  /undo  /feedback  /agents  /tree  /checkout <turn>  /sessions  /resume [id]  /new  /clear  /quit  " +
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

  async checkout(argument: string): Promise<void> {
    const id = argument.trim().toUpperCase();
    if (!id) return ui.print(describeTree(this.session));
    await checkoutTurn(this.args, this.session, this.authMode, id);
    ui.eprint(`[now at ${id}: the next message continues from it]`);
  }

  async clear(): Promise<void> {
    const initial = buildInitialMessages(await loadSystemPrompt(this.args, this.session));
    this.session.slots = [];
    delete this.session.cache_state;
    delete this.session.canvas;
    delete this.session.swarm;
    delete this.session.tree;
    await replaceMessages(this.args, this.session, this.authMode, initial);
    ui.eprint("[cleared]");
  }

  async canvasCmd(argument: string): Promise<void> {
    const canvas = canvasMod.ensureCanvas(this.session);
    const parts = argument.split(/\s+/).filter(Boolean);
    if (!parts.length) {
      ui.print(canvasMod.renderOutline(canvas));
      return;
    }
    if (parts[0] === "export") {
      const { mdPath, jsonPath } = canvasMod.exportCanvas(canvas, process.cwd(), parts[1]);
      ui.eprint(`[exported canvas to ${mdPath} and ${jsonPath}]`);
      return;
    }
    if (parts[0] === "mount") {
      const pinned = parts.includes("--pin");
      const ids = parts.slice(1).filter((p) => p !== "--pin");
      if (!ids.length) throw new Error("Usage: /canvas mount <id...> [--pin]");
      const slot = ram.mountCanvasSlot(ram.ensureSlots(this.session), ids, canvas, { pinned });
      await this.persistRam();
      ui.eprint(`[mounted canvas [${ids.join(",")}] as ${slot.id}]`);
      return;
    }
    ui.print(canvasMod.renderOutline(canvas, { focus: parts[0], depth: 2 }));
  }

  private async persistRam(): Promise<void> {
    await replaceMessages(this.args, this.session, this.authMode, this.session.messages);
  }

  async mount(argument: string): Promise<void> {
    const parts = argument.split(/\s+/).filter(Boolean);
    if (!parts.length) throw new Error("Usage: /mount <path> [start-end] [--pin]");
    const pinned = parts.includes("--pin");
    const positional = parts.filter((p) => p !== "--pin");
    let startLine: number | undefined;
    let endLine: number | undefined;
    if (positional[1] && /^\d+-\d+$/.test(positional[1])) {
      const [s, e] = positional[1].split("-").map(Number);
      startLine = s;
      endLine = e;
    }
    const slots = ram.ensureSlots(this.session);
    const slot = ram.mountFileSlot(slots, positional[0], process.cwd(), { startLine, endLine, pinned });
    const deduped = ram.dedupeStaleReads(this.session.messages, slots, process.cwd());
    await this.persistRam();
    const extra = deduped.mutedCount ? `, deduped ${deduped.mutedCount} stale read(s)` : "";
    ui.eprint(`[mounted ${slot.path} as ${slot.id}${extra}]`);
  }

  async unmount(argument: string): Promise<void> {
    if (!argument) throw new Error("Usage: /unmount <id|path|title>");
    const removed = ram.unmountSlot(ram.ensureSlots(this.session), argument);
    if (!removed) throw new Error(`No mounted slot matches '${argument}'.`);
    await this.persistRam();
    ui.eprint(`[unmounted ${removed.path ?? removed.title}]`);
  }

  async pin(argument: string): Promise<void> {
    if (!argument) throw new Error("Usage: /pin <title> :: <content>  or  /pin <content>");
    const sep = argument.indexOf("::");
    const title = sep >= 0 ? argument.slice(0, sep).trim() : "Note";
    const content = sep >= 0 ? argument.slice(sep + 2).trim() : argument;
    const slot = ram.upsertNoteSlot(ram.ensureSlots(this.session), { title, content, pinned: true });
    await this.persistRam();
    ui.eprint(`[pinned '${slot.title}' (${slot.id})]`);
  }

  async toggleMute(argument: string, mute: boolean): Promise<void> {
    if (!argument) throw new Error(`Usage: /${mute ? "mute" : "unmute"} <index | start..end${mute ? "" : " | all"}>`);
    if (!mute && argument.toLowerCase() === "all") {
      const count = ram.unmuteAll(this.session.messages);
      await this.persistRam();
      ui.eprint(`[unmuted ${count} message(s)]`);
      return;
    }
    const range = /^(\d+)\.\.(\d+)$/.exec(argument);
    if (range) {
      const count = ram.setRangeMuted(this.session.messages, Number(range[1]), Number(range[2]), mute);
      await this.persistRam();
      ui.eprint(`[${mute ? "muted" : "unmuted"} ${count} message(s)]`);
      return;
    }
    const idx = Number(argument);
    if (!Number.isInteger(idx)) throw new Error(`Expected message index or start..end, got '${argument}'.`);
    ram.setMessageMuted(this.session.messages, idx, mute);
    await this.persistRam();
    ui.eprint(`[${mute ? "muted" : "unmuted"} message ${idx}]`);
  }

  async dedupe(): Promise<void> {
    const res = ram.dedupeStaleReads(this.session.messages, ram.ensureSlots(this.session), process.cwd());
    if (res.mutedCount) await this.persistRam();
    ui.eprint(
      res.mutedCount
        ? `[deduped ${res.mutedCount} stale read(s), ~${res.savedTokens.toLocaleString("en-US")} tok saved]`
        : "[no stale duplicate reads]",
    );
  }
}
