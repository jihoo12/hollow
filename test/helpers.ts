/** Test helpers: temp folders, environment, captured output, fake model replies and a fake HTTP server. */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

import * as agent from "../src/agent.ts";
import * as cli from "../src/cli.ts";
import * as profiles from "../src/profiles.ts";
import type { ChatOptions } from "../src/llm.ts";
import type { ResponsesOptions } from "../src/oauth.ts";
import * as repl from "../src/repl.ts";
import type { Message } from "../src/types.ts";
import * as ui from "../src/ui.ts";

// Every test file runs in its own process: work in a scratch folder so nothing touches the repository
// (sessions default to ./.hollow, and cli.main reads ./.env).
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "hollow-cwd-")));
// New default profiles start from the one-line prompt, so tests see only the tools they write.
profiles.starter.dir = null;
// Nothing is piped in unless a test says so.
cli.io.readStdin = async () => null;

export function tempDir(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hollow-test-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Replace the whole environment for one test (HOME and the profiles folder point into root). */
export function useEnv(t: TestContext, root: string, env: Record<string, string> = {}): void {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, { HOME: root, PATH: saved.PATH ?? "", HOLLOW_PROFILES_DIR: path.join(root, "profiles") }, env);
  t.after(() => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  });
}

export function setEnv(t: TestContext, env: Record<string, string | undefined>): void {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

export async function capture<T>(run: () => Promise<T> | T): Promise<{ value: T; out: string; err: string }> {
  const saved = { ...ui.stdio };
  let out = "";
  let err = "";
  ui.stdio.out = (text) => void (out += text);
  ui.stdio.err = (text) => void (err += text);
  try {
    const value = await run();
    return { value, out, err };
  } finally {
    Object.assign(ui.stdio, saved);
  }
}

export async function invoke(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const { value, out, err } = await capture(() => cli.main(args));
  return { code: value, out, err };
}

export interface ChatCall {
  messages: Message[];
  options: ChatOptions;
}

type Reply = Partial<Message> | Error | ((messages: Message[], options: ChatOptions) => Partial<Message> | Promise<Partial<Message>>);

/** Answer model requests from replies, in order (the last one repeats). Returns the recorded calls. */
export function fakeChat(t: TestContext, ...replies: Reply[]): ChatCall[] {
  const calls: ChatCall[] = [];
  const saved = agent.providers.chat;
  agent.providers.chat = async (messages, options) => {
    calls.push({ messages: structuredClone(messages), options });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (reply instanceof Error) throw reply;
    const message = typeof reply === "function" ? await reply(messages, options) : reply;
    return { role: "assistant", ...message } as Message;
  };
  t.after(() => {
    agent.providers.chat = saved;
  });
  return calls;
}

export function fakeResponses(
  t: TestContext,
  reply: (messages: Message[], options: ResponsesOptions) => Partial<Message>,
): void {
  const saved = agent.providers.responses;
  agent.providers.responses = async (messages, options) => ({ role: "assistant", ...reply(messages, options) }) as Message;
  t.after(() => {
    agent.providers.responses = saved;
  });
}

/** Feed the REPL these lines, then end of input. A function entry is called instead (it may throw). */
export function scriptLines(t: TestContext, lines: (string | (() => string))[], pending: boolean[] = []): void {
  const saved = repl.input.reader;
  repl.input.reader = () => {
    const queue = [...lines];
    const waiting = [...pending];
    return {
      onInterrupt: null,
      read: async () => {
        if (!queue.length) throw new ui.EndOfInput();
        const next = queue.shift()!;
        return typeof next === "function" ? next() : next;
      },
      pending: async () => waiting.shift() ?? false,
      close: () => {},
    };
  };
  t.after(() => {
    repl.input.reader = saved;
  });
}

export function toolCall(id: string, command = "echo hi") {
  return { id, type: "function" as const, function: { name: "bash", arguments: JSON.stringify({ command }) } };
}

export function jwt(claims: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
}

export function sse(...events: unknown[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join("");
}

export interface Recorded {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface Scripted {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
}

/** A local HTTP server that answers with scripted responses (the last one repeats) and records requests. */
export async function fakeServer(t: TestContext, ...responses: Scripted[]): Promise<{ url: string; requests: Recorded[] }> {
  const requests: Recorded[] = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body });
    const scripted = responses[Math.min(requests.length - 1, responses.length - 1)] ?? {};
    response.writeHead(scripted.status ?? 200, { "Content-Type": "application/json", ...scripted.headers });
    response.end(scripted.body ?? "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address() as { port: number };
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

export const chatJson = (content: string) =>
  JSON.stringify({ choices: [{ message: { role: "assistant", content } }] });
