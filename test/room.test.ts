import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { Interrupted } from "../src/abort.ts";
import * as agent from "../src/agent.ts";
import * as room from "../src/room.ts";
import { NOTE_PREFIX } from "../src/context.ts";
import * as storage from "../src/storage.ts";
import type { Message, Session } from "../src/types.ts";
import * as ui from "../src/ui.ts";
import { capture, fakeChat, invoke, scriptLines, tempDir, useEnv } from "./helpers.ts";

const everyone = (available = true): room.Participant[] => [
  { name: "hollow", available: true, model: null, command: "" },
  { name: "claude", available, model: null, command: "claude" },
  { name: "agy", available, model: null, command: "agy" },
];

const session = (last = "hollow"): Session => ({
  id: "s", model: "m", auth_mode: "api-key", created_at: "", updated_at: null, messages: [], room: { last },
});

test("mentions: in order, once each, @all, and not inside code", () => {
  const names = ["hollow", "claude", "agy"];
  assert.deepEqual(room.mentions("@agy then @claude, and @agy again", names), ["agy", "claude"]);
  assert.deepEqual(room.mentions("hey @ALL", names), names);
  assert.deepEqual(room.mentions("mail me@claude.dev or `@agy` or\n```\n@hollow\n```", names), []);
  assert.deepEqual(room.mentions("@nobody", names), []);
});

test("routing: mentions choose, otherwise whoever was addressed last; missing agents are reported", () => {
  assert.deepEqual(room.route("@claude look", session(), everyone()), { targets: ["claude"], missing: [] });
  assert.deepEqual(room.route("go on", session("agy"), everyone()), { targets: ["agy"], missing: [] });
  assert.deepEqual(room.route("@all hi", session(), everyone(false)), { targets: ["hollow"], missing: ["claude", "agy"] });
});

test("the model sees other agents' replies as user messages, without display fields", () => {
  const messages: Message[] = [
    { role: "user", content: "hi" },
    { role: "assistant", speaker: "claude", content: "hello", activity: [{ name: "bash", detail: "ls", result: "a" }] },
    { role: "assistant", content: "mine" },
  ];
  assert.deepEqual(agent.modelView(messages), [
    { role: "user", content: "hi" },
    { role: "user", content: "[claude]: hello" },
    { role: "assistant", content: "mine" },
  ]);
});

test("an agent's brief: the shared record as said, context notes included, newest first within the budget", () => {
  const messages: Message[] = [
    { role: "system", content: "sys" },
    { role: "user", content: `${NOTE_PREFIX}Earlier: we picked the parser approach.` },
    { role: "user", content: "build it" },
    { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "bash", arguments: '{"command": "make"}' } }] },
    { role: "tool", tool_call_id: "1", content: "ok" },
    { role: "assistant", content: "Built. @claude please review" },
    { role: "assistant", speaker: "claude", content: "looks fine" },
  ];
  assert.equal(
    room.promptFor("NOTE", messages, 1_000),
    "NOTE\n\n[summary]: Earlier: we picked the parser approach.\n\n[user]: build it\n\n" +
      "[hollow]: Built. @claude please review\n\n[claude]: looks fine",
  );
  // over budget: the oldest go first, and the agent is told how many; the newest is always there
  assert.equal(room.brief(messages, 10), "[3 earlier messages left out]\n\n[claude]: looks fine");
  assert.equal(room.brief(messages, 1), "[3 earlier messages left out]\n\n[claude]: looks fine");
  assert.match(room.brief([{ role: "user", content: "y".repeat(10_000) }], 100_000), /^\[user\]: y{6000} …\[cut\]$/);
  assert.equal(room.promptFor("", [{ role: "user", content: "hi" }], 100), "[user]: hi");
});

// ---- parsers ----------------------------------------------------------------------------------------

function recorder() {
  const events: unknown[][] = [];
  const frontend: ui.Frontend = {
    text: (chunk) => void events.push(["text", chunk]),
    textEnd: () => void events.push(["textEnd"]),
    message: (content) => void events.push(["message", content]),
    toolCall: (name, detail) => void events.push(["toolCall", name, detail]),
    confirm: async () => true,
    toolResult: (name, result) => void events.push(["toolResult", name, result]),
    notice: (text) => void events.push(["notice", text]),
  };
  return { events, frontend };
}

const claudeEvents = (id: string, text: string, command?: string) => [
  { type: "system", subtype: "init", session_id: id },
  ...(command
    ? [
      { type: "assistant", session_id: id, parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command } }] } },
      { type: "user", session_id: id, parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "out", is_error: false }] } },
    ]
    : []),
  { type: "stream_event", session_id: id, parent_tool_use_id: null, event: { type: "message_start" } },
  { type: "stream_event", session_id: id, parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
  ...[...text].map((char) => ({
    type: "stream_event", session_id: id, parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: char } },
  })),
  { type: "stream_event", session_id: id, parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } },
  { type: "result", subtype: "success", session_id: id, result: text, is_error: false, permission_denials: [] },
];

const agyEvents = (id: string, text: string, command?: string) => [
  { event: "init", conversation_id: id, init: {} },
  ...(command
    ? [
      { event: "step_update", step_update: { conversation_id: id, step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: command } } } },
      { event: "step_update", step_update: { conversation_id: id, step_index: 1, state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: command }, output: "Command output:\r\nout\r\n" } } },
    ]
    : []),
  { event: "step_update", step_update: { conversation_id: id, step_index: 2, state: "ACTIVE", step_type: "agent_response", text_delta: text } },
  { event: "step_update", step_update: { conversation_id: id, step_index: 2, state: "DONE", step_type: "agent_response", text_delta: "\n" } },
  { event: "result", result: { conversation_id: id, status: "SUCCESS", response: `${text}\n` } },
];

test("claude's stream: text, tool calls and results", () => {
  const { events, frontend } = recorder();
  const parser = new room.ClaudeParser();
  ui.use(frontend, () => {
    for (const event of claudeEvents("c-1", "ok", "ls")) parser.line(event);
  });
  assert.deepEqual(ui.use(frontend, () => parser.finish()), { text: "ok" });
  assert.deepEqual(events, [["toolCall", "bash", "ls"], ["toolResult", "bash", "out"], ["text", "o"], ["text", "k"], ["textEnd"]]);
  const denied = new room.ClaudeParser();
  ui.use(frontend, () => denied.line({ type: "result", result: "", permission_denials: [{ tool_name: "Bash" }] }));
  assert.match(String(events.at(-1)![1]), /not allowed to use: Bash/);
});

test("claude's sub-agents: their work goes to a sub-agent front end until the Task call returns", () => {
  const { events, frontend } = recorder();
  const nesting: ui.Frontend = {
    ...frontend,
    subagent: (title) => {
      events.push(["subagent", title]);
      const tag = (name: string) => `sub:${name}`;
      return {
        text: (chunk) => void events.push([tag("text"), chunk]),
        textEnd: () => void events.push([tag("textEnd")]),
        message: (content) => void events.push([tag("message"), content]),
        toolCall: (name, detail) => void events.push([tag("toolCall"), name, detail]),
        confirm: async () => true,
        toolResult: (name, result) => void events.push([tag("toolResult"), name, result]),
        notice: (text) => void events.push([tag("notice"), text]),
        close: () => void events.push([tag("close")]),
      };
    },
  };
  const parser = new room.ClaudeParser();
  const task = { type: "tool_use", id: "T", name: "Task", input: { description: "find tests", prompt: "Find the tests." } };
  ui.use(nesting, () => {
    parser.line({ type: "assistant", parent_tool_use_id: null, message: { content: [task] } });
    parser.line({ type: "stream_event", parent_tool_use_id: "T", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } } });
    parser.line({ type: "assistant", parent_tool_use_id: "T", message: { content: [{ type: "text", text: "Looking." }, { type: "tool_use", id: "s1", name: "Bash", input: { command: "ls test" } }] } });
    parser.line({ type: "user", parent_tool_use_id: "T", message: { content: [{ type: "tool_result", tool_use_id: "s1", content: "a.test.ts" }] } });
    parser.line({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "T", content: [{ type: "text", text: "Found a.test.ts" }] }] } });
  });
  assert.deepEqual(events, [
    ["toolCall", "task", "Find the tests."],
    ["subagent", "find tests"],
    ["sub:message", "Looking."],
    ["sub:toolCall", "bash", "ls test"],
    ["sub:toolResult", "bash", "a.test.ts"],
    ["sub:close"],
    ["toolResult", "task", "Found a.test.ts"],
  ]);
});

test("agy's stream: text, tool calls and results", () => {
  const { events, frontend } = recorder();
  const parser = new room.AgyParser();
  ui.use(frontend, () => {
    for (const event of agyEvents("a-1", "fine", "pwd")) parser.line(event);
  });
  assert.deepEqual(ui.use(frontend, () => parser.finish()), { text: "fine" });
  assert.deepEqual(events, [
    ["toolCall", "bash", "pwd"], ["toolResult", "bash", "Command output:\nout\n"], ["text", "fine"], ["text", "\n"], ["textEnd"],
  ]);
  assert.throws(() => parser.line({ event: "result", result: { status: "ERROR", error: "quota" } }), /agy: quota/);
});

// ---- the room, end to end, with fake CLIs ------------------------------------------------------------

/**
 * A fake agent CLI: logs its arguments to <dir>/<name>.log (one JSON line per call) and prints the events in
 * <dir>/<name>.reply.json, a list of event lists used in turn (the last repeats).
 */
function fakeCli(dir: string, name: string, replies: unknown[][]): string {
  const file = path.join(dir, name);
  fs.writeFileSync(path.join(dir, `${name}.reply.json`), JSON.stringify(replies));
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
const fs = require("fs");
const log = ${JSON.stringify(path.join(dir, `${name}.log`))};
fs.appendFileSync(log, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + "\\n");
const calls = fs.readFileSync(log, "utf8").trim().split("\\n").length;
const replies = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dir, `${name}.reply.json`))}, "utf8"));
if (process.argv.includes("--hang")) setInterval(() => {}, 1000);
else for (const event of replies[Math.min(calls, replies.length) - 1]) console.log(JSON.stringify(event));
`,
    { mode: 0o755 },
  );
  return file;
}

function calls(dir: string, name: string): { argv: string[] }[] {
  const log = path.join(dir, `${name}.log`);
  return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
}

function setup(t: TestContext, agents: Record<string, unknown> = {}) {
  const root = tempDir(t);
  useEnv(t, root, { OPENAI_API_KEY: "test" });
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const profile = path.join(root, "profiles", "default");
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, "PROMPT.md"), "be helpful");
  const directory = path.join(root, "sessions");
  const configure = (config: Record<string, unknown>) =>
    fs.writeFileSync(path.join(profile, "config.json"), JSON.stringify({ agents: { ...config } }));
  configure(agents);
  return { root, bin, directory, configure, run: (...args: string[]) => invoke("--sessions-dir", directory, ...args) };
}

test("a group chat: mentions, hand-offs, briefs from the shared record, and the default speaker", async (t) => {
  const { bin, root, directory, configure, run } = setup(t);
  fs.mkdirSync(path.join(root, "profiles", "default", "prompts"));
  fs.writeFileSync(path.join(root, "profiles", "default", "prompts", "room.md"), "[room: {{name}} with {{others}}]\n");
  const claude = fakeCli(bin, "claude", [
    claudeEvents("c-1", "I looked. @hollow can you run the tests?", "ls"),
    claudeEvents("c-2", "Agreed with agy."),
  ]);
  const agy = fakeCli(bin, "agy", [agyEvents("a-1", "Tests look fine to me.")]);
  configure({ claude: { command: claude, args: ["--permission-mode", "acceptEdits"] }, agy: { command: agy, model: "gemini-x" } });
  const seen: Message[][] = [];
  fakeChat(t, (messages) => {
    seen.push(structuredClone(messages));
    return { content: "Tests pass." };
  });
  scriptLines(t, ["@claude check the code", "@agy what do you think?", "and the docs?", "@claude your view", "/agents", "/quit"]);
  const { code, out, err } = await run();
  assert.equal(code, 0, err);

  // 1: claude answers, then hands over to hollow, which sees claude's reply as a user message
  const claudeCalls = calls(bin, "claude");
  assert.equal(claudeCalls[0].argv[0], "-p");
  assert.equal(claudeCalls[0].argv[1], "[room: claude with hollow, agy]\n\n[user]: @claude check the code");
  assert.ok(claudeCalls[0].argv.includes("--permission-mode"));
  assert.match(err, /── claude ──[\s\S]*\$ ls[\s\S]*── hollow ──/);
  assert.deepEqual(seen[0].slice(1).map((m) => [m.role, m.content]), [
    ["user", "@claude check the code"],
    ["user", "[claude]: I looked. @hollow can you run the tests?"],
  ]);

  // 2: agy gets the room note and the record; its model is passed
  const agyCalls = calls(bin, "agy");
  const agyPrompt = agyCalls[0].argv[1];
  assert.match(agyPrompt, /^\[room: agy with hollow, claude\]\n\n\[user\]: @claude check the code/);
  assert.match(agyPrompt, /\[claude\]: I looked\.[\s\S]*\[hollow\]: Tests pass\.[\s\S]*\[user\]: @agy what do you think\?$/);
  assert.deepEqual(agyCalls[0].argv.slice(-2), ["--model", "gemini-x"]);

  // 3: no mention: agy, the agent addressed last, answers again: a fresh call with the whole record so far
  assert.equal(agyCalls.length, 2);
  assert.match(agyCalls[1].argv[1], /\[agy\]: Tests look fine to me\.\n\n\[user\]: and the docs\?$/);

  // 4: no conversation is ever resumed: everyone works from the one record
  for (const call of [...claudeCalls, ...agyCalls]) {
    assert.ok(!call.argv.includes("--resume") && !call.argv.includes("--conversation"));
  }
  assert.match(claudeCalls[1].argv[1], /\[claude\]: I looked\.[\s\S]*\[user\]: @claude your view$/);

  assert.match(out, /\* @claude/);
  const saved = storage.loadSession(directory);
  const speakers = saved.messages.filter((m) => m.role === "assistant").map((m) => m.speaker ?? "hollow");
  assert.deepEqual(speakers, ["claude", "hollow", "agy", "agy", "claude"]);
  assert.deepEqual(saved.messages[2].activity, [{ name: "bash", detail: "ls", result: "out" }]);
  assert.deepEqual(saved.room, { last: "claude" });
});

test("what hollow folds with its context tool is folded for the other agents too", async (t) => {
  const { bin, directory, configure, run } = setup(t);
  const claude = fakeCli(bin, "claude", [claudeEvents("c-1", "ok")]);
  configure({ claude: { command: claude } });
  storage.saveSession(directory, {
    id: "20261207-000000-aaaa", model: "m", auth_mode: "api-key", created_at: "", updated_at: null, messages: [],
  }, "m", "api-key", [
    { role: "system", content: "sys" },
    { role: "user", content: `${NOTE_PREFIX}We chose plan B after reading the logs.` },
    { role: "user", content: "next step?" },
    { role: "assistant", content: "Run the migration." },
  ]);
  const { code, err } = await run("-c", "@claude go on");
  assert.equal(code, 0, err);
  const prompt = calls(bin, "claude")[0].argv[1];
  assert.match(prompt, /^\[summary\]: We chose plan B after reading the logs\.\n\n\[user\]: next step\?/);
  assert.match(prompt, /\[user\]: @claude go on$/);
});

test("hand-offs stop at the limit, and a missing agent is reported", async (t) => {
  const { bin, root, configure, run } = setup(t);
  const claude = fakeCli(bin, "claude", [claudeEvents("c-1", "@agy your turn")]);
  const agy = fakeCli(bin, "agy", [agyEvents("a-1", "@claude no, yours")]);
  configure({ claude: { command: claude }, agy: { command: agy } });
  fs.writeFileSync(path.join(root, "profiles", "default", "config.json"), JSON.stringify({ handoffs: 3, agents: { claude: { command: claude }, agy: { command: agy } } }));
  const { code, err } = await run("@claude start");
  assert.equal(code, 0, err);
  assert.equal(calls(bin, "claude").length + calls(bin, "agy").length, 4); // the first answer plus 3 hand-offs
  assert.match(err, /hand-off limit \(3\) is reached/);

  configure({ claude: { command: path.join(bin, "nope") } });
  fakeChat(t, { content: "hollow here" });
  const missing = await run("@claude @hollow hello");
  assert.equal(missing.code, 0, missing.err);
  assert.match(missing.err, /claude is not available/);
});

test("Stop kills an agent's CLI; a failed agent leaves the conversation as it was", async (t) => {
  const { bin, directory, configure } = setup(t);
  const claude = fakeCli(bin, "claude", [claudeEvents("c-1", "never")]);
  configure({ claude: { command: claude, args: ["--hang"] } });
  const args = (await import("../src/cli.ts")).parseArgs(["--sessions-dir", directory]);
  const sessions = await import("../src/sessions.ts");
  const current = await sessions.activateSession(args, "api-key", null);
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Interrupted()), 300);
  const started = Date.now();
  await capture(() => assert.rejects(room.runRoomTurn(args, current, null, "@claude hi", controller.signal), Interrupted));
  assert.ok(Date.now() - started < 5000);
  assert.equal(current.updated_at, null); // nothing was said, so nothing was saved
});
