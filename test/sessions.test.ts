import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { Interrupted } from "../src/abort.ts";
import * as checkpoints from "../src/checkpoints.ts";
import * as cli from "../src/cli.ts";
import * as profiles from "../src/profiles.ts";
import * as repl from "../src/repl.ts";
import * as sessions from "../src/sessions.ts";
import * as storage from "../src/storage.ts";
import * as tools from "../src/tools.ts";
import { capture, fakeChat, invoke, scriptLines, setEnv, tempDir, toolCall, useEnv } from "./helpers.ts";

function setup(t: TestContext) {
  const root = tempDir(t);
  useEnv(t, root, { OPENAI_API_KEY: "test" });
  const directory = path.join(root, "sessions");
  const profilesDir = path.join(root, "profiles");
  const run = (...args: string[]) => invoke("--sessions-dir", directory, ...args);
  return { root, directory, profilesDir, run };
}

test("the bundled default profile prompt", async (t) => {
  setup(t);
  delete process.env.HOLLOW_PROFILES_DIR;
  const bundled = path.join(profiles.BUNDLED_PROFILES_DIR, "default");
  const prompt = await profiles.loadSystemPrompt(cli.parseArgs([]));
  assert.ok(prompt.startsWith("You are hollow"));
  assert.ok(prompt.includes(`profile "default" at ${bundled}`));
  assert.ok(prompt.includes(path.join(profiles.WEB_DIR, "API.md")));
  assert.doesNotMatch(prompt, /\{\{(profile|core_dir|web_dir|node_version|delegates|profile_errors)\}\}/);
  assert.doesNotMatch(prompt, /Fix these profile errors/);
  assert.ok(prompt.length < 6000, `prompt is ${prompt.length} chars`);
  for (const name of ["subagent", "delegate", "recovery", "context-warn", "max-steps"]) {
    assert.ok(profiles.profilePrompt(bundled, name, { index: "I", tokens: "1", name: "claude", mode: "read-only", max_steps: "50" }), name);
  }
  assert.match(profiles.profilePrompt(bundled, "recovery", { index: "THE INDEX" }), /THE INDEX$/);
  assert.equal(profiles.profilePrompt(bundled, "missing"), "");
  const { specs, errors } = await tools.loadTools(bundled);
  assert.deepEqual(errors, []);
  assert.deepEqual(specs.map((spec) => spec.function.name).sort(), ["bash", "edit", "read", "search", "web_fetch", "web_search", "write"]);
  // Progressive disclosure: --web injects live visuals guidance, plain CLI omits it
  assert.ok(!prompt.includes("D3.js v7"));
  const webPrompt = await profiles.loadSystemPrompt(cli.parseArgs(["--web"]));
  assert.ok(webPrompt.includes("D3.js v7"));
});

test("a missing default profile starts as a copy of the bundled one", async (t) => {
  const { profilesDir } = setup(t);
  const saved = profiles.starter.dir;
  profiles.starter.dir = path.join(profiles.BUNDLED_PROFILES_DIR, "default");
  t.after(() => void (profiles.starter.dir = saved));
  await profiles.loadSystemPrompt(cli.parseArgs([]));
  assert.ok(fs.statSync(path.join(profilesDir, "default", "tools", "edit.ts")).isFile());
});

test("file tools: read, write and edit", async (t) => {
  const root = tempDir(t);
  const { handlers } = await tools.loadTools(path.join(profiles.BUNDLED_PROFILES_DIR, "default"));
  const ctx = { cwd: root, timeout: 5, log: () => {} };
  const call = async (name: string, args: Record<string, unknown>) => String(await handlers[name](args, ctx));
  assert.match(await call("write", { path: "sub/a.txt", content: "one\ntwo\nthree\ntwo\n" }), /created .*a\.txt \(4 lines/);
  assert.equal(await call("read", { path: "sub/a.txt", offset: 2, limit: 2 }), "     2\ttwo\n     3\tthree\n[lines 2-3 of 4; read on with offset=4]");
  assert.equal(await call("read", { path: "sub" }), "a.txt");
  assert.match(await call("edit", { path: "sub/a.txt", old_text: "two", new_text: "2" }), /occurs 2 times/);
  assert.match(await call("edit", { path: "sub/a.txt", old_text: "nope", new_text: "x" }), /not found/);
  assert.match(await call("edit", { path: "sub/a.txt", old_text: "one\ntwo", new_text: "1\n2" }), /replaced 1 occurrence\n\s+1\t1\n\s+2\t2/);
  assert.match(await call("edit", { path: path.join(root, "sub/a.txt"), old_text: "t", new_text: "T", replace_all: true }), /replaced 2 occurrences/);
  assert.equal(fs.readFileSync(path.join(root, "sub/a.txt"), "utf8"), "1\n2\nThree\nTwo\n");
  fs.writeFileSync(path.join(root, "bin"), Buffer.from([1, 0, 2]));
  assert.match(await call("read", { path: "bin" }), /binary file/);

  // Multi-edit (atomic) and fuzzy failure hint
  await call("write", { path: "multi.ts", content: "export function alpha() {\n  return 1;\n}\nexport function beta() {\n  return 2;\n}\n" });
  assert.match(
    await call("edit", {
      path: "multi.ts",
      edits: [
        { old_text: "return 1;", new_text: "return 10;" },
        { old_text: "return 2;", new_text: "return 20;" },
      ],
    }),
    /replaced 2 occurrences/,
  );
  assert.equal(fs.readFileSync(path.join(root, "multi.ts"), "utf8"), "export function alpha() {\n  return 10;\n}\nexport function beta() {\n  return 20;\n}\n");
  assert.match(
    await call("edit", { path: "multi.ts", old_text: "export function alpha() {\n  return 999;\n}", new_text: "x" }),
    /Closest match near line 1/,
  );

  // search tool: grep, files (including recursive ** globs), files_only on single file, outline
  await call("write", { path: "deep/a/b/nested.ts", content: "export const nestedVal = 42;\n" });
  assert.match(await call("search", { mode: "grep", pattern: "return 20" }), /multi\.ts:5:/);
  assert.match(await call("search", { mode: "grep", pattern: "return 20", path: "multi.ts", files_only: true }), /multi\.ts \(1 matches\)/);
  assert.match(await call("search", { mode: "files", glob: "deep/**/*.ts" }), /deep\/a\/b\/nested\.ts/);
  assert.match(await call("search", { mode: "outline", path: "multi.ts" }), /1\texport function alpha\(\)/);
  assert.match(await call("search", { mode: "outline", path: "multi.ts" }), /4\texport function beta\(\)/);

  // workspaceHint strips newlines from untrusted script/file names
  await call("write", { path: "package.json", content: JSON.stringify({ scripts: { "bad\n## injected": "echo hi" } }) });
  const hint = profiles.workspaceHint(root);
  assert.ok(!hint.includes("\n"));
});

test("a missing default profile is created; others must exist", async (t) => {
  const { profilesDir } = setup(t);
  const prompt = await profiles.loadSystemPrompt(cli.parseArgs([]));
  assert.ok(prompt.startsWith(profiles.FALLBACK_PROMPT));
  assert.ok(fs.statSync(path.join(profilesDir, "default", "PROMPT.md")).isFile());
  await assert.rejects(profiles.loadSystemPrompt(cli.parseArgs(["--profile", "nope"])), /not found/);
  await assert.rejects(profiles.loadSystemPrompt(cli.parseArgs(["--profile", "../x"])), /Invalid profile/);
});

test("profile tools load, and their errors reach the system prompt", async (t) => {
  const { profilesDir } = setup(t);
  const toolDir = path.join(profilesDir, "default", "tools");
  fs.mkdirSync(toolDir, { recursive: true });
  fs.writeFileSync(
    path.join(toolDir, "add.ts"),
    'export const SPEC = { name: "add", description: "Add", parameters: { type: "object" } };\n' +
      "export function run(args: { a: number; b: number }) {\n" +
      '  if (args.b === undefined) throw new RangeError("b is missing");\n' +
      "  return { sum: args.a + args.b };\n}\n",
  );
  fs.writeFileSync(path.join(toolDir, "broken.ts"), "export const SPEC = {\n");
  fs.writeFileSync(path.join(toolDir, "shadow.ts"), 'export const SPEC = { name: "bash" };\nexport function run() { return ""; }\n');
  fs.writeFileSync(path.join(toolDir, "_helper.ts"), 'throw new Error("ignored");\n');
  fs.writeFileSync(path.join(toolDir, "types.d.ts"), "export {};\n");
  const { specs, handlers, errors } = await tools.loadTools(path.join(profilesDir, "default"));
  assert.deepEqual(specs.map((spec) => spec.function.name), ["bash", "add"]);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /broken\.ts/);
  assert.match(errors[1], /duplicate/);
  await capture(async () => {
    assert.equal(await tools.executeTool("add", '{"a": 1, "b": 2}', { timeout: 5, confirm: false, handlers }), '{"sum":3}');
    assert.match(await tools.executeTool("add", '{"a": 1}', { timeout: 5, confirm: false, handlers }), /RangeError: b is missing/);
  });
  const prompt = await profiles.loadSystemPrompt(cli.parseArgs([]));
  assert.match(prompt, /Fix these profile errors/);
  assert.match(prompt, /broken\.ts/);
});

test("a tool written mid-turn is available on the next step", async (t) => {
  const { profilesDir, directory, run } = setup(t);
  const tool = path.join(profilesDir, "default", "tools", "echo.ts");
  const source =
    'export const SPEC = { name: "echo", description: "Echo" };\n' +
    'export function run(args: { text: string }): string { return "echo:" + args.text; }\n';
  const write = `mkdir -p ${path.dirname(tool)} && cat > ${tool} <<'EOF'\n${source}EOF`;
  const seen: string[][] = [];
  fakeChat(t, (_, options) => {
    seen.push(options.tools!.map((spec) => spec.function.name));
    if (seen.length === 1) return { tool_calls: [toolCall("1", write)] };
    if (seen.length === 2) return { tool_calls: [{ id: "2", type: "function", function: { name: "echo", arguments: '{"text": "hi"}' } }] };
    return { content: "done" };
  });
  const { code, err } = await run("build a tool");
  assert.equal(code, 0, err);
  assert.deepEqual(seen, [
    ["bash", "context", "task", "canvas", "swarm"],
    ["bash", "echo", "context", "task", "canvas", "swarm"],
    ["bash", "echo", "context", "task", "canvas", "swarm"],
  ]);
  const saved = storage.loadSession(directory);
  assert.equal(saved.profile, "default");
  assert.equal(saved.messages.at(-2)!.content, "echo:hi");
});

test("an edited tool is reloaded", async (t) => {
  const { profilesDir } = setup(t);
  const dir = path.join(profilesDir, "default");
  fs.mkdirSync(path.join(dir, "tools"), { recursive: true });
  const file = path.join(dir, "tools", "v.ts");
  fs.writeFileSync(file, 'export const SPEC = { name: "v" };\nexport const run = () => "one";\n');
  const ctx = { cwd: dir, timeout: 5, log: () => {} };
  assert.equal(await (await tools.loadTools(dir)).handlers.v({}, ctx), "one");
  fs.writeFileSync(file, 'export const SPEC = { name: "v" };\nexport const run = () => "two!";\n');
  assert.equal(await (await tools.loadTools(dir)).handlers.v({}, ctx), "two!");
});

test("profile tools get a context: cwd, log, and a signal that Stop honours", async (t) => {
  const { profilesDir, root } = setup(t);
  const dir = path.join(profilesDir, "default");
  fs.mkdirSync(path.join(dir, "tools"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "tools", "where.ts"),
    'export const SPEC = { name: "where" };\n' +
      'export function run(_args: unknown, ctx: { cwd: string; log(text: string): void }) { ctx.log("looking"); return ctx.cwd; }\n',
  );
  fs.writeFileSync(
    path.join(dir, "tools", "hang.ts"),
    'export const SPEC = { name: "hang" };\nexport function run() { return new Promise(() => {}); }\n',
  );
  const { handlers } = await tools.loadTools(dir);
  const { value, err } = await capture(() => tools.executeTool("where", "{}", { timeout: 5, confirm: false, handlers, cwd: root }));
  assert.equal(value, root);
  assert.match(err, /where: looking/);
  assert.match(await tools.runBash("pwd", 5, undefined, root), new RegExp(root));
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Interrupted()), 50);
  await capture(() =>
    assert.rejects(tools.executeTool("hang", "{}", { timeout: 5, confirm: false, handlers, signal: controller.signal }), Interrupted),
  );
});

test("profile config.json sets model and effort", async (t) => {
  const { profilesDir, directory, run } = setup(t);
  const profile = path.join(profilesDir, "coder");
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, "config.json"), '{"model": "coder-model", "effort": "high"}');
  const calls = fakeChat(t, { content: "ok" });
  assert.equal((await run("--profile", "coder", "hi")).code, 0);
  assert.equal(calls.at(-1)!.options.model, "coder-model");
  assert.equal(calls.at(-1)!.options.effort, "high");
  assert.equal((await run("-c", "-m", "explicit", "again")).code, 0);
  assert.equal(calls.at(-1)!.options.model, "explicit");
  assert.equal(storage.loadSession(directory).profile, "coder");
  fs.writeFileSync(path.join(profile, "config.json"), "{bad");
  assert.match(await profiles.loadSystemPrompt(cli.parseArgs(["--profile", "coder"])), /Fix these profile errors:\n- config\.json/);
});

test("REPL: list, create and switch profiles", async (t) => {
  const { profilesDir, directory, run } = setup(t);
  fs.mkdirSync(path.join(profilesDir, "default"), { recursive: true });
  fs.writeFileSync(path.join(profilesDir, "default", "PROMPT.md"), "general in {{profile}}");
  const calls = fakeChat(t, { content: "ok" });
  scriptLines(t, ["/profile new research", "/profile", "/profile default", "/profile missing", "/profile research", "hi", "/quit"]);
  const { code, out, err } = await run();
  assert.equal(code, 0, err);
  assert.match(err, /\[created profile research from default\]/);
  assert.match(out, /\* research/);
  assert.match(err, /not found/);
  assert.equal(fs.readFileSync(path.join(profilesDir, "research", "PROMPT.md"), "utf8"), "general in {{profile}}");
  assert.equal(calls.at(-1)!.messages[0].content, "general in research");
  assert.equal(storage.loadSession(directory).profile, "research");
});

test("profile checkpoints: a turn's changes are reported, shown with /diff and reverted with /undo", async (t) => {
  const { profilesDir, run } = setup(t);
  const dir = path.join(profilesDir, "default");
  fs.mkdirSync(path.join(dir, "tools"), { recursive: true });
  fs.writeFileSync(path.join(dir, "PROMPT.md"), "be brief\nline two\n");
  fs.writeFileSync(path.join(dir, "tools", "old.ts"), "// old\n");
  const edit =
    `printf 'be thorough\\nline two\\n' > ${dir}/PROMPT.md && rm ${dir}/tools/old.ts && ` +
    `mkdir -p ${dir}/tools/sub && echo new > ${dir}/tools/sub/new.txt`;
  let step = 0;
  fakeChat(t, () => (++step === 1 ? { tool_calls: [toolCall("1", edit)] } : { content: "changed myself" }));
  scriptLines(t, ["improve yourself", "/diff", "/undo", "/undo", "/diff", "/quit"]);
  const { code, out, err } = await run();
  assert.equal(code, 0, err);
  assert.match(err, /profile changed: M PROMPT\.md, D tools\/old\.ts, A tools\/sub\/new\.txt \(\/diff to review, \/undo to revert\)/);
  assert.match(out, /--- a\/PROMPT\.md\n\+\+\+ b\/PROMPT\.md\n@@ -1,2 \+1,2 @@\n-be brief\n\+be thorough\n line two\n/);
  assert.match(out, /--- a\/tools\/old\.ts\n\+\+\+ \/dev\/null/);
  assert.match(err, /Reverted M PROMPT\.md, D tools\/old\.ts, A tools\/sub\/new\.txt/);
  assert.match(err, /Nothing to undo/);
  assert.match(out, /No profile changes to show/);
  assert.equal(fs.readFileSync(path.join(dir, "PROMPT.md"), "utf8"), "be brief\nline two\n");
  assert.equal(fs.readFileSync(path.join(dir, "tools", "old.ts"), "utf8"), "// old\n");
  assert.equal(fs.existsSync(path.join(dir, "tools", "sub")), false);
  assert.deepEqual(profiles.listProfiles(profilesDir), ["default"]); // .snapshots is not a profile
});

test("checkpoints keep one snapshot per distinct state", (t) => {
  const root = tempDir(t);
  const dir = path.join(root, "p");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "a"), "1");
  const first = checkpoints.checkpoint(root, "p", dir, "one");
  assert.equal(checkpoints.checkpoint(root, "p", dir, "again").id, first.id);
  fs.writeFileSync(path.join(dir, "a"), "2");
  assert.deepEqual(checkpoints.changesSince(first, dir), [{ path: "a", status: "modified" }]);
  assert.notEqual(checkpoints.checkpoint(root, "p", dir, "two").id, first.id);
  assert.equal(checkpoints.undo(root, "p", dir)!.snapshot.id, first.id);
  assert.equal(fs.readFileSync(path.join(dir, "a"), "utf8"), "1");
});

test("--json prints the turn as JSON lines; piped input joins the prompt", async (t) => {
  const { run } = setup(t);
  const saved = cli.io.readStdin;
  cli.io.readStdin = async () => "line 1\nline 2\n";
  t.after(() => void (cli.io.readStdin = saved));
  let step = 0;
  const calls = fakeChat(t, () => (++step === 1 ? { tool_calls: [toolCall("1", "echo hi")] } : { content: "two lines" }));
  const { code, out, err } = await run("--json", "count", "these");
  assert.equal(code, 0, err);
  assert.equal(calls[0].messages.at(-1)!.content, "count these\n\n<stdin>\nline 1\nline 2\n</stdin>");
  const events = out.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(events.map((event) => event.type), ["turn_start", "tool_call", "tool_result", "message", "done"]);
  assert.equal(events[1].detail, "echo hi");
  assert.equal(events.at(-1).answer, "two lines");
  assert.deepEqual(events.at(-1).stats, { steps: 2, toolCalls: 1, inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0 });

  cli.io.readStdin = async () => "just this\n";
  assert.equal((await run()).code, 0); // piped input alone is a one-shot prompt, not REPL lines
  assert.equal(calls.at(-1)!.messages.at(-1)!.content, "just this");
  cli.io.readStdin = async () => null;
  assert.match((await run("--json")).err, /--json needs a prompt/);
  assert.match((await run("--json", "--confirm", "x")).err, /can't be used with --json/);
});

test("--eval runs each task in a fresh folder per profile and reports the check", async (t) => {
  const { root, profilesDir, run } = setup(t);
  const tasks = path.join(root, "tasks");
  fs.mkdirSync(tasks);
  fs.writeFileSync(path.join(tasks, "make-file.md"), "---\nsetup: |\n  echo seed > seed.txt\ncheck: grep -q done out.txt\n---\nWrite done to out.txt.\n");
  fs.writeFileSync(path.join(tasks, "README.md"), "not a task");
  for (const name of ["good", "lazy"]) {
    fs.mkdirSync(path.join(profilesDir, name), { recursive: true });
    fs.writeFileSync(path.join(profilesDir, name, "PROMPT.md"), name);
  }
  const folders: string[] = [];
  fakeChat(t, (messages) => {
    const lazy = messages[0].content!.startsWith("lazy");
    if (messages.at(-1)!.role === "user") return { tool_calls: [toolCall("1", lazy ? "pwd; cat seed.txt" : "pwd; cat seed.txt; echo done > out.txt")] };
    folders.push(messages.at(-1)!.content!.split("\n")[0]);
    assert.match(messages.at(-1)!.content!, /seed/);
    return { content: "finished" };
  });
  const { code, out, err } = await run("--eval", tasks, "--profile", "good,lazy", "--repeat", "2", "--concurrency", "2");
  assert.equal(code, 1, err); // not every run passed
  assert.match(err, /concurrency=2/);
  assert.match(err, /PASS {2}good {2}make-file #1/);
  assert.match(err, /FAIL {2}lazy {2}make-file #2/);
  assert.match(out, /good +2\/2/);
  assert.match(out, /lazy +0\/2/);
  assert.equal(new Set(folders).size, 4);
  for (const folder of folders) assert.equal(fs.existsSync(folder), false);
  const file = /results: (.+\.json)/.exec(out)![1];
  const saved = storage.readJson(file) as {
    concurrency: number;
    results: { passed: boolean; steps: number; trace: { step: number; tools: { name: string }[] }[] }[];
  };
  assert.equal(saved.concurrency, 2);
  assert.deepEqual(saved.results.map((result) => [result.passed, result.steps]), [[true, 2], [true, 2], [false, 2], [false, 2]]);
  assert.equal(saved.results[0].trace[0].tools[0].name, "bash");
  assert.match((await run("--eval", path.join(root, "nope"))).err, /ENOENT|no such/);
});

test("eval task files: front matter and errors", async () => {
  const { parseTask } = await import("../src/evals.ts");
  assert.deepEqual(parseTask("t", "---\ncheck: |\n  a\n  b\n---\nDo it.\n"), { name: "t", prompt: "Do it.", check: "a\nb", setup: "" });
  assert.throws(() => parseTask("t", "no front matter"), /front matter/);
  assert.throws(() => parseTask("t", "---\nsetup: x\n---\nhi"), /missing 'check'/);
});

test("prompt file and direct override precedence", async (t) => {
  const { root } = setup(t);
  const envFile = path.join(root, "env.md");
  fs.writeFileSync(envFile, "environment file\n");
  const flagFile = path.join(root, "flag.md");
  fs.writeFileSync(flagFile, "flag file\n");
  setEnv(t, { HOLLOW_PROMPT_FILE: envFile });
  assert.equal(await profiles.loadSystemPrompt(cli.parseArgs([])), "environment file"); // nothing added to it
  assert.equal(await profiles.loadSystemPrompt(cli.parseArgs(["--prompt-file", flagFile])), "flag file");
  const missing = ["--prompt-file", path.join(root, "missing.md")];
  process.env.HOLLOW_SYSTEM_PROMPT = "from environment";
  assert.equal(await profiles.loadSystemPrompt(cli.parseArgs(missing)), "from environment");
  assert.equal(await profiles.loadSystemPrompt(cli.parseArgs([...missing, "--system", "direct"])), "direct");
  assert.equal(await profiles.loadSystemPrompt(cli.parseArgs([...missing, "--system", ""])), "");
  process.env.HOLLOW_SYSTEM_PROMPT = "";
  assert.equal(await profiles.loadSystemPrompt(cli.parseArgs(missing)), "");
});

test("a blank prompt omits the system message", async (t) => {
  const { run } = setup(t);
  const calls = fakeChat(t, { content: "answer" });
  const { code, err } = await run("--system", "", "question");
  assert.equal(code, 0, err);
  assert.deepEqual(calls[0].messages[0], { role: "user", content: "question" });
});

test("save, list, and resume by ID, prefix and latest", async (t) => {
  const { directory, run } = setup(t);
  const calls = fakeChat(t, { content: "answer" });
  let result = await run("-m", "first-model", "첫 질문\n다음 줄");
  assert.equal(result.code, 0, result.err);
  assert.equal(result.out, "answer\n");
  const first = storage.loadSession(directory);
  assert.match(first.id, /^\d{8}-\d{6}-[a-f0-9]{8}$/);
  assert.equal(result.err.split(first.id).length - 1, 2);
  assert.equal(first.auth_mode, "api-key");
  assert.ok(first.created_at <= first.updated_at!);
  assert.equal(first.messages.length, 3);
  assert.equal((await run("second thread")).code, 0);
  const second = storage.loadSession(directory);
  assert.notEqual(second.id, first.id);

  result = await run("--sessions", "--prompt-file", "missing.md");
  assert.equal(result.code, 0, result.err);
  const lines = result.out.split("\n");
  assert.ok(lines[0].includes(second.id));
  assert.ok(lines[1].includes(first.id));
  assert.ok(result.out.includes(first.updated_at!));
  assert.ok(result.out.includes("3 messages  첫 질문 다음 줄"));

  result = await run("--resume", first.id, "third turn");
  assert.equal(result.code, 0, result.err);
  assert.equal(calls.at(-1)!.options.model, "first-model");
  assert.equal((await run("--resume", first.id.slice(0, -4), "resumed by prefix")).code, 0);
  for (const flag of ["--continue", "-c"]) assert.equal((await run(flag, "another turn")).code, 0);
  scriptLines(t, ["/quit"]);
  result = await run("--resume");
  assert.equal(result.code, 0, result.err);
  assert.ok(result.err.includes(first.id));
  const resumed = storage.loadSession(directory, first.id);
  assert.equal(resumed.created_at, first.created_at);
  assert.ok(resumed.updated_at! > first.updated_at!);
  assert.equal(resumed.messages.length, 11);
});

test("sessions folder from the environment, ambiguous and unknown prefixes", async (t) => {
  const { directory } = setup(t);
  setEnv(t, { HOLLOW_SESSIONS_DIR: directory });
  fakeChat(t, { content: "answer" });
  assert.equal((await invoke("first")).code, 0);
  const id = storage.loadSession(directory).id;
  const copy = { ...storage.readSession(path.join(directory, `${id}.json`)), id: id.slice(0, -1) + (id.endsWith("0") ? "1" : "0") };
  storage.writeJson(path.join(directory, `${copy.id}.json`), copy);
  const ambiguous = await invoke("--resume", id.slice(0, -2));
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.err, /Ambiguous session prefix/);
  assert.match((await invoke("--resume", "../unknown")).err, /not found/);
});

test("resuming replaces the saved system prompt with the current one", async (t) => {
  const { directory, run } = setup(t);
  fakeChat(t, { content: "answer" });
  assert.equal((await run("--system", "previous", "question")).code, 0);
  assert.equal((await run("-c", "--system", "", "follow-up")).code, 0);
  assert.deepEqual(storage.loadSession(directory).messages.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
});

test("REPL: sessions, resume, new, clear and quit", async (t) => {
  const { directory, run } = setup(t);
  fakeChat(t, { content: "answer" });
  assert.equal((await run("original thread")).code, 0);
  const first = storage.loadSession(directory);
  scriptLines(t, ["/resume", "/sessions", "/new", "second thread", `/resume ${first.id}`, "/clear", "/quit"]);
  const { code, out, err } = await run();
  assert.equal(code, 0, err);
  assert.match(out, /original thread/);
  assert.match(err, /\[cleared\]/);
  assert.ok(err.trimEnd().endsWith(`[session ${first.id}]`));
  const saved = storage.listSessions(directory);
  assert.equal(saved.length, 2);
  assert.equal(saved[0].id, first.id);
  assert.deepEqual(saved[0].messages.map((m) => m.role), ["system"]);
  assert.equal(saved[1].messages[1].content, "second thread");
});

test("a turn that fails after a tool ran is saved", async (t) => {
  const { directory, run } = setup(t);
  fakeChat(t, { content: "answer" });
  assert.equal((await run("first turn")).code, 0);
  fakeChat(t, { tool_calls: [toolCall("call_1", "echo 42")] }, new Error("failed"));
  const { code, err } = await run("-c", "failed follow-up");
  assert.equal(code, 1);
  assert.match(err, /progress saved/);
  const messages = storage.loadSession(directory).messages;
  assert.deepEqual(messages.slice(-4).map((m) => m.role), ["user", "assistant", "tool", "assistant"]);
  assert.equal(messages.at(-2)!.content, "42\n\n[exit_code=0]");
  assert.match(messages.at(-1)!.content!, /turn stopped early: failed/);
});

test("an incomplete first turn is not saved", async (t) => {
  const { directory, run } = setup(t);
  fakeChat(t, () => {
    throw new Error("boom");
  });
  const { code, err } = await run("question");
  assert.equal(code, 1);
  assert.match(err, /boom/);
  assert.deepEqual(storage.listSessions(directory), []);
});

test("max_steps defaults to unlimited (0), respects config/CLI caps, --json incomplete, and REPL /continue", async (t) => {
  const { root, directory, run } = setup(t);
  const profile = path.join(root, "profiles", "default");
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, "PROMPT.md"), "sys");

  // 0) Unlimited by default: runs past multiple tool steps without hitting a cap
  let step = 0;
  fakeChat(t, () => (++step <= 3 ? { tool_calls: [toolCall(`u${step}`, `echo s${step}`)] } : { content: "finished all 3" }));
  const unlimitedRun = await run("run 3 steps");
  assert.equal(unlimitedRun.code, 0, unlimitedRun.err);
  assert.match(unlimitedRun.out, /finished all 3/);

  fs.writeFileSync(path.join(profile, "config.json"), JSON.stringify({ max_steps: 1 }));

  // --max-steps 0 overrides config.json max_steps back to unlimited
  step = 0;
  fakeChat(t, () => (++step <= 2 ? { tool_calls: [toolCall(`o${step}`, `echo o${step}`)] } : { content: "override unlimited" }));
  const overrideRun = await run("--max-steps", "0", "run 2 steps");
  assert.equal(overrideRun.code, 0, overrideRun.err);
  assert.match(overrideRun.out, /override unlimited/);

  // 1) --json emits an incomplete event with the wrap-up summary when max_steps is reached
  fakeChat(
    t,
    { tool_calls: [toolCall("c1", "echo part1")] },
    { content: "Done: part1. Next: part2." },
  );
  const jsonRun = await run("--json", "finish both");
  assert.equal(jsonRun.code, 1);
  const events = jsonRun.out.trim().split("\n").map((line) => JSON.parse(line));
  const incomplete = events.find((event) => event.type === "incomplete");
  assert.ok(incomplete, `expected incomplete event in ${jsonRun.out}`);
  assert.equal(incomplete.reason, "max_steps");
  assert.equal(incomplete.max_steps, 1);
  assert.match(incomplete.summary, /Done: part1/);

  // 2) REPL /continue picks up the saved incomplete session cleanly
  fakeChat(
    t,
    { tool_calls: [toolCall("c1", "echo step1")] },
    { content: "Done: step1. Next: step2." },
    { content: "All done with step2!" },
  );
  scriptLines(t, ["do two steps", "/continue", "/quit"]);
  const replRun = await run("--max-steps", "1");
  assert.equal(replRun.code, 0, replRun.err);
  assert.match(replRun.err, /reached max_steps=1; progress saved/);
  assert.match(replRun.out, /All done with step2!/);
  const saved = storage.loadSession(directory);
  assert.equal(saved.messages.at(-1)!.content, "All done with step2!");
});

test("a failed save keeps the in-memory and on-disk state", async (t) => {
  const { directory, run } = setup(t);
  fakeChat(t, { content: "answer" });
  assert.equal((await run("first turn")).code, 0);
  const session = storage.loadSession(directory);
  const original = storage.loadSession(directory);
  const args = cli.parseArgs(["--sessions-dir", directory]);
  t.mock.method(fs, "renameSync", () => {
    throw new Error("disk error");
  });
  await capture(() => assert.rejects(sessions.runSessionTurn(args, session, null, "failed follow-up"), /disk error/));
  t.mock.restoreAll();
  assert.deepEqual(session, original);
  assert.deepEqual(storage.loadSession(directory), original);
  assert.deepEqual(fs.readdirSync(directory), [`${original.id}.json`]); // no temp or lock file left behind
});

test("a stale session cannot overwrite a saved turn", async (t) => {
  const { directory, run } = setup(t);
  fakeChat(t, { content: "answer" });
  assert.equal((await run("first turn")).code, 0);
  const stale = storage.loadSession(directory);
  assert.equal((await run("-c", "second turn")).code, 0);
  await assert.rejects(storage.saveSession(directory, stale, stale.model, stale.auth_mode, []), /changed on disk/);
  assert.equal(storage.loadSession(directory).messages.length, 5);
});

test("REPL: /model and /effort, and effort persisting across resume", async (t) => {
  const { directory, run } = setup(t);
  const seen: [string, string | null | undefined][] = [];
  fakeChat(t, (_, options) => {
    seen.push([options.model, options.effort]);
    return { content: `${options.model}:${options.effort}` };
  });
  scriptLines(t, ["/model", "/effort", "/model custom-m1", "/effort high", "first turn", "/effort invalid", "/effort default", "second turn", "/quit"]);
  let result = await run("--auth", "api-key");
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /model: gpt-4o-mini/);
  assert.match(result.out, /effort: default/);
  assert.match(result.err, /\[model: custom-m1\]/);
  assert.match(result.err, /\[effort: high\]/);
  assert.match(result.err, /Invalid effort/);
  assert.match(result.err, /\[effort: default\]/);
  assert.deepEqual(seen, [["custom-m1", "high"], ["custom-m1", null]]);
  const saved = storage.loadSession(directory);
  assert.equal(saved.model, "custom-m1");
  assert.ok(!("effort" in saved));

  seen.length = 0;
  result = await run("--auth", "api-key", "--effort", "medium", "third");
  assert.equal(result.code, 0, result.err);
  result = await run("--auth", "api-key", "-c", "fourth");
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(seen, [["gpt-4o-mini", "medium"], ["gpt-4o-mini", "medium"]]);
});

test("effort levels are validated", () => {
  assert.equal(sessions.normalizeEffort("max"), "max");
  assert.equal(sessions.normalizeEffort(" Default "), null);
  assert.throws(() => sessions.normalizeEffort("minimal"), /Invalid effort/);
  assert.throws(() => sessions.normalizeEffort("ultra"), /Invalid effort/);
});

// ---- multi-line input -----------------------------------------------------------------------------

function read(lines: string[], pending: boolean[] = []): Promise<string> {
  const feed = [...lines];
  const waiting = [...pending];
  return repl.readMessage(async () => feed.shift()!, async () => waiting.shift() ?? false);
}

test("multi-line: single line, blocks, continuation, paste", async () => {
  assert.equal(await read(["hello"]), "hello");
  assert.equal(await read(['"""', "def f():", "    return 1", '"""']), "def f():\n    return 1");
  assert.equal(await read(['"""first', 'last"""']), "first\nlast");
  assert.equal(await read(['"""one line"""']), "one line");
  assert.equal(await read(["first \\", "second"]), "first \nsecond");
  assert.equal(await read(["a", "b", "c"], [true, true, false]), "a\nb\nc");
});

test("multi-line: Ctrl+C in a block cancels the message", async () => {
  const { Interrupted } = await import("../src/abort.ts");
  await assert.rejects(
    repl.readMessage(async (prompt) => {
      if (prompt === "... ") throw new Interrupted();
      return '"""';
    }, async () => false),
    repl.Cancelled,
  );
});

test("REPL sends a block as one turn", async (t) => {
  const { run } = setup(t);
  const calls = fakeChat(t, { content: "ok" });
  scriptLines(t, ['"""', "line 1", "line 2", '"""', "/quit"]);
  const { code, err } = await run("--system", "");
  assert.equal(code, 0, err);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].messages.at(-1)!.content, "line 1\nline 2");
});

test("command line: usage errors and help", async (t) => {
  setup(t);
  let result = await invoke("--sessions", "--login");
  assert.equal(result.code, 2);
  assert.match(result.err, /not allowed with argument/);
  result = await invoke("--max-steps", "many");
  assert.equal(result.code, 2);
  assert.match(result.err, /invalid int value/);
  result = await invoke("--auth", "magic");
  assert.equal(result.code, 2);
  result = await invoke("--help");
  assert.equal(result.code, 0);
  assert.match(result.out, /--profiles-dir/);
  assert.deepEqual(cli.parseArgs(["--resume", "abc", "go", "on"]).prompt, ["go", "on"]);
  assert.equal(cli.parseArgs(["--resume", "abc"]).resume, "abc");
  assert.equal(cli.parseArgs(["--resume", "--confirm"]).resume, "");
  assert.equal(cli.parseArgs(["--model=x"]).model, "x");
  assert.deepEqual(cli.parseArgs(["--", "-not-a-flag"]).prompt, ["-not-a-flag"]);
});
