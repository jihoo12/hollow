/**
 * Where a turn's output goes: the terminal by default, or another front end such as the web UI.
 *
 * The agent, tools and retry helpers report through current() instead of printing, so a front end
 * only has to implement Frontend and run the turn inside use().
 */

import { AsyncLocalStorage } from "node:async_hooks";
import readline from "node:readline/promises";

export interface Frontend {
  text(chunk: string): void; // a piece of streamed model output
  textEnd(): void; // the streamed output is complete
  message(content: string): void; // model output that was not streamed
  toolCall(name: string, detail: string): void; // detail: the bash command, or the raw arguments
  confirm(signal?: AbortSignal): Promise<boolean>; // may the tool call just shown run?
  toolResult(name: string, result: string): void;
  notice(text: string): void; // a status line from the harness
  speaker?(name: string, first: boolean): void; // group chat: this agent speaks next (first: it answers the user)
  /**
   * A sub-agent starts (hollow's task tool, or a sub-agent another agent's CLI runs). Everything it does goes
   * to the front end returned, so the user can watch it, until close(). See subagent() for front ends without it.
   */
  subagent?(title: string): Subagent;
}

export interface Subagent extends Frontend {
  close(): void;
}

/** A sub-agent's front end: the parent's own, or one that marks its tool calls as the task's. */
export function subagent(parent: Frontend, title: string): Subagent {
  return parent.subagent?.(title) ?? new MarkedTask(parent);
}

/** For a front end that can't nest: the sub-agent's tool calls and notices, marked; its text left out. */
class MarkedTask implements Subagent {
  parent: Frontend;
  constructor(parent: Frontend) {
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
  close(): void {}
}

/** One line of a title, cut to fit a header. */
export function shortTitle(text: string, width = 80): string {
  const line = text.split(/\s+/).filter(Boolean).join(" ");
  const chars = Array.from(line);
  return chars.length <= width ? line : chars.slice(0, width - 1).join("") + "…";
}

/** Where printing goes. Tests swap these to capture output. */
export const stdio = {
  out: (text: string): void => void process.stdout.write(text),
  err: (text: string): void => void process.stderr.write(text),
};

export function print(text = ""): void {
  stdio.out(text + "\n");
}

export function eprint(text = ""): void {
  stdio.err(text + "\n");
}

export type Ask = (prompt: string) => Promise<string>;

export class EndOfInput extends Error {
  constructor() {
    super("end of input");
    this.name = "EndOfInput";
  }
}

/** Ask one question on the terminal (used when no REPL owns stdin). Rejects with EndOfInput on EOF. */
export function askOnce(prompt: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve, reject) => {
    let answered = false;
    rl.once("close", () => answered || reject(new EndOfInput()));
    rl.question(prompt).then((answer) => {
      answered = true;
      rl.close();
      resolve(answer);
    }, reject);
  });
}

/** The terminal: model text on stdout, tool calls and harness notices on stderr. */
export class Console implements Frontend {
  ask: Ask;

  constructor(ask: Ask = askOnce) {
    this.ask = ask;
  }

  text(chunk: string): void {
    stdio.out(chunk);
  }

  textEnd(): void {
    stdio.out("\n");
  }

  message(content: string): void {
    print(content);
  }

  toolCall(name: string, detail: string): void {
    eprint(name === "bash" ? `\n$ ${detail}` : `\n[${name}] ${detail}`);
  }

  async confirm(): Promise<boolean> {
    const answer = (await this.ask("Run? [y/N] ")).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  }

  toolResult(_name: string, result: string): void {
    eprint(result);
  }

  notice(text: string): void {
    eprint(`[${text}]`);
  }

  speaker(name: string, first: boolean): void {
    if (name !== "hollow" || !first) eprint(`\n── ${name} ──`);
  }

  subagent(title: string): Subagent {
    eprint(`\n┌─ task: ${shortTitle(title)}`);
    return new ConsoleTask(this);
  }
}

/** A sub-agent on the terminal: its text as it comes, its tool calls marked as the task's. */
class ConsoleTask implements Subagent {
  parent: Console;
  constructor(parent: Console) {
    this.parent = parent;
  }
  text(chunk: string): void {
    this.parent.text(chunk);
  }
  textEnd(): void {
    this.parent.textEnd();
  }
  message(content: string): void {
    this.parent.message(content);
  }
  toolCall(name: string, detail: string): void {
    this.parent.toolCall(`task › ${name}`, detail);
  }
  confirm(): Promise<boolean> {
    return this.parent.confirm();
  }
  toolResult(name: string, result: string): void {
    this.parent.toolResult(name, result);
  }
  notice(text: string): void {
    this.parent.notice(`task: ${text}`);
  }
  subagent(title: string): Subagent {
    return this.parent.subagent(title);
  }
  close(): void {
    eprint("└─ task done");
  }
}

/** --json: every event as one JSON object per line on stdout, for scripts. */
export class JsonLines implements Subagent {
  /** Inside a sub-agent: its id, added to every event. */
  task: string | null;
  private counter: { next: number };

  constructor(task: string | null = null, counter = { next: 1 }) {
    this.task = task;
    this.counter = counter;
  }

  emit(type: string, data: Record<string, unknown> = {}): void {
    stdio.out(JSON.stringify(this.task === null ? { type, ...data } : { type, ...data, task: this.task }) + "\n");
  }

  subagent(title: string): Subagent {
    const id = `t${this.counter.next++}`;
    this.emit("task_start", { id, title });
    return new JsonLines(id, this.counter);
  }

  close(): void {
    if (this.task !== null) this.emit("task_end");
  }

  text(chunk: string): void {
    this.emit("text", { text: chunk });
  }

  textEnd(): void {
    this.emit("text_end");
  }

  message(content: string): void {
    this.emit("message", { text: content });
  }

  toolCall(name: string, detail: string): void {
    this.emit("tool_call", { name, detail });
  }

  async confirm(): Promise<boolean> {
    return false; // --json refuses --confirm: there is nobody to ask
  }

  toolResult(name: string, result: string): void {
    this.emit("tool_result", { name, result });
  }

  notice(text: string): void {
    this.emit("notice", { text });
  }

  speaker(name: string): void {
    this.emit("speaker", { name });
  }
}

const storage = new AsyncLocalStorage<Frontend>();
export const defaultConsole = new Console();

export function current(): Frontend {
  return storage.getStore() ?? defaultConsole;
}

export function use<T>(frontend: Frontend, run: () => T): T {
  return storage.run(frontend, run);
}

/** Opens URLs in the user's browser. Tests replace open to follow the URL themselves. */
export const browser = { open: openUrl };

/** Open a URL in the user's browser, ignoring failures (the URL is always printed too). */
function openUrl(url: string): void {
  const command =
    process.platform === "darwin" ? ["open", url]
    : process.platform === "win32" ? ["cmd", "/c", "start", "", url]
    : ["xdg-open", url];
  import("node:child_process")
    .then(({ spawn }) => {
      const child = spawn(command[0], command.slice(1), { stdio: "ignore", detached: true });
      child.on("error", () => {});
      child.unref();
    })
    .catch(() => {});
}
