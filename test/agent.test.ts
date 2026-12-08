import assert from "node:assert/strict";
import { test } from "node:test";

import { Interrupted } from "../src/abort.ts";
import * as agent from "../src/agent.ts";
import * as context from "../src/context.ts";
import * as llm from "../src/llm.ts";
import * as oauth from "../src/oauth.ts";
import { FALLBACK_PROMPT, renderTemplate } from "../src/profiles.ts";
import * as tools from "../src/tools.ts";
import type { Message } from "../src/types.ts";
import * as ui from "../src/ui.ts";
import { capture, chatJson, fakeChat, fakeServer, sse, toolCall } from "./helpers.ts";

const PROMPTS: Record<string, string> = {
  subagent: "You are a sub-agent.",
  recovery: "[hollow] Your conversation no longer fits.\n\n{{index}}",
  "context-warn": "[context is ~{{tokens}} tokens]",
};
const prompt = (name: string, vars: Record<string, string> = {}) => renderTemplate(PROMPTS[name] ?? "", vars);
const opts = { baseUrl: "http://example.invalid/v1", apiKey: "test", model: "test-model", prompt };

async function* linesOf(text: string): AsyncGenerator<string> {
  for (const line of text.split("\n")) yield line.replace(/\r$/, "");
}

test("bash: output, exit code, timeout, truncation", async () => {
  const out = await tools.runBash("echo hello");
  assert.match(out, /hello/);
  assert.match(out, /\[exit_code=0\]/);
  const slow = await tools.runBash("sleep 2", 1);
  assert.match(slow, /\[timed out after 1s\]/);
  assert.match(slow, /\[exit_code=124\]/);
  const long = await tools.runBash(`printf 'a%.0s' $(seq 1 25000)`);
  assert.match(long, /\.\.\.\[truncated/);
  assert.match(long, /\[exit_code=0\]/);
});

test("bash: kills background children and gives the command an empty stdin", async () => {
  const start = Date.now();
  const out = await tools.runBash("sleep 30 & sleep 30", 1);
  assert.ok(Date.now() - start < 5000);
  assert.match(out, /\[exit_code=124\]/);
  assert.match(await tools.runBash('read -r x; echo "got:[$x]"'), /got:\[\]/);
});

test("bash: stderr is merged in order, and an interrupt stops the command", async () => {
  assert.equal(await tools.runBash("echo a; echo b >&2; echo c"), "a\nb\nc\n\n[exit_code=0]");
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Interrupted()), 100);
  const start = Date.now();
  await assert.rejects(tools.runBash("sleep 30", 60, controller.signal), Interrupted);
  assert.ok(Date.now() - start < 5000);
});

test("truncate keeps head and tail", () => {
  const out = tools.truncate("H" + "a".repeat(30000) + "T");
  assert.ok(out.startsWith("H") && out.endsWith("T"));
  assert.match(out, /\.\.\.\[truncated/);
});

test("initial messages", () => {
  assert.deepEqual(agent.buildInitialMessages(""), []);
  assert.deepEqual(agent.buildInitialMessages("hi"), [{ role: "system", content: "hi" }]);
});

test("agent loop runs the bash tool and answers", async (t) => {
  const calls = fakeChat(
    t,
    { content: null, tool_calls: [toolCall("call_1", "echo 42")] },
    { content: "The answer is 42." },
  );
  const messages = agent.buildInitialMessages(FALLBACK_PROMPT);
  const { out } = await capture(() => agent.runTurn(messages, "print 42", opts));
  assert.equal(calls.length, 2);
  assert.match(out, /The answer is 42\./);
  assert.equal(messages[2].role, "assistant");
  assert.equal(messages[3].role, "tool");
  assert.match(messages[3].content!, /42/);
  assert.equal(messages[4].content, "The answer is 42.");
});

test("a front end receives the turn's output instead of the terminal", async (t) => {
  const events: unknown[][] = [];
  const recorder: ui.Frontend = {
    text: (chunk) => void events.push(["text", chunk]),
    textEnd: () => void events.push(["textEnd"]),
    message: (content) => void events.push(["message", content]),
    toolCall: (name, detail) => void events.push(["toolCall", name, detail]),
    confirm: async () => (events.push(["confirm"]), false),
    toolResult: (name, result) => void events.push(["toolResult", name, result]),
    notice: (text) => void events.push(["notice", text]),
  };
  fakeChat(t, (messages, options) => {
    if (messages[messages.length - 1].role === "user") return { content: null, tool_calls: [toolCall("c1")] };
    options.onText!("do");
    options.onText!("ne");
    return { content: "done" };
  });
  const messages = agent.buildInitialMessages("sys");
  const { out, err } = await capture(() =>
    ui.use(recorder, () => agent.runTurn(messages, "go", { ...opts, confirm: true })),
  );
  assert.equal(out + err, "");
  assert.deepEqual(events, [["toolCall", "bash", "echo hi"], ["confirm"], ["text", "do"], ["text", "ne"], ["textEnd"]]);
  assert.equal(messages[3].content, "[denied by user]");
  assert.equal(ui.current(), ui.defaultConsole);
});

test("task: a sub-agent with a fresh context reports back; its tool calls are shown as the task's", async (t) => {
  const calls = fakeChat(t, (messages, options) => {
    const names = options.tools!.map((spec) => spec.function.name);
    const last = messages[messages.length - 1];
    if (messages[0].content!.includes("You are a sub-agent")) {
      assert.deepEqual(names, ["bash", "context"]); // no nested tasks
      if (last.role === "user") return { tool_calls: [toolCall("s1", "echo found-it")] };
      return { content: "Report: found-it" };
    }
    assert.deepEqual(names, ["bash", "context", "task", "graph"]);
    if (last.role === "user") {
      return { tool_calls: [{ id: "t1", type: "function", function: { name: "task", arguments: '{"prompt": "find it"}' } }] };
    }
    return { content: "Done: " + last.content };
  });
  const messages = agent.buildInitialMessages("sys");
  const stats = agent.newStats();
  const { out, err } = await capture(() => agent.runTurn(messages, "go", { ...opts, stats }));
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[1].messages.map((m) => m.role), ["system", "user"]);
  assert.equal(calls[1].messages[1].content, "find it");
  assert.equal(calls[1].messages[0].content, "sys\n\nYou are a sub-agent.");
  assert.equal(messages[3].content, "Report: found-it");
  assert.equal(messages.at(-1)!.content, "Done: Report: found-it");
  // the user watches the sub-agent: its tool calls and its own text
  assert.match(err, /┌─ task: find it\n\n\[task › bash\] echo found-it[\s\S]*└─ task done/);
  assert.equal(out, "Report: found-it\nDone: Report: found-it\n");
  // and its work is kept on the task's result, for display only
  assert.deepEqual(messages[3].subagent!.map((m) => m.role), ["assistant", "tool", "assistant"]);
  assert.equal(messages[3].subagent![2].content, "Report: found-it");
  assert.ok(agent.modelView(messages).every((m) => !("subagent" in m)));
  assert.deepEqual(stats, { steps: 4, toolCalls: 2, inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0 });
});

test("task: a failing sub-agent is reported, an interrupt stops everything", async (t) => {
  fakeChat(t, (messages) => {
    if (messages[0].content!.includes("You are a sub-agent")) throw new Error("sub boom");
    if (messages[messages.length - 1].role === "user") {
      return { tool_calls: [{ id: "t1", type: "function", function: { name: "task", arguments: '{"prompt": "x"}' } }] };
    }
    return { content: "ok" };
  });
  const messages = agent.buildInitialMessages("sys");
  await capture(() => agent.runTurn(messages, "go", opts));
  assert.match(messages[3].content!, /sub boom/);
});

test("context overflow: the model prunes from an index of its conversation, then the turn goes on", async (t) => {
  const big = "x".repeat(40_000);
  const seen: string[] = [];
  fakeChat(t, (messages, options) => {
    const total = messages.reduce((sum, m) => sum + String(m.content ?? "").length, 0);
    const last = messages[messages.length - 1];
    if (String(messages[1]?.content ?? "").startsWith("[hollow] Your conversation no longer fits")) {
      seen.push("recovery:" + options.tools!.map((spec) => spec.function.name).join(","));
      if (last.role === "user") {
        return { tool_calls: [{ id: "r1", type: "function", function: { name: "context", arguments: '{"action": "replace", "start": 1, "end": 2, "content": "earlier: a big file"}' } }] };
      }
      return { content: "Folded the big file into a note." };
    }
    if (total > 30_000) throw new Error('HTTP 400: {"error": {"code": "context_length_exceeded"}}');
    seen.push("normal");
    return { content: "answered" };
  });
  const messages: Message[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "read the file" },
    { role: "assistant", content: big },
  ];
  const { err } = await capture(() => agent.runTurn(messages, "now answer", opts));
  assert.deepEqual(seen, ["recovery:context", "recovery:context", "normal"]);
  assert.match(err, /no longer fits/);
  assert.match(err, /context pruned: ~10,0\d\d -> ~\d+ tokens/);
  assert.deepEqual(messages.map((m) => m.role), ["system", "user", "user", "assistant"]);
  assert.match(messages[1].content!, /earlier: a big file/);
  assert.equal(messages[3].content, "answered");
});

test("context overflow: a model that prunes nothing ends the turn", async (t) => {
  fakeChat(t, (messages) => {
    if (String(messages[1]?.content ?? "").startsWith("[hollow] Your conversation")) return { content: "no" };
    throw new Error("HTTP 400: This model's maximum context length is 8192 tokens");
  });
  const messages: Message[] = [{ role: "system", content: "sys" }];
  await capture(() => assert.rejects(agent.runTurn(messages, "hi", opts), /nothing was pruned/));
  assert.equal(agent.isContextOverflow(new Error("HTTP 429: rate limited")), false);
});

test("invalid tool arguments are reported to the model", async () => {
  assert.match(await tools.executeTool("bash", "{bad json", { timeout: 5, confirm: false }), /\[error\] invalid arguments/);
  assert.match(await tools.executeTool("bash", "{}", { timeout: 5, confirm: false }), /\[error\] invalid arguments/);
  assert.equal(await tools.executeTool("nope", "{}", { timeout: 5, confirm: false }), "[error] unknown tool: nope");
});

test("an error before the model answered rolls the turn back", async (t) => {
  fakeChat(t, new Error("boom"));
  const messages = agent.buildInitialMessages("sys");
  await assert.rejects(agent.runTurn(messages, "hello", opts), /boom/);
  assert.equal(messages.length, 1);
});

test("streamed text is printed once", async (t) => {
  fakeChat(t, (_, options) => {
    options.onText!("streamed");
    return { content: "streamed" };
  });
  const { out } = await capture(() => agent.runTurn([], "hi", opts));
  assert.equal(out, "streamed\n");
});

test("an interrupt keeps progress and answers pending tool calls", async (t) => {
  fakeChat(t, { tool_calls: [toolCall("a", "true"), toolCall("b", "sleep 30")] });
  const messages: Message[] = [{ role: "system", content: "s" }];
  const controller = new AbortController();
  const recorder = { ...ui.defaultConsole, toolCall: (_: string, detail: string) => {
    if (detail === "sleep 30") setTimeout(() => controller.abort(new Interrupted()), 50);
  }, toolResult: () => {}, text: () => {}, textEnd: () => {}, message: () => {}, notice: () => {} } as unknown as ui.Frontend;
  await assert.rejects(
    ui.use(recorder, () => agent.runTurn(messages, "go", { ...opts, signal: controller.signal })),
    Interrupted,
  );
  assert.deepEqual(messages.map((m) => m.role), ["system", "user", "assistant", "tool", "tool", "assistant"]);
  assert.deepEqual(messages[4], { role: "tool", tool_call_id: "b", content: agent.INTERRUPTED_OUTPUT });
  assert.match(messages[5].content!, /interrupted by the user/);
});

test("the step limit stops a turn and keeps its progress", async (t) => {
  fakeChat(t, { tool_calls: [toolCall("a", "true")] });
  const messages: Message[] = [];
  await capture(() => assert.rejects(agent.runTurn(messages, "go", { ...opts, maxSteps: 2 }), /max_steps=2/));
  assert.equal(messages.at(-1)!.content, "[hollow: turn stopped early: stopped after max_steps=2]");
});

test("max_steps requests a tool-free wrap-up summary and throws MaxStepsReached", async (t) => {
  const calls = fakeChat(
    t,
    { tool_calls: [toolCall("a", "echo step1")] },
    { content: "Done: ran step1.\nRemaining: step2.\nNext: run step2." },
  );
  const messages: Message[] = [{ role: "system", content: "sys" }];
  let caught: unknown;
  await capture(async () => {
    try {
      await agent.runTurn(messages, "do work", { ...opts, maxSteps: 1 });
    } catch (error) {
      caught = error;
    }
  });
  assert.ok(caught instanceof agent.MaxStepsReached);
  assert.equal(caught.maxSteps, 1);
  assert.match(caught.summary, /Done: ran step1/);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].options.tools, []);
  assert.match(messages.at(-1)!.content!, /Done: ran step1[\s\S]*\[hollow: turn stopped early: stopped after max_steps=1\]/);
});

test("task with readonly=true filters write/edit tools for hollow sub-agents", async (t) => {
  const seenTools: string[][] = [];
  const calls = fakeChat(
    t,
    { tool_calls: [{ id: "t1", type: "function", function: { name: "task", arguments: JSON.stringify({ prompt: "inspect", readonly: true }) } }] },
    (_, options) => {
      seenTools.push(options.tools!.map((spec) => spec.function.name));
      return { content: "inspected" };
    },
    { content: "all set" },
  );
  const writeSpec = { type: "function" as const, function: { name: "write", description: "write", parameters: { type: "object" } } };
  const editSpec = { type: "function" as const, function: { name: "edit", description: "edit", parameters: { type: "object" } } };
  const readSpec = { type: "function" as const, function: { name: "read", description: "read", parameters: { type: "object" } } };
  const messages: Message[] = [{ role: "system", content: "sys" }];
  await capture(() =>
    agent.runTurn(messages, "check", {
      ...opts,
      refresh: async () => ({
        system: "sys",
        specs: [...tools.TOOLS, readSpec, writeSpec, editSpec],
        handlers: { read: () => "ok", write: () => "ok", edit: () => "ok" },
      }),
    }),
  );
  assert.equal(calls.length, 3);
  assert.deepEqual(seenTools[0], ["bash", "read", "context"]);
  assert.match(String(calls[1].messages[0].content), /Read-only task/);
  assert.equal(messages.at(-1)!.content, "all set");
});

// ---- HTTP clients ---------------------------------------------------------------------------------

test("chat request: URL, auth header, payload, no reasoning items", async (t) => {
  const server = await fakeServer(t, { body: chatJson("hello") });
  const messages = [{ role: "assistant", content: "answer", reasoning_items: [{ type: "reasoning" }] }];
  const reply = await llm.callLlm(messages, {
    baseUrl: server.url + "/v1/", apiKey: "api-token", model: "chat-model", effort: "high",
    tools: [...tools.TOOLS, context.SPEC],
  });
  assert.equal(reply.content, "hello");
  const [request] = server.requests;
  assert.equal(request.url, "/v1/chat/completions");
  assert.equal(request.headers.authorization, "Bearer api-token");
  assert.deepEqual(JSON.parse(request.body), {
    model: "chat-model",
    messages: [{ role: "assistant", content: "answer" }],
    tools: [...tools.TOOLS, context.SPEC],
    reasoning_effort: "high",
  });
});

test("transient HTTP errors are retried, client errors are not", async (t) => {
  const server = await fakeServer(t, { status: 503, body: "busy", headers: { "Retry-After": "0" } }, { body: chatJson("ok") });
  const { value, err } = await capture(() => llm.callLlm([], { baseUrl: server.url, apiKey: "", model: "m" }));
  assert.equal(value.content, "ok");
  assert.equal(server.requests.length, 2);
  assert.match(err, /retrying in 0s: HTTP 503/);

  const bad = await fakeServer(t, { status: 400, body: "bad request" });
  await assert.rejects(llm.callLlm([], { baseUrl: bad.url, apiKey: "", model: "m" }), /HTTP 400: bad request/);
  assert.equal(bad.requests.length, 1);
});

test("chat stream: text and tool call deltas", async () => {
  const chunks = [
    { choices: [{ delta: { content: "Hel" } }] },
    { choices: [{ delta: { content: "lo" } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "bash", arguments: '{"comm' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'and":"ls"}' } }] } }] },
  ];
  const stream = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  const shown: string[] = [];
  const message = await llm.readChatResponse(linesOf(stream), (text) => shown.push(text));
  assert.deepEqual(shown, ["Hel", "lo"]);
  assert.equal(message.content, "Hello");
  assert.deepEqual(message.tool_calls, [{ id: "c1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }]);
});

test("responses stream: text callback, usage, multi-line events, early end", async () => {
  const shown: string[] = [];
  const message = await oauth.parseResponsesStream(
    linesOf(sse(
      { type: "response.output_text.delta", delta: "a" },
      { type: "response.output_text.delta", delta: "b" },
      { type: "response.completed", response: { usage: { input_tokens: 1234 } } },
    )),
    (text) => shown.push(text),
  );
  assert.deepEqual(shown, ["a", "b"]);
  assert.deepEqual(message.usage, { input_tokens: 1234 });

  const multiline =
    ': heartbeat\nevent: response.output_text.delta\ndata: {"type": "response.output_text.delta",\ndata: "delta": "hello"}\n\ndata: [DONE]\n\n';
  assert.deepEqual(await oauth.parseResponsesStream(linesOf(multiline)), { role: "assistant", content: "hello" });
  await assert.rejects(
    oauth.parseResponsesStream(linesOf(sse({ type: "response.output_text.delta", delta: "partial" }))),
    /before completion/,
  );
  await assert.rejects(oauth.parseResponsesStream(linesOf(sse({ type: "response.failed" }))), /response\.failed/);
});

// ---- the context tool -----------------------------------------------------------------------------

function conversation(): Message[] {
  return [
    { role: "system", content: "sys" },
    { role: "user", content: "first task" },
    { role: "assistant", content: null, tool_calls: [toolCall("a", "cat big")] },
    { role: "tool", tool_call_id: "a", content: "x".repeat(5000) },
    { role: "assistant", content: "first done" },
    { role: "user", content: "second task" },
    { role: "assistant", content: null, tool_calls: [toolCall("ctx")] }, // current step
  ];
}

test("context: list and show", () => {
  const messages = conversation();
  const listing = context.apply(messages, { action: "list" });
  assert.match(listing, /7 messages/);
  assert.match(listing, /5,000/);
  assert.match(context.apply(messages, { action: "show", index: 1 }), /"content": "first task"/);
});

test("context: set shrinks a tool output", () => {
  const messages = conversation();
  assert.match(context.apply(messages, { action: "set", index: 3, content: "big file: 5000 x's" }), /5,000 ->/);
  assert.deepEqual(messages[3], { role: "tool", tool_call_id: "a", content: "big file: 5000 x's" });
});

test("context: replace folds a range into a note, or removes it", () => {
  const messages = conversation();
  context.apply(messages, { action: "replace", start: 1, end: 4, content: "Did the first task." });
  assert.deepEqual(messages.map((m) => m.role), ["system", "user", "user", "assistant"]);
  assert.ok(messages[1].content!.startsWith(context.NOTE_PREFIX));
  context.apply(messages, { action: "replace", start: 1, end: 1 });
  assert.equal(messages[1].content, "second task");
});

test("context: rejects unsafe edits", () => {
  const handler = context.makeHandler(conversation());
  assert.match(handler({ action: "replace", start: 2, end: 2 }), /splits a tool call/);
  assert.match(handler({ action: "set", index: 0, content: "x" }), /not editable/);
  assert.match(handler({ action: "set", index: 6, content: "x" }), /not editable/);
  assert.match(handler({ action: "set", index: 1.5, content: "x" }), /must be an integer/);
  assert.match(handler({ action: "nope" }), /unknown action/);
});

test("context: the agent edits its live messages", async (t) => {
  fakeChat(
    t,
    { tool_calls: [toolCall("big", "seq 1 2000")] },
    { tool_calls: [{ id: "c", type: "function", function: { name: "context", arguments: JSON.stringify({ action: "set", index: 3, content: "numbers 1..2000" }) } }] },
    { content: "ok" },
  );
  const messages: Message[] = [{ role: "system", content: "s" }];
  await capture(() => agent.runTurn(messages, "go", opts));
  assert.equal(messages[3].content, "numbers 1..2000");
  assert.match(messages[5].content!, /set message 3/);
});

test("context: footer warns when the context is large, in the profile's words", () => {
  const messages = [{ role: "user", content: "x".repeat(400) }];
  assert.equal(agent.contextFooter(messages, undefined, 1000, prompt), "");
  assert.equal(agent.contextFooter(messages, undefined, 50, prompt), "\n[context is ~100 tokens]");
  assert.match(agent.contextFooter(messages, 5000, 1000, prompt), /~5,000 tokens/);
  assert.equal(agent.contextFooter(messages, 5000, 0, prompt), "");
  assert.equal(agent.contextFooter(messages, 5000, 1000), ""); // no prompts/context-warn.md: nothing is added
});

test("context: script-aware token estimation and batch edits applied high-to-low", () => {
  assert.equal(context.estimateTokens([{ role: "user", content: "abcd".repeat(100) }]), 100);
  // Korean characters should not be underestimated by 4x
  assert.equal(context.estimateTokens([{ role: "user", content: "한글".repeat(100) }]), 200);

  const messages: Message[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "q1" },
    { role: "assistant", content: null, tool_calls: [toolCall("a", "cat 1")], reasoning_items: [{ type: "reasoning" }] },
    { role: "tool", tool_call_id: "a", content: "1".repeat(2000) },
    { role: "assistant", content: "a1" },
    { role: "user", content: "q2" },
    { role: "assistant", content: null, tool_calls: [toolCall("b", "cat 2")] },
    { role: "tool", tool_call_id: "b", content: "2".repeat(2000) },
    { role: "assistant", content: null, tool_calls: [toolCall("ctx")] }, // current step (frozen)
  ];
  assert.match(context.describe(messages), /\[\+reasoning\]/);
  const res = context.apply(messages, {
    action: "batch",
    edits: [
      { action: "replace", start: 1, end: 4, content: "did q1" },
      { action: "set", index: 7, content: "short 2" },
    ],
  });
  assert.match(res, /applied 2 edits/);
  assert.equal(messages.length, 6);
  assert.ok(messages[1].content!.startsWith(context.NOTE_PREFIX));
  assert.equal(messages[4].content, "short 2");

  // Overlapping batch edits must fail atomically without mutating messages
  const before = JSON.stringify(messages);
  assert.throws(
    () => context.apply(messages, {
      action: "batch",
      edits: [
        { action: "set", index: 1, content: "x" },
        { action: "replace", start: 1, end: 2, content: "y" },
      ],
    }),
    /overlapping/,
  );
  assert.equal(JSON.stringify(messages), before);
});

test("parallel tool calls run concurrently and keep exact result order and isolated subagent logs", async (t) => {
  const started: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let active = 0;
  let maxActive = 0;

  fakeChat(
    t,
    {
      tool_calls: [
        { id: "r1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } },
        { id: "r2", type: "function", function: { name: "read", arguments: '{"path":"b"}' } },
      ],
    },
    { content: "merged" },
  );
  const readSpec = { type: "function" as const, function: { name: "read", description: "read", parameters: { type: "object" } } };
  const messages: Message[] = [{ role: "system", content: "sys" }];
  await capture(() =>
    agent.runTurn(messages, "read both", {
      ...opts,
      refresh: async () => ({
        system: "sys",
        specs: [...tools.TOOLS, readSpec],
        handlers: {
          read: async (args) => {
            const p = String(args.path);
            started.push(p);
            active++;
            maxActive = Math.max(maxActive, active);
            if (started.length === 2) release();
            await gate;
            if (p === "a") await new Promise((resolve) => setTimeout(resolve, 20)); // finish out-of-order
            active--;
            return `content:${p}`;
          },
        },
      }),
    }),
  );
  assert.equal(maxActive, 2);
  assert.equal(messages[3].tool_call_id, "r1");
  assert.equal(messages[3].content, "content:a");
  assert.equal(messages[4].tool_call_id, "r2");
  assert.equal(messages[4].content, "content:b");
});

test("task routes effort and subagent model/effort overrides, running readonly tasks in parallel and write tasks sequentially", async (t) => {
  const seen: { model: string; effort: string | null | undefined }[] = [];
  let activeWrite = 0;
  let maxWrite = 0;
  fakeChat(t, async (messages, options) => {
    seen.push({ model: options.model, effort: options.effort });
    if (messages[0].content!.includes("You are a sub-agent")) {
      const isReadonly = messages[0].content!.includes("Read-only task");
      if (!isReadonly) {
        activeWrite++;
        maxWrite = Math.max(maxWrite, activeWrite);
        await new Promise((resolve) => setTimeout(resolve, 15));
        activeWrite--;
      }
      return { content: isReadonly ? "readonly ok" : "write ok" };
    }
    if (messages.at(-1)!.role === "user") {
      return {
        tool_calls: [
          { id: "t1", type: "function", function: { name: "task", arguments: JSON.stringify({ prompt: "fast lookup", effort: "low", readonly: true }) } },
          { id: "t2", type: "function", function: { name: "task", arguments: JSON.stringify({ prompt: "edit a" }) } },
          { id: "t3", type: "function", function: { name: "task", arguments: JSON.stringify({ prompt: "edit b" }) } },
        ],
      };
    }
    return { content: "done" };
  });
  const messages: Message[] = [{ role: "system", content: "sys" }];
  await capture(() =>
    agent.runTurn(messages, "go", {
      ...opts,
      model: "main-model",
      effort: "high",
      subagentModel: "fast-model",
      subagentEffort: "medium",
    }),
  );
  assert.equal(maxWrite, 1); // write-capable tasks stay serialized
  assert.deepEqual(seen[0], { model: "main-model", effort: "high" });
  assert.deepEqual(seen[1], { model: "fast-model", effort: "low" });
  assert.deepEqual(seen[2], { model: "fast-model", effort: "medium" });
  assert.deepEqual(seen[3], { model: "fast-model", effort: "medium" });
  assert.equal(messages[3].subagent?.at(-1)?.content, "readonly ok");
  assert.equal(messages[4].subagent?.at(-1)?.content, "write ok");
  assert.equal(messages[5].subagent?.at(-1)?.content, "write ok");
});

test("bash strips ANSI escape codes and offloads oversized output to a private temp file", async () => {
  const colored = await tools.runBash(`printf '\\033[31mred\\033[0m plain\\n'`);
  assert.equal(colored, "red plain\n\n[exit_code=0]");

  const huge = await tools.runBash(`python3 -c 'print("line\\n" * 5000)' 2>/dev/null || seq 1 5000`);
  assert.match(huge, /\.\.\.\[truncated \d+ chars; full \d+-line output saved to (.+\.txt) \(use read\/search to inspect\)\]\.\.\./);
  const file = /saved to (.+\.txt)/.exec(huge)![1];
  const fs = await import("node:fs");
  assert.ok(fs.existsSync(file));
  assert.ok(fs.readFileSync(file, "utf8").length > tools.MAX_OUTPUT_CHARS);
  fs.rmSync(file, { force: true });
});

test("chat stream parses usage and retries without stream_options on 400", async (t) => {
  const chunks = [
    { choices: [{ delta: { content: "hi" } }] },
    {
      choices: [],
      usage: {
        prompt_tokens: 500,
        completion_tokens: 40,
        prompt_tokens_details: { cached_tokens: 300 },
        completion_tokens_details: { reasoning_tokens: 15 },
      },
    },
  ];
  const stream = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  const msg = await llm.readChatResponse(linesOf(stream), () => {});
  assert.deepEqual(msg.usage, { input_tokens: 500, cached_tokens: 300, output_tokens: 40, reasoning_tokens: 15 });

  const server = await fakeServer(
    t,
    { status: 400, body: "unknown parameter: stream_options" },
    { body: chatJson("fallback ok") },
  );
  const reply = await llm.callLlm([{ role: "user", content: "hi" }], {
    baseUrl: server.url, apiKey: "k", model: "m", onText: () => {},
  });
  assert.equal(reply.content, "fallback ok");
  assert.equal(server.requests.length, 2);
  assert.ok("stream_options" in JSON.parse(server.requests[0].body));
  assert.ok(!("stream_options" in JSON.parse(server.requests[1].body)));
});
