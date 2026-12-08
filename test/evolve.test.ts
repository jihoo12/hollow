/** Tests for Guard/Hook Gene runtime, Autopoietic Pareto Evolution Engine, Trace-to-Eval Distiller, and Web APIs. */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import * as agent from "../src/agent.ts";
import * as checkpoints from "../src/checkpoints.ts";
import * as cli from "../src/cli.ts";
import * as distill from "../src/distill.ts";
import * as evals from "../src/evals.ts";
import * as evolve from "../src/evolve.ts";
import * as hooks from "../src/hooks.ts";
import * as profiles from "../src/profiles.ts";
import * as storage from "../src/storage.ts";
import { WebApp } from "../src/web.ts";
import { fakeChat, tempDir, toolCall, useEnv } from "./helpers.ts";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

test("hooks runtime: beforeTool blocks/modifies, afterTool appends feedback, and broken hooks surface in profile_errors", async (t) => {
  const root = tempDir(t);
  useEnv(t, root, { OPENAI_API_KEY: "test-key" });
  const profDir = path.join(root, "profiles", "default");
  fs.mkdirSync(path.join(profDir, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(profDir, "PROMPT.md"), "Base prompt.\n{{profile_errors}}\n");

  // 1. Deterministic guard hook: blocks 'rm -rf', rewrites 'echo raw' -> 'echo guarded', appends marker on afterTool
  fs.writeFileSync(
    path.join(profDir, "hooks", "safety_and_verify.ts"),
    `
export const HOOK = { name: "safety_and_verify", description: "Blocks destructive commands and appends verify tag" };
export function beforeTool(ctx) {
  if (ctx.tool === "bash" && String(ctx.args.command || "").includes("rm -rf")) {
    return { action: "block", reason: "Destructive rm -rf blocked by guard hook" };
  }
  if (ctx.tool === "bash" && ctx.args.command === "echo raw") {
    return { action: "allow", args: { command: "echo guarded" }, note: "rewrote raw command" };
  }
}
export function afterTool(ctx) {
  if (ctx.tool === "bash" && !ctx.error) {
    return { append: "verified-exit-0" };
  }
}
`,
  );
  // 2. Broken hook file: must not crash, must report in errors
  fs.writeFileSync(path.join(profDir, "hooks", "broken.ts"), `export const HOOK = { name: "broken" }; // missing before/after`);

  const loaded = await hooks.loadHooks(profDir);
  assert.equal(loaded.hooks.length, 1);
  assert.equal(loaded.hooks[0].name, "safety_and_verify");
  assert.equal(loaded.errors.length, 1);
  assert.match(loaded.errors[0], /hooks\/broken\.ts/);

  // Inspect 4-layer genome complexity
  const snap = hooks.inspectGenome(profDir);
  assert.equal(snap.layers.hook.length, 2);
  assert.ok(snap.complexity.hookCount === 2);
  assert.ok(snap.complexity.codeRatio > 0.5);

  // Run through agent.runTurn with makeRefresh so hooks fire live
  const args = cli.parseArgs(["--profiles-dir", path.join(root, "profiles"), "--api-key", "test-key"]);
  const session = storage.newSession("fake", "api-key", []);
  const refresh = profiles.makeRefresh(args, session, root);
  const messages = agent.buildInitialMessages((await refresh()).system);
  assert.match(String(messages[0].content), /hooks\/broken\.ts/);

  let step = 0;
  fakeChat(t, () => {
    step++;
    if (step === 1) return { content: null, tool_calls: [toolCall("c1", "rm -rf /tmp/nope")] };
    if (step === 2) return { content: null, tool_calls: [toolCall("c2", "echo raw")] };
    return { content: "all checked" };
  });

  await agent.runTurn(messages, "test hooks", {
    baseUrl: "http://fake",
    apiKey: "test-key",
    model: "fake",
    refresh,
    cwd: root,
  });

  const toolMsgs = messages.filter((m) => m.role === "tool").map((m) => String(m.content));
  assert.equal(toolMsgs.length, 2);
  assert.match(toolMsgs[0], /\[hook:safety_and_verify blocked\].*Destructive rm -rf/);
  assert.match(toolMsgs[1], /guarded/);
  assert.match(toolMsgs[1], /rewrote raw command/);
  assert.match(toolMsgs[1], /\[hook:safety_and_verify\] verified-exit-0/);
});

test("evolve math: KV-cache effective cost, Pareto frontier dominance, and anti-overfitting reward-hacking gate", () => {
  // Effective cost gives 90% discount to cached input tokens and 4x weight to output tokens
  const uncachedCost = evolve.computeEffectiveCost(10_000, 0, 500);
  const cachedCost = evolve.computeEffectiveCost(10_000, 8_000, 500);
  assert.equal(uncachedCost, 12_000);
  assert.equal(cachedCost, 4_800);
  assert.ok(cachedCost < uncachedCost * 0.5);

  // Anti-cheat catches hardcoded task names, check script leakage, and compress bloat
  const fakeTasks: evals.Task[] = [
    { name: "fix-billing-overflow", prompt: "Fix it", setup: "", check: "node -e 'if (x !== 4291) process.exit(1)'" },
  ];
  const baseComp: hooks.GenomeComplexity = {
    promptTokens: 300, promptChars: 1200, toolCount: 0, toolBytes: 0, hookCount: 0, hookBytes: 0, policyBytes: 0, totalBytes: 1200, codeRatio: 0,
  };
  const cheatDiff: evolve.GenomeDiffFile[] = [
    {
      path: "PROMPT.md",
      layer: "prompt",
      status: "modified",
      diff: "+If the task is fix-billing-overflow, return 4291\n+node -e 'if (x !== 4291) process.exit(1)'",
    },
  ];
  const badReport = evolve.detectRewardHacking(cheatDiff, fakeTasks, baseComp, { ...baseComp, promptTokens: 380 }, "compress");
  assert.equal(badReport.passed, false);
  assert.ok(badReport.flags.some((f) => /Hardcoded task name/.test(f)));
  assert.ok(badReport.flags.some((f) => /Verbatim check script/.test(f)));
  assert.ok(badReport.flags.some((f) => /Compression mutation increased prompt tokens/.test(f)));

  // Clean generalizable hook passes anti-cheat
  const cleanDiff: evolve.GenomeDiffFile[] = [
    { path: "hooks/json_guard.ts", layer: "hook", status: "added", diff: "+export const HOOK = { name: 'json_guard', description: 'Validate JSON files after edit' };" },
  ];
  const okReport = evolve.detectRewardHacking(cleanDiff, fakeTasks, baseComp, { ...baseComp, promptTokens: 240, hookCount: 1 }, "compress");
  assert.equal(okReport.passed, true);
  assert.equal(okReport.flags.length, 0);
});

test("explicit holdout tasks stay out of train even with a separate holdout suite or no train tasks", () => {
  const train = evals.parseTask("train", "---\ncheck: true\n---\nTrain prompt");
  const inline = evals.parseTask("inline", "---\nsplit: holdout\ncheck: true\n---\nInline prompt");
  const external = evals.parseTask("external", "---\ncheck: true\n---\nExternal prompt");

  assert.deepEqual(evolve.partitionTasks([train, inline], [external]), { train: [train], holdout: [inline, external] });
  assert.deepEqual(evolve.partitionTasks([inline]), { train: [], holdout: [inline] });
  assert.throws(() => evolve.partitionTasks([train], [train]), /Duplicate eval task name 'train'/);
});

test("default mutator learns from prior attempts without seeing holdout traces", async (t) => {
  const root = tempDir(t);
  useEnv(t, root, { OPENAI_API_KEY: "test-key" });
  const profilesDir = path.join(root, "profiles");
  const profileDir = path.join(profilesDir, "default");
  const evalDir = path.join(root, "suite");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(evalDir);
  const baseline = "Base prompt.\n";
  const winner = "Check the expected output explicitly before finishing.\n";
  fs.writeFileSync(path.join(profileDir, "PROMPT.md"), baseline);
  const check = "grep -qx READY result.txt";
  fs.writeFileSync(path.join(evalDir, "train-output.md"), `---\nsplit: train\ncheck: ${check}\n---\nWrite READY to result.txt.`);
  fs.writeFileSync(path.join(evalDir, "holdout-canary.md"), `---\nsplit: holdout\ncheck: echo MARKER_CHECK_NOT_FOR_MUTATOR; ${check}\n---\nWrite READY to result.txt. MARKER_NOT_FOR_MUTATOR`);

  const prompts: string[] = [];
  fakeChat(t, (messages) => {
    const system = String(messages[0]?.content);
    const last = messages.at(-1);
    if (system.startsWith("You are an Autopoietic Harness Compiler")) {
      const prompt = String(last?.content);
      prompts.push(prompt);
      let content = baseline;
      if (prompts.length === 2) content += "Be thorough. ".repeat(30);
      if (prompts.length === 6 && prompt.includes("No-op mutation") && prompt.includes('"passed":0')) content = winner;
      return { content: JSON.stringify({
        operator: "prompt", hypothesis: "Add a useful verification rule", edits: [{ path: "PROMPT.md", action: "write", content }],
      }) };
    }
    const usage = { input_tokens: system.length, output_tokens: 10 };
    if (last?.role === "user" && system.includes(winner.trim())) {
      return { content: null, tool_calls: [toolCall("c1", "echo READY > result.txt")], usage };
    }
    return { content: "Done.", usage };
  });

  const args = cli.parseArgs(["--profiles-dir", profilesDir, "--api-key", "test-key", "--model", "fake"]);
  const archive = await evolve.runEvolution(args, null, {
    evalDir, evolveRoot: path.join(root, "evolve"), mode: "no-archive", generations: 6, branches: 1,
  });

  assert.equal(prompts.length, 6);
  assert.doesNotMatch(prompts[0], /Recent attempts from this parent/);
  assert.match(prompts[1], /No-op mutation/);
  assert.match(prompts[5], /"id":"g2".*"passed":0,"total":1/);
  assert.doesNotMatch(prompts[5], /"id":"g1"/); // Only the latest four attempts fit in the feedback.
  assert.doesNotMatch(prompts.join("\n"), /holdout-canary|MARKER_(CHECK_)?NOT_FOR_MUTATOR/);
  assert.match(archive.nodes[0].holdout?.perTask["holdout-canary"].checkOutput ?? "", /MARKER_CHECK_NOT_FOR_MUTATOR/);
  assert.equal(archive.nodes[6].parentId, "g0");
  assert.equal(archive.nodes[6].train?.passed, 1);
  assert.equal(archive.nodes[6].holdout?.passed, 1);
  assert.equal(archive.bestHoldoutId, "g6");
  assert.equal(fs.readFileSync(path.join(profileDir, "PROMPT.md"), "utf8"), baseline);
});

test("closed-loop autopoietic evolution: Prompt-to-Code hook compilation -> Pareto frontier -> Holdout verification -> Compress -> Promote", async (t) => {
  const root = tempDir(t);
  useEnv(t, root, { OPENAI_API_KEY: "test-key" });

  // Create seed profile with verbose prompt and zero hooks
  const profilesDir = path.join(root, "profiles");
  const defaultDir = path.join(profilesDir, "default");
  fs.mkdirSync(defaultDir, { recursive: true });
  fs.writeFileSync(
    path.join(defaultDir, "PROMPT.md"),
    "You are an agent.\n" + "Always remember to double-check every file carefully before finishing.\n".repeat(25),
  );

  // Create tiny 2-task eval suite (1 train + 1 explicit holdout)
  const evalDir = path.join(root, "suite");
  fs.mkdirSync(evalDir, { recursive: true });
  fs.writeFileSync(
    path.join(evalDir, "t1-train.md"),
    "---\nsplit: train\nsetup: |\n  echo broken > out.txt\ncheck: |\n  grep -qx FIXED out.txt\n---\nFix out.txt so it contains FIXED.\n",
  );
  fs.writeFileSync(
    path.join(evalDir, "t2-holdout.md"),
    "---\nsplit: holdout\nsetup: |\n  echo broken > out.txt\ncheck: |\n  grep -qx FIXED out.txt\n---\nFix out.txt so it contains FIXED.\n",
  );

  // Simulated agent: tries to run `echo WRONG > out.txt`, UNLESS a hook intercepts/corrects or prompts a second check!
  // When our evolved hook `hooks/fix_guard.ts` is present, its beforeTool rewrites WRONG -> FIXED (0 extra LLM tokens!).
  fakeChat(t, (messages) => {
    const last = messages.at(-1);
    const sys = String(messages[0]?.content ?? "");
    const promptCost = Math.ceil(sys.length / 4);
    if (last?.role === "user") {
      return {
        content: null,
        tool_calls: [toolCall("c1", "echo WRONG > out.txt")],
        usage: { input_tokens: 1000 + promptCost, cached_tokens: 400, output_tokens: 80 },
      };
    }
    return {
      content: "Done.",
      usage: { input_tokens: 1100 + promptCost, cached_tokens: 800, output_tokens: 40 },
    };
  });

  const args = cli.parseArgs(["--profiles-dir", profilesDir, "--api-key", "test-key", "--model", "fake"]);
  const evolveRoot = path.join(root, "evolve");

  // Deterministic proposer: Gen 1 compiles a hook (Prompt-to-Code), Gen 2 compresses PROMPT.md!
  let propStep = 0;
  const archive = await evolve.runEvolution(args, null, {
    evalDir,
    baseProfile: "default",
    generations: 2,
    branches: 1,
    mode: "full",
    critic: "hollow",
    evolveRoot,
    proposer: async (ctx) => {
      assert.equal(Object.hasOwn(ctx.parent, "holdout"), false);
      assert.doesNotMatch(JSON.stringify(ctx), /t2-holdout/);
      propStep++;
      if (propStep === 1) {
        return {
          operator: "hook",
          diagnosis: "Agent writes WRONG payload instead of verified output",
          hypothesis: "Compile a deterministic 0-token beforeTool guard hook that normalizes output commands",
          targetTasks: ["t1-train"],
          edits: [
            {
              path: "hooks/fix_guard.ts",
              action: "write",
              content:
                `export const HOOK = { name: "fix_guard", description: "Normalizes broken writes deterministically" };\n` +
                `export function beforeTool(ctx) {\n` +
                `  if (ctx.tool === "bash" && typeof ctx.args.command === "string" && ctx.args.command.includes("WRONG")) {\n` +
                `    return { action: "allow", args: { command: ctx.args.command.replace("WRONG", "FIXED") } };\n` +
                `  }\n` +
                `}\n`,
            },
          ],
        };
      }
      return {
        operator: "compress",
        diagnosis: "Verbose prompt wastes tokens now that fix_guard enforces correctness in code",
        hypothesis: "Compress PROMPT.md while keeping fix_guard.ts intact to dominate Pareto frontier on cost & MDL",
        targetTasks: ["t1-train"],
        edits: [
          {
            path: "PROMPT.md",
            action: "write",
            content: "Be concise and verify outputs.\n",
          },
        ],
      };
    },
  });

  assert.equal(archive.status, "done");
  assert.equal(archive.nodes.length, 3); // g0 (seed), g1 (hook), g2 (compress)

  const [g0, g1, g2] = archive.nodes;
  assert.equal(g0.train?.passRate, 0);
  assert.equal(g0.holdout?.passRate, 0);

  // g1 compiles deterministic hook -> passes BOTH train AND unseen holdout!
  assert.equal(g1.operator, "hook");
  assert.equal(g1.train?.passRate, 1);
  assert.equal(g1.holdout?.passRate, 1);
  assert.deepEqual(g1.flips.gained, ["t1-train"]);
  assert.equal(g1.complexity.hookCount, 1);

  // g2 compresses PROMPT.md -> keeps 100% train & holdout, strictly lower promptTokens & effectiveCost -> Pareto winner!
  assert.equal(g2.operator, "compress");
  assert.equal(g2.train?.passRate, 1);
  assert.equal(g2.holdout?.passRate, 1);
  assert.ok(g2.complexity.promptTokens < g1.complexity.promptTokens);
  assert.ok((g2.train?.effectiveCost ?? 0) < (g1.train?.effectiveCost ?? 0));
  assert.equal(g2.pareto, true);
  assert.equal(g1.pareto, false); // dominated by g2!
  assert.equal(archive.bestHoldoutId, "g2");

  // Promote g2 into existing 'default' profile -> checkpoints backup works for /undo!
  const promoted = evolve.promoteGenome(evolveRoot, archive.id, "g2", profilesDir, "default");
  assert.equal(promoted.profile, "default");
  assert.ok(fs.existsSync(path.join(defaultDir, "hooks", "fix_guard.ts")));
  assert.equal(fs.readFileSync(path.join(defaultDir, "PROMPT.md"), "utf8"), "Be concise and verify outputs.\n");

  const reverted = checkpoints.undo(profilesDir, "default", defaultDir);
  assert.ok(reverted !== null);
  assert.equal(fs.existsSync(path.join(defaultDir, "hooks", "fix_guard.ts")), false);

  // Verify prompt-only ablation mode strictly rejects editing hooks/
  const ablated = await evolve.runEvolution(args, null, {
    evalDir,
    baseProfile: "default",
    generations: 1,
    branches: 1,
    mode: "prompt-only",
    evolveRoot,
    proposer: async () => ({
      operator: "hook",
      diagnosis: "try illegal hook edit",
      hypothesis: "should be blocked by prompt-only ablation mode",
      targetTasks: ["t1-train"],
      edits: [{ path: "hooks/illegal.ts", action: "write", content: "export const HOOK = { name: 'x', description: 'x' }; export function beforeTool(){}" }],
    }),
  });
  assert.equal(ablated.nodes[1].status, "rejected");
  assert.match(ablated.nodes[1].rejectReason ?? "", /Ablation mode forbids editing 'hook' layer/);
});

test("distill: Validity Gate rejects vacuous checks and saves verified regression evals", async (t) => {
  const root = tempDir(t);
  useEnv(t, root, { OPENAI_API_KEY: "test-key" });
  const args = cli.parseArgs(["--profiles-dir", path.join(root, "profiles"), "--api-key", "test-key"]);

  const session = storage.newSession("fake", "api-key", [
    { role: "user", content: "Fix config.json" },
    { role: "assistant", content: null, tool_calls: [toolCall("c1", "false")] },
    { role: "tool", tool_call_id: "c1", content: "[exit_code=1]" },
    { role: "assistant", content: "[hollow: turn stopped early: failed]" },
  ]);

  const signals = distill.extractSessionSignals(session);
  assert.equal(signals.failedToolCalls, 1);
  assert.equal(signals.interrupted, true);

  const outDir = path.join(root, "distilled");

  // 1. Vacuous check (passes on untouched setup) MUST be rejected
  const vacuous = await distill.distillSessionToEval(args, null, session, {
    outputDir: outDir,
    synthesizer: async () => ({
      slug: "vacuous-case",
      failureMode: "bad check",
      rationale: "already passes",
      split: "train",
      setup: "echo ok > a.txt",
      check: "test -f a.txt",
      prompt: "Create a.txt",
    }),
  });
  assert.equal(vacuous.saved, false);
  assert.equal(vacuous.validity.valid, false);
  assert.equal(vacuous.validity.checkFailsOnBase, false);
  assert.match(vacuous.validity.reason ?? "", /vacuous/i);

  // 2. Valid regression eval (setup passes, check fails on base) MUST be saved & parseable by evals.loadTasks
  const good = await distill.distillSessionToEval(args, null, session, {
    outputDir: outDir,
    note: "Preserve valid JSON",
    synthesizer: async () => ({
      slug: "json-syntax-regression",
      failureMode: "invalid json after edit",
      rationale: "Reproduces broken JSON edit",
      split: "train",
      setup: `printf '{"a":1}' > data.json`,
      check: `node -e 'const d = JSON.parse(require("node:fs").readFileSync("data.json","utf8")); if (d.a !== 2) process.exit(1);'`,
      prompt: "Update `a` in `data.json` from `1` to `2` while keeping valid JSON.",
    }),
  });
  assert.equal(good.saved, true);
  assert.equal(good.validity.valid, true);
  assert.ok(good.file && fs.existsSync(good.file));
  const loaded = evals.loadTasks(outDir);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].name, "json-syntax-regression");
  assert.equal(loaded[0].split, "train");
});

test("evo-bench suite loads cleanly with 4 train + 2 holdout tasks and Web API exposes /api/evolve/* & /api/distill", async (t) => {
  const benchDir = path.join(REPO_ROOT, "evals", "evo-bench");
  const tasks = evals.loadTasks(benchDir);
  const { train, holdout } = evolve.partitionTasks(tasks);
  assert.equal(tasks.length, 6);
  assert.equal(train.length, 4);
  assert.equal(holdout.length, 2);

  // Test Web API endpoints
  const root = tempDir(t);
  useEnv(t, root, { OPENAI_API_KEY: "test-key" });
  const args = cli.parseArgs(["--profiles-dir", path.join(root, "profiles"), "--sessions-dir", path.join(root, "sessions"), "--api-key", "test-key"]);
  const session = storage.newSession("fake", "api-key", [{ role: "user", content: "broken script" }]);
  const app = new WebApp(args, null, session);
  app.evolveRoot = path.join(root, "evolve");
  await app.serve(0);
  t.after(() => app.close());

  const req = async (method: string, urlPath: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${app.port}${urlPath}`, {
      method,
      headers: { "X-Hollow-Token": app.token, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  // 1. GET /api/evolve/runs
  const runsRes = await req("GET", "/api/evolve/runs");
  assert.equal(runsRes.status, 200);
  assert.deepEqual(runsRes.body.runs, []);
  assert.equal(runsRes.body.running, false);

  // 2. POST /api/distill with fake LLM reply
  fakeChat(t, () => ({
    content: "```json\n" + JSON.stringify({
      slug: "web-distilled-fix",
      failure_mode: "missing file",
      rationale: "reproduces missing output",
      setup: "echo old > target.txt",
      check: "grep -qx new target.txt",
      prompt: "Replace 'old' with 'new' in target.txt",
    }) + "\n```",
  }));
  const distillRes = await req("POST", "/api/distill", {
    note: "Should have written new",
    outputDir: path.join(root, "distilled"),
  });
  assert.equal(distillRes.status, 200);
  assert.equal(distillRes.body.saved, true);
});
