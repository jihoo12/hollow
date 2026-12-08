import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { Interrupted } from "../src/abort.ts";
import * as agent from "../src/agent.ts";
import * as cli from "../src/cli.ts";
import * as delegates from "../src/delegates.ts";
import * as sessions from "../src/sessions.ts";
import * as storage from "../src/storage.ts";
import type { Message, ToolCall } from "../src/types.ts";
import * as ui from "../src/ui.ts";
import { capture, fakeChat, invoke, scriptLines, tempDir, useEnv } from "./helpers.ts";

// ---- parsers & CLI args ----------------------------------------------------------------------------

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
  const parser = new delegates.ClaudeParser();
  ui.use(frontend, () => {
    for (const event of claudeEvents("c-1", "ok", "ls")) parser.line(event);
  });
  assert.deepEqual(ui.use(frontend, () => parser.finish()), { text: "ok" });
  assert.deepEqual(events, [["toolCall", "bash", "ls"], ["toolResult", "bash", "out"], ["text", "o"], ["text", "k"], ["textEnd"]]);
  const denied = new delegates.ClaudeParser();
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
  const parser = new delegates.ClaudeParser();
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
  const parser = new delegates.AgyParser();
  ui.use(frontend, () => {
    for (const event of agyEvents("a-1", "fine", "pwd")) parser.line(event);
  });
  assert.deepEqual(ui.use(frontend, () => parser.finish()), { text: "fine" });
  assert.deepEqual(events, [
    ["toolCall", "bash", "pwd"], ["toolResult", "bash", "Command output:\nout\n"], ["text", "fine"], ["text", "\n"], ["textEnd"],
  ]);
  assert.throws(() => parser.line({ event: "result", result: { status: "ERROR", error: "quota" } }), /agy: quota/);
});

test("cliArgs builds normal and readonly flags for claude and agy", () => {
  const claudeNorm = delegates.cliArgs("claude", "do work", { command: "claude", model: "sonnet", args: ["--permission-mode", "acceptEdits"] }, false);
  assert.ok(claudeNorm.includes("--no-session-persistence"));
  assert.ok(claudeNorm.includes("--model") && claudeNorm.includes("sonnet"));
  assert.ok(claudeNorm.includes("acceptEdits"));

  const claudeRo = delegates.cliArgs("claude", "review", { command: "claude", model: null, args: ["--permission-mode", "acceptEdits"] }, true);
  assert.ok(claudeRo.includes("--permission-mode") && claudeRo.includes("plan"));
  assert.ok(!claudeRo.includes("acceptEdits"));

  const agyNorm = delegates.cliArgs("agy", "do work", { command: "agy", model: "gemini-x", args: ["--mode", "auto"] }, false);
  assert.ok(agyNorm.includes("--model") && agyNorm.includes("gemini-x"));
  assert.ok(agyNorm.includes("auto"));

  const agyRo = delegates.cliArgs("agy", "review", { command: "agy", model: null, args: ["--mode", "auto"] }, true);
  assert.ok(agyRo.includes("--mode") && agyRo.includes("plan"));
  assert.ok(agyRo.includes("--sandbox"));
  assert.ok(!agyRo.includes("auto"));
});

test("modelView strips display fields and maps legacy speaker replies cleanly", () => {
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

// ---- end-to-end delegation through hollow's task tool ----------------------------------------------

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

function taskCall(id: string, args: Record<string, unknown>): ToolCall {
  return { id, type: "function", function: { name: "task", arguments: JSON.stringify(args) } };
}

function setup(t: TestContext, agents: Record<string, unknown> = {}) {
  const root = tempDir(t);
  useEnv(t, root, { OPENAI_API_KEY: "test" });
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const profile = path.join(root, "profiles", "default");
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, "PROMPT.md"), "be helpful (delegates: {{delegates}})");
  const directory = path.join(root, "sessions");
  const configure = (config: Record<string, unknown>) =>
    fs.writeFileSync(path.join(profile, "config.json"), JSON.stringify({ agents: { ...config } }));
  configure(agents);
  return { root, bin, profile, directory, configure, run: (...args: string[]) => invoke("--sessions-dir", directory, ...args) };
}

test("hollow delegates to claude and agy via the task tool and stays in command", async (t) => {
  const { bin, profile, directory, configure, run } = setup(t);
  fs.mkdirSync(path.join(profile, "prompts"));
  fs.writeFileSync(path.join(profile, "prompts", "delegate.md"), "[delegate {{name}} · {{mode}}]\n");
  const claude = fakeCli(bin, "claude", [claudeEvents("c-1", "CLAUDE_REPORT: bug in auth.ts:42", "rg auth")]);
  const agy = fakeCli(bin, "agy", [agyEvents("a-1", "AGY_REVIEW: fix looks clean", "git diff")]);
  configure({
    claude: { command: claude, args: ["--permission-mode", "acceptEdits"] },
    agy: { command: agy, model: "gemini-x", args: ["--mode", "auto"] },
  });

  const seen: { messages: Message[]; agentsEnum: unknown }[] = [];
  fakeChat(t, (messages, options) => {
    const tSpec = options.tools?.find((s) => s.function.name === "task");
    const props = tSpec?.function.parameters.properties as Record<string, Record<string, unknown>> | undefined;
    seen.push({ messages: structuredClone(messages), agentsEnum: props?.agent?.enum });
    if (seen.length === 1) {
      return {
        tool_calls: [
          taskCall("t1", { agent: "claude", prompt: "Find the auth bug" }),
          taskCall("t2", { agent: "agy", readonly: true, prompt: "Review the diff" }),
        ],
      };
    }
    return { content: "Verified both reports and wrapped up." };
  });

  const { code, out, err } = await run("--json", "Fix auth and review");
  assert.equal(code, 0, err);

  // Prompt advertises installed delegates and task tool accepts hollow/claude/agy
  assert.match(seen[0].messages[0].content!, /delegates: claude, agy \(gemini-x\)/);
  assert.deepEqual(seen[0].agentsEnum, ["hollow", "claude", "agy"]);

  // Both delegates received their prompts with delegate.md note and expected flags
  const claudeCalls = calls(bin, "claude");
  assert.equal(claudeCalls.length, 1);
  assert.equal(claudeCalls[0].argv[1], "[delegate claude · read-write]\n\nFind the auth bug");
  assert.ok(claudeCalls[0].argv.includes("acceptEdits"));

  const agyCalls = calls(bin, "agy");
  assert.equal(agyCalls.length, 1);
  assert.equal(agyCalls[0].argv[1], "[delegate agy · read-only (do not modify files)]\n\nReview the diff");
  assert.ok(agyCalls[0].argv.includes("--mode") && agyCalls[0].argv.includes("plan"));
  assert.ok(agyCalls[0].argv.includes("--sandbox"));
  assert.ok(!agyCalls[0].argv.includes("auto"));

  // Hollow received both delegate reports as tool results and synthesized the final answer itself
  const toolResults = seen[1].messages.filter((m) => m.role === "tool").map((m) => m.content);
  assert.deepEqual(toolResults, ["CLAUDE_REPORT: bug in auth.ts:42", "AGY_REVIEW: fix looks clean"]);

  // --json streamed sub-agent events inside task_start..task_end
  const events = out.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(events.filter((e) => e.type === "task_start").length, 2);
  assert.equal(events.filter((e) => e.type === "task_end").length, 2);
  assert.equal(events.at(-1).type, "done");
  assert.equal(events.at(-1).answer, "Verified both reports and wrapped up.");

  // Saved session keeps delegate tool activity inside tool.subagent
  const saved = storage.loadSession(directory);
  const t1Msg = saved.messages.find((m) => m.tool_call_id === "t1")!;
  assert.equal(t1Msg.subagent?.[0].speaker, "claude");
  assert.deepEqual(t1Msg.subagent?.[0].activity, [{ name: "bash", detail: "rg auth", result: "out" }]);
  const t2Msg = saved.messages.find((m) => m.tool_call_id === "t2")!;
  assert.equal(t2Msg.subagent?.[0].speaker, "agy");
  assert.equal(t2Msg.subagent?.[0].activity?.[0].name, "bash");
});

test("missing or unknown delegate returns a tool error so hollow recovers on its own", async (t) => {
  const { bin, configure, run } = setup(t);
  configure({ claude: { command: path.join(bin, "does-not-exist") } });

  const seen: Message[][] = [];
  fakeChat(t, (messages) => {
    seen.push(structuredClone(messages));
    if (seen.length === 1) {
      return {
        tool_calls: [
          taskCall("t1", { agent: "claude", prompt: "help" }),
          taskCall("t2", { agent: "unknown", prompt: "help" }),
        ],
      };
    }
    return { content: "Handled it directly." };
  });

  const { code, out, err } = await run("do something");
  assert.equal(code, 0, err);
  assert.match(out, /Handled it directly/);
  const toolResults = seen[1].filter((m) => m.role === "tool").map((m) => String(m.content));
  assert.match(toolResults[0], /claude is not available/);
  assert.match(toolResults[1], /unknown agent 'unknown'/);
});

test("Stop kills a delegated external CLI and propagates interrupt", async (t) => {
  const { bin, directory, configure } = setup(t);
  const claude = fakeCli(bin, "claude", [claudeEvents("c-1", "never")]);
  configure({ claude: { command: claude, args: ["--hang"] } });
  fakeChat(t, { tool_calls: [taskCall("t1", { agent: "claude", prompt: "hang" })] });

  const args = cli.parseArgs(["--sessions-dir", directory]);
  const current = await sessions.activateSession(args, "api-key", null);
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Interrupted()), 300);
  const started = Date.now();
  await capture(() => assert.rejects(sessions.runSessionTurn(args, current, null, "go", controller.signal), Interrupted));
  assert.ok(Date.now() - started < 5000);
});

test("REPL /agents lists hollow and external delegate availability", async (t) => {
  const { bin, configure, run } = setup(t);
  const claude = fakeCli(bin, "claude", [claudeEvents("c-1", "ok")]);
  configure({ claude: { command: claude, model: "sonnet" }, agy: { command: path.join(bin, "nope") } });
  scriptLines(t, ["/agents", "/quit"]);
  const { code, out, err } = await run();
  assert.equal(code, 0, err);
  assert.match(out, /\* hollow\s+primary agent/);
  assert.match(out, /claude\s+delegate \(available\)\s+\(model sonnet\)/);
  assert.match(out, /agy\s+not found/);
});
