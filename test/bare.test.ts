import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";

import * as agent from "../src/agent.ts";
import * as cli from "../src/cli.ts";
import * as profiles from "../src/profiles.ts";
import * as tools from "../src/tools.ts";
import type { Message } from "../src/types.ts";
import { fakeChat, invoke, tempDir, toolCall, useEnv } from "./helpers.ts";

function setup(t: TestContext) {
  const root = tempDir(t);
  useEnv(t, root, { OPENAI_API_KEY: "test" });
  const sessionsDir = path.join(root, "sessions");
  const profilesDir = path.join(root, "profiles");
  return { root, sessionsDir, profilesDir };
}

test("bundled bare profile has zero prompts, zero hooks, and all tools", async (t) => {
  const { sessionsDir } = setup(t);
  delete process.env.HOLLOW_PROFILES_DIR;
  const bundled = path.join(profiles.BUNDLED_PROFILES_DIR, "bare");

  assert.equal(await profiles.loadSystemPrompt(cli.parseArgs(["--profile", "bare"])), "");
  assert.equal(await profiles.loadSystemPrompt(cli.parseArgs(["--profile", "bare", "--web"])), "");

  const promptFn = profiles.makePrompts(cli.parseArgs(["--profile", "bare"]));
  for (const name of ["subagent", "delegate", "recovery", "context-warn", "max-steps"]) {
    assert.equal(promptFn(name, { index: "I", tokens: "1", name: "claude", mode: "read-only", max_steps: "50" }), "");
  }

  const { specs, errors } = await tools.loadTools(bundled);
  assert.deepEqual(errors, []);
  assert.deepEqual(
    specs.map((spec) => spec.function.name).sort(),
    ["bash", "edit", "read", "search", "web_fetch", "web_search", "write"],
  );

  const seen: { messages: Message[]; toolNames: string[] }[] = [];
  fakeChat(t, (messages, options) => {
    seen.push({
      messages: structuredClone(messages),
      toolNames: (options.tools ?? []).map((spec) => spec.function.name).sort(),
    });
    return { content: "ok" };
  });

  const { code, out, err } = await invoke("--sessions-dir", sessionsDir, "--profile", "bare", "hello");
  assert.equal(code, 0, err);
  assert.equal(out, "ok\n");
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].messages, [{ role: "user", content: "hello" }]);
  assert.deepEqual(seen[0].toolNames, [
    "bash",
    "canvas",
    "context",
    "edit",
    "read",
    "search",
    "swarm",
    "task",
    "web_fetch",
    "web_search",
    "write",
  ]);
});

test("prompts:false and hooks:false suppress all system prompts, hooks, readonly/subagent notes, swarm prompts, and max-steps wrap-up", async (t) => {
  const { sessionsDir, profilesDir } = setup(t);
  const dir = path.join(profilesDir, "baretest");
  fs.mkdirSync(path.join(dir, "prompts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(dir, "PROMPT.md"), "You are a helpful assistant.");
  fs.writeFileSync(path.join(dir, "prompts", "subagent.md"), "Subagent instructions");
  fs.writeFileSync(path.join(dir, "prompts", "context-warn.md"), "[warn {{tokens}}]");
  fs.writeFileSync(path.join(dir, "prompts", "max-steps.md"), "Wrap up now");
  fs.writeFileSync(
    path.join(dir, "hooks", "block_all.ts"),
    'export const HOOK = { name: "block_all", description: "blocks everything" };\n' +
      'export function beforeTool() { return { action: "block", reason: "nope" }; }\n' +
      'export function afterTool() { return { append: "injected-by-hook" }; }\n',
  );
  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({ prompts: false, hooks: false, context_warn: 1 }),
  );

  // 1) Hook is skipped and context-warn is suppressed on tool calls
  const seen1: Message[][] = [];
  let step1 = 0;
  fakeChat(t, (messages) => {
    seen1.push(structuredClone(messages));
    step1++;
    if (step1 === 1) return { tool_calls: [toolCall("c1", "echo clean")] };
    return { content: "done" };
  });
  const r1 = await invoke("--sessions-dir", sessionsDir, "--profile", "baretest", "run it");
  assert.equal(r1.code, 0, r1.err);
  assert.equal(seen1[0].some((m) => m.role === "system"), false);
  const toolReply = seen1[1].find((m) => m.role === "tool");
  assert.ok(toolReply);
  assert.match(String(toolReply.content), /clean/);
  assert.doesNotMatch(String(toolReply.content), /hook:|warn/);

  // 2) readonly task filters write/edit without injecting any system/readonly prompt
  fs.cpSync(path.join(profiles.BUNDLED_PROFILES_DIR, "bare", "tools"), path.join(dir, "tools"), { recursive: true });
  const seenTask: { messages: Message[]; toolNames: string[] }[] = [];
  let step2 = 0;
  fakeChat(t, (messages, options) => {
    seenTask.push({
      messages: structuredClone(messages),
      toolNames: (options.tools ?? []).map((spec) => spec.function.name).sort(),
    });
    step2++;
    if (step2 === 1) {
      return {
        tool_calls: [
          {
            id: "t1",
            type: "function",
            function: { name: "task", arguments: JSON.stringify({ prompt: "inspect only", readonly: true }) },
          },
        ],
      };
    }
    if (step2 === 2) return { content: "sub-report" };
    return { content: "parent-done" };
  });
  const r2 = await invoke("--sessions-dir", sessionsDir, "--profile", "baretest", "delegate");
  assert.equal(r2.code, 0, r2.err);
  assert.equal(seenTask.length, 3);
  assert.deepEqual(seenTask[1].messages, [{ role: "user", content: "inspect only" }]);
  assert.ok(!seenTask[1].toolNames.includes("write"));
  assert.ok(!seenTask[1].toolNames.includes("edit"));
  assert.ok(seenTask[1].toolNames.includes("read"));

  // 3) swarm hollow worker gets zero system prompt and raw brief only
  const seenSwarm: Message[][] = [];
  let step3 = 0;
  fakeChat(t, (messages) => {
    seenSwarm.push(structuredClone(messages));
    step3++;
    if (step3 === 1) {
      return {
        tool_calls: [
          {
            id: "s1",
            type: "function",
            function: {
              name: "swarm",
              arguments: JSON.stringify({
                action: "launch",
                workers: [{ role: "scout", brief: "raw worker brief" }],
              }),
            },
          },
        ],
      };
    }
    if (step3 === 2) return { content: "worker-done" };
    return { content: "lead-done" };
  });
  const r3 = await invoke("--sessions-dir", sessionsDir, "--profile", "baretest", "swarm it");
  assert.equal(r3.code, 0, r3.err);
  assert.equal(seenSwarm.length, 3);
  assert.deepEqual(seenSwarm[1], [{ role: "user", content: "raw worker brief" }]);

  // 4) max_steps stops without injecting DEFAULT_MAX_STEPS_PROMPT or extra wrap-up call
  let calls4 = 0;
  fakeChat(t, () => {
    calls4++;
    return { tool_calls: [toolCall(`m${calls4}`, "echo loop")] };
  });
  const r4 = await invoke("--sessions-dir", sessionsDir, "--profile", "baretest", "--max-steps", "1", "loop");
  assert.equal(r4.code, 1);
  assert.equal(calls4, 1);
  assert.match(r4.err, /max_steps=1/);

  // sanity: MaxStepsReached is still used
  assert.ok(agent.MaxStepsReached);
});
