import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test, type TestContext } from "node:test";

import * as cli from "../src/cli.ts";
import * as sessions from "../src/sessions.ts";
import * as web from "../src/web.ts";
import { capture, fakeChat, invoke, tempDir, toolCall, useEnv } from "./helpers.ts";

async function setup(t: TestContext) {
  const root = tempDir(t);
  useEnv(t, root, { OPENAI_API_KEY: "test" });
  const args = cli.parseArgs([
    "--sessions-dir", path.join(root, "sessions"), "--profiles-dir", path.join(root, "profiles"),
    "--base-url", "http://example.invalid/v1", "-m", "fake",
  ]);
  const app = new web.WebApp(args, null, await sessions.activateSession(args, "api-key", null));
  await app.serve(0);
  t.after(() => app.close());
  const profile = path.join(root, "profiles", "default");
  return { root, app, profile, request: requester(app) };
}

interface Reply {
  status: number;
  body: any; // parsed JSON for /api/, text otherwise
  headers: http.IncomingHttpHeaders;
}

function requester(app: web.WebApp) {
  return (method: string, urlPath: string, body?: unknown, options: { token?: boolean; host?: string } = {}) =>
    new Promise<Reply>((resolve, reject) => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (options.token !== false) headers["X-Hollow-Token"] = app.token;
      if (options.host) headers.Host = options.host;
      const request = http.request({ host: "127.0.0.1", port: app.port, method, path: urlPath, headers }, (response) => {
        let raw = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (raw += chunk));
        response.on("end", () => {
          const isJson = String(response.headers["content-type"]).startsWith("application/json");
          resolve({ status: response.statusCode!, body: isJson && raw ? JSON.parse(raw) : raw, headers: response.headers });
        });
      });
      request.on("error", reject);
      request.end(body === undefined ? undefined : JSON.stringify(body));
    });
}

/** Collect the hub's events from now on. */
function record(app: web.WebApp, t: TestContext): Record<string, any>[] {
  const events: Record<string, any>[] = [];
  const unsubscribe = app.hub.subscribe((line) => events.push(JSON.parse(line)));
  t.after(unsubscribe);
  return events;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the API needs the token and a local Host header", async (t) => {
  const { request } = await setup(t);
  assert.equal((await request("GET", "/")).status, 200);
  assert.equal((await request("GET", "/api/state", undefined, { token: false })).status, 401);
  assert.equal((await request("POST", "/api/send", { text: "hi" }, { token: false })).status, 401);
  assert.equal((await request("GET", "/api/state", undefined, { host: "evil.example" })).status, 403);
  const { status, body } = await request("GET", "/api/state");
  assert.equal(status, 200);
  assert.deepEqual([body.model, body.profile, body.messages, body.ui], ["fake", "default", [], "builtin"]);
  assert.deepEqual(body.delegates.map((p: { name: string }) => p.name), ["claude", "agy"]);
});

test("a turn streams events and saves the session", async (t) => {
  const { app, request } = await setup(t);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => void (release = resolve));
  fakeChat(t, async (messages, options) => {
    if (messages.at(-1)!.role === "user") return { content: null, tool_calls: [toolCall("c1")] };
    await gate;
    options.onText!("done");
    return { content: "done" };
  });
  const events = record(app, t);
  assert.equal((await request("POST", "/api/send", { text: "go" })).status, 202);
  const busy = await request("POST", "/api/command", { action: "new_session" });
  assert.equal(busy.status, 409);
  assert.match(busy.body.error, /busy/);
  assert.equal((await request("POST", "/api/send", { text: "again" })).status, 409);
  release();
  await app.running;
  assert.deepEqual(events.map((event) => event.type), ["turn_start", "tool_call", "tool_result", "text", "text_end", "idle"]);
  assert.match(events[2].result, /hi/);
  const state = (await request("GET", "/api/state")).body;
  assert.equal(state.busy, false);
  assert.equal(state.session.saved, true);
  assert.deepEqual(state.messages.map((m: { role: string }) => m.role), ["user", "assistant", "tool", "assistant"]);
  assert.equal(state.sessions[0].preview, "go");
});

test("the events stream replays the running turn and sends live events", async (t) => {
  const { app } = await setup(t);
  app.hub.startTurn("hello");
  const response = await fetch(`http://127.0.0.1:${app.port}/api/events`, { headers: { "X-Hollow-Token": app.token } });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  app.hub.emit("text", { text: "hi" });
  let text = "";
  while (!text.includes('"text":"hi"')) text += (await reader.read()).value;
  await reader.cancel();
  assert.match(text, /^: hello\n\ndata: \{"type":"turn_start","text":"hello"\}\n\ndata: \{"type":"text","text":"hi"\}\n\n/);
});

test("a failed turn reports the error and frees the session", async (t) => {
  const { app, request } = await setup(t);
  fakeChat(t, new Error("model down"));
  const events = record(app, t);
  await request("POST", "/api/send", { text: "go" });
  await app.running;
  assert.deepEqual(events.slice(-2), [{ type: "error", text: "model down" }, { type: "idle" }]);
  assert.equal((await request("POST", "/api/command", { action: "new_session" })).status, 200);
});

test("Stop interrupts a running command and the progress is saved", async (t) => {
  const { app, request } = await setup(t);
  fakeChat(t, { content: null, tool_calls: [toolCall("c1", "sleep 30")] });
  const events = record(app, t);
  await request("POST", "/api/send", { text: "go" });
  while (!events.some((event) => event.type === "tool_call")) await wait(10);
  assert.deepEqual((await request("POST", "/api/stop", {})).body, { stopping: true });
  await app.running;
  assert.deepEqual((await request("POST", "/api/stop", {})).body, { stopping: false });
  assert.ok(events.some((event) => event.type === "notice" && /progress saved/.test(event.text)));
  assert.ok(!events.some((event) => event.type === "error"));
  const state = (await request("GET", "/api/state")).body;
  assert.equal(state.session.saved, true);
  assert.match(state.messages.at(-1).content, /interrupted by the user/);
});

test("commands change settings", async (t) => {
  const { request } = await setup(t);
  assert.equal((await request("POST", "/api/command", { action: "effort", value: "high" })).body.effort, "high");
  const state = (await request("POST", "/api/command", { action: "new_profile", value: "research" })).body;
  assert.deepEqual([state.profile, state.profiles], ["research", ["default", "research"]]);
  assert.equal((await request("POST", "/api/command", { action: "confirm", value: "1" })).body.confirm, true);
  const bad = await request("POST", "/api/command", { action: "effort", value: "loud" });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /Invalid effort/);
  assert.equal((await request("POST", "/api/command", { action: "nope" })).status, 400);
});

test("confirm waits for the matching answer", async (t) => {
  const { app, request } = await setup(t);
  const events = record(app, t);
  const answer = app.hub.askConfirm();
  const ask = events.find((event) => event.type === "confirm")!.id;
  assert.equal((await request("POST", "/api/confirm", { id: "wrong", allow: true })).status, 409);
  assert.equal((await request("POST", "/api/confirm", { id: ask, allow: true })).status, 200);
  assert.equal(await answer, true);
  assert.equal((await request("POST", "/api/confirm", { id: ask, allow: false })).status, 409);
  assert.equal(events.at(-1)!.type, "confirmed");
});

test("--web takes no prompt", async (t) => {
  useEnv(t, tempDir(t), { OPENAI_API_KEY: "test" });
  const { code, err } = await invoke("--web", "hello");
  assert.equal(code, 1);
  assert.match(err, /--web takes no prompt/);
});

// ---- the UI the agent can rewrite -----------------------------------------------------------------

test("the profile's ui/ replaces the built-in page; /_safe/ keeps it", async (t) => {
  const { profile, request } = await setup(t);
  const builtin = await request("GET", "/");
  assert.match(builtin.body, /<title>hollow<\/title>/);
  assert.match(builtin.body, /\/_hollow\/live\.js/);
  assert.match(String(builtin.headers["content-security-policy"]), /default-src 'self'/);
  // bundled renderers (marked, D3.js, KaTeX) are served next to the page, from both / and /_safe/
  assert.match(builtin.body, /<script src="marked\.js"><\/script>/);
  assert.match(builtin.body, /<script src="katex\.min\.js"><\/script>/);
  assert.match(builtin.body, /<link rel="stylesheet" href="katex\.min\.css">/);
  for (const [url, type, pattern] of [
    ["/marked.js", /text\/javascript/, /marked v\d+/],
    ["/_safe/marked.js", /text\/javascript/, /marked v\d+/],
    ["/d3.min.js", /text\/javascript/, /d3/],
    ["/_safe/d3.min.js", /text\/javascript/, /d3/],
    ["/katex.min.js", /text\/javascript/, /katex/i],
    ["/katex.min.css", /text\/css/, /\.katex/],
    ["/fonts/KaTeX_Main-Regular.woff2", /font\/woff2/, /./],
  ] as const) {
    const asset = await request("GET", url);
    assert.equal(asset.status, 200, url);
    assert.match(String(asset.headers["content-type"]), type, url);
    assert.match(String(asset.body), pattern, url);
  }

  fs.mkdirSync(path.join(profile, "ui", "lib"), { recursive: true });
  fs.writeFileSync(path.join(profile, "ui", "index.html"), "<!doctype html><html><body><h1>mine</h1></body></html>");
  fs.writeFileSync(path.join(profile, "ui", "lib", "app.js"), "console.log(1)");
  const mine = await request("GET", "/");
  assert.equal(mine.body, '<!doctype html><html><body><h1>mine</h1><script src="/_hollow/live.js"></script></body></html>');
  const script = await request("GET", "/lib/app.js");
  assert.equal(script.body, "console.log(1)");
  assert.match(String(script.headers["content-type"]), /text\/javascript/);
  assert.equal((await request("GET", "/api/state")).body.ui, "profile");

  const safe = await request("GET", "/_safe/");
  assert.match(safe.body, /<title>hollow<\/title>/);
  assert.doesNotMatch(safe.body, /live\.js/);
  assert.equal((await request("GET", "/_safe")).status, 308);
  assert.match((await request("GET", "/_hollow/live.js")).body, /ui_changed/);
});

test("static files can't escape the UI folder", async (t) => {
  const { root, profile, request } = await setup(t);
  fs.mkdirSync(path.join(profile, "ui"), { recursive: true });
  fs.writeFileSync(path.join(profile, "ui", "index.html"), "ui");
  fs.writeFileSync(path.join(root, "secret.txt"), "secret");
  for (const probe of ["/../../secret.txt", "/%2e%2e/%2e%2e/secret.txt", "/..%2f..%2fsecret.txt", "/missing.js"]) {
    const reply = await request("GET", probe);
    assert.equal(reply.status, 404, probe);
    assert.doesNotMatch(String(reply.body), /secret/);
  }
  assert.equal((await request("POST", "/index.html", {})).status, 405);
  assert.equal(web.resolveStatic(path.join(profile, "ui"), "/../../secret.txt"), null);
});

test("editing ui/ tells open pages to reload, without replaying it to later pages", async (t) => {
  const { app, profile } = await setup(t);
  const events = record(app, t);
  app.checkUi();
  assert.equal(events.length, 0);
  fs.mkdirSync(path.join(profile, "ui"), { recursive: true });
  fs.writeFileSync(path.join(profile, "ui", "index.html"), "v1");
  app.checkUi();
  assert.deepEqual(events, [{ type: "ui_changed" }]);
  app.checkUi();
  assert.equal(events.length, 1); // nothing changed since
  fs.writeFileSync(path.join(profile, "ui", "style.css"), "body{}");
  app.checkUi();
  assert.equal(events.length, 2);
  const late: string[] = [];
  app.hub.subscribe((line) => late.push(line))();
  assert.deepEqual(late, []);
});

test("the poller notices edits on its own", async (t) => {
  const { app, profile } = await setup(t);
  const events = record(app, t);
  fs.mkdirSync(path.join(profile, "ui"), { recursive: true });
  fs.writeFileSync(path.join(profile, "ui", "index.html"), "v1");
  const deadline = Date.now() + 5000;
  while (!events.length && Date.now() < deadline) await wait(50);
  assert.deepEqual(events, [{ type: "ui_changed" }]);
});

test("the profile's ui/custom.css and ui/custom.js layer onto the built-in page without forking index.html", async (t) => {
  const { root, profile, request } = await setup(t);
  fs.writeFileSync(path.join(root, "secret.txt"), "secret");
  assert.equal((await request("GET", "/_custom/custom.css")).status, 404);

  const uiDir = path.join(profile, "ui");
  fs.mkdirSync(uiDir, { recursive: true });
  fs.writeFileSync(path.join(uiDir, "custom.css"), "body { border-top: 2px solid red; }");

  const cssOnly = await request("GET", "/");
  assert.equal(cssOnly.status, 200);
  assert.match(cssOnly.body, /<title>hollow<\/title>/);
  const head = cssOnly.body.slice(0, cssOnly.body.toLowerCase().indexOf("</head>"));
  assert.match(head, /<link rel="stylesheet" href="\/_custom\/custom\.css">/i);
  assert.doesNotMatch(cssOnly.body, /\/_custom\/custom\.js/);
  assert.equal((await request("GET", "/api/state")).body.ui, "layered");

  const cssFile = await request("GET", "/_custom/custom.css");
  assert.equal(cssFile.status, 200);
  assert.match(String(cssFile.headers["content-type"]), /text\/css/);
  assert.match(cssFile.body, /border-top: 2px solid red/);

  // traversal out of ui/ via /_custom/ is blocked
  for (const probe of ["/_custom/../../secret.txt", "/_custom/%2e%2e/%2e%2e/secret.txt"]) {
    const blocked = await request("GET", probe);
    assert.equal(blocked.status, 404, probe);
    assert.doesNotMatch(String(blocked.body), /secret/);
  }

  // /_safe/ stays completely free of custom layers and live reload
  const safe = await request("GET", "/_safe/");
  assert.doesNotMatch(safe.body, /\/_custom\//);
  assert.doesNotMatch(safe.body, /live\.js/);

  // adding custom.js + sibling asset
  fs.writeFileSync(path.join(uiDir, "custom.js"), "window.__customLoaded = true;");
  fs.writeFileSync(path.join(uiDir, "helper.js"), "export const x = 1;");
  const both = await request("GET", "/");
  assert.match(both.body, /<script src="\/_custom\/custom\.js"><\/script><script src="\/_hollow\/live\.js"><\/script><\/body>/i);
  assert.equal((await request("GET", "/_custom/helper.js")).body, "export const x = 1;");

  // built-in page includes the safe widget compose bridge
  assert.match(both.body, /hollow-compose/);
  assert.match(both.body, /layered UI/);

  // adding ui/index.html switches to full profile override and disables /_custom/
  fs.writeFileSync(path.join(uiDir, "index.html"), "<!doctype html><html><body>full</body></html>");
  assert.equal((await request("GET", "/api/state")).body.ui, "profile");
  assert.equal((await request("GET", "/_custom/custom.css")).status, 404);
});

test("ui edits during a busy turn emit ui_pending once and defer ui_changed until after idle", async (t) => {
  const { app, profile, request } = await setup(t);
  const uiDir = path.join(profile, "ui");
  fs.mkdirSync(uiDir, { recursive: true });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));

  fakeChat(t, async () => {
    fs.writeFileSync(path.join(uiDir, "custom.css"), "body { color: red; }");
    app.checkUi();
    fs.writeFileSync(path.join(uiDir, "custom.js"), "console.log('hi');");
    app.checkUi();
    await hold;
    return { content: "styled" };
  });

  const events = record(app, t);
  assert.equal((await request("POST", "/api/send", { text: "style the ui" })).status, 202);
  while (!events.some((event) => event.type === "ui_pending")) await wait(10);

  // while busy: exactly one ui_pending and no ui_changed yet
  assert.equal(events.filter((event) => event.type === "ui_pending").length, 1);
  assert.equal(events.filter((event) => event.type === "ui_changed").length, 0);

  release();
  await app.running;

  // after the turn ends: ui_changed fires once, strictly after idle
  const types = events.map((event) => event.type);
  assert.equal(types.filter((type) => type === "ui_changed").length, 1);
  assert.ok(types.indexOf("idle") < types.indexOf("ui_changed"));
  assert.match((await request("GET", "/_hollow/live.js")).body, /ui_pending/);
});

test("switching profiles switches the page", async (t) => {
  const { app, root, request } = await setup(t);
  const other = path.join(root, "profiles", "fancy", "ui");
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, "index.html"), "fancy");
  const events = record(app, t);
  await capture(() => request("POST", "/api/command", { action: "profile", value: "fancy" }));
  assert.match((await request("GET", "/")).body, /^fancy/);
  assert.deepEqual(events, [{ type: "ui_changed" }]);
});

test("editing a message drops it and what followed, then runs the new text", async (t) => {
  const { app, request } = await setup(t);
  const calls = fakeChat(t, (messages) => ({ content: `answer to ${messages.at(-1)!.content}` }));
  for (const text of ["first", "second", "third"]) {
    await request("POST", "/api/send", { text });
    await app.running;
  }
  const before = (await request("GET", "/api/state")).body;
  const second = before.messages.find((m: { content: string }) => m.content === "second");
  assert.equal(second.index, 3); // the system prompt is index 0
  assert.equal((await request("POST", "/api/edit", { index: 2, text: "x" })).status, 400); // an assistant message
  const events = record(app, t);
  assert.equal((await request("POST", "/api/edit", { index: second.index, text: "second, better" })).status, 202);
  await app.running;
  assert.deepEqual(events[0], { type: "turn_start", text: "second, better", from: 3 });
  assert.deepEqual(calls.at(-1)!.messages.slice(1).map((m) => m.content), ["first", "answer to first", "second, better"]);
  const after = (await request("GET", "/api/state")).body;
  assert.deepEqual(after.messages.map((m: { content: string }) => m.content), ["first", "answer to first", "second, better", "answer to second, better"]);
});

test("a failed edit keeps the conversation as it was", async (t) => {
  const { app, request } = await setup(t);
  let fail = false;
  fakeChat(t, () => {
    if (fail) throw new Error("model down");
    return { content: "ok" };
  });
  await request("POST", "/api/send", { text: "keep me" });
  await app.running;
  fail = true;
  await request("POST", "/api/edit", { index: 1, text: "replace" });
  await app.running;
  const state = (await request("GET", "/api/state")).body;
  assert.deepEqual(state.messages.map((m: { content: string }) => m.content), ["keep me", "ok"]);
});

test("profile changes: an event after the turn, a diff, and undo", async (t) => {
  const { app, request, profile } = await setup(t);
  let step = 0;
  fakeChat(t, () => (++step === 1 ? { tool_calls: [toolCall("1", `echo better > ${profile}/PROMPT.md`)] } : { content: "done" }));
  const events = record(app, t);
  await request("POST", "/api/send", { text: "improve your prompt" });
  await app.running;
  const changed = events.find((event) => event.type === "profile_changed");
  assert.deepEqual(changed?.files, [{ path: "PROMPT.md", status: "modified" }]);
  const diff = (await request("GET", "/api/profile_diff")).body;
  assert.equal(diff.files[0].path, "PROMPT.md");
  assert.match(diff.files[0].diff, /\n\+better\n/);
  assert.match(diff.since.label, /improve your prompt/);
  const undone = (await request("POST", "/api/command", { action: "undo" })).body;
  assert.match(undone.message, /Reverted M PROMPT\.md/);
  assert.notEqual(fs.readFileSync(path.join(profile, "PROMPT.md"), "utf8"), "better\n");
  assert.deepEqual((await request("GET", "/api/profile_diff")).body.files, []);
});

test("a sub-agent's events carry its id, between task_start and task_end, and its work is shown after the turn", () => {
  const hub = new web.Hub();
  const lines: string[] = [];
  hub.subscribe((line) => void lines.push(line));
  const page = new web.WebFrontend(hub);
  page.toolCall("task", "find it");
  const sub = page.subagent("find it");
  sub.text("looking");
  sub.toolCall("bash", "ls");
  sub.toolResult("bash", "a");
  sub.close();
  page.toolResult("task", "found");
  const events = lines.map((line) => JSON.parse(line));
  const id = events[1].id;
  assert.deepEqual(events, [
    { type: "tool_call", name: "task", detail: "find it" },
    { type: "task_start", id, title: "find it" },
    { type: "text", text: "looking", task: id },
    { type: "tool_call", name: "bash", detail: "ls", task: id },
    { type: "tool_result", name: "bash", result: "a", task: id },
    { type: "task_end", task: id },
    { type: "tool_result", name: "task", result: "found" },
  ]);
  const shown = web.visibleMessage({ role: "tool", tool_call_id: "t", content: "found", subagent: [{ role: "assistant", content: "x" }] });
  assert.deepEqual(shown.subagent, [{ role: "assistant", content: "x" }]);
});

test("--json: a sub-agent's events carry its id too", async () => {
  const ui = await import("../src/ui.ts");
  const { out } = await capture(async () => {
    const json = new ui.JsonLines();
    const sub = json.subagent("job");
    sub.toolCall("bash", "ls");
    sub.close();
  });
  assert.deepEqual(out.trim().split("\n").map((line) => JSON.parse(line)), [
    { type: "task_start", id: "t1", title: "job" },
    { type: "tool_call", name: "bash", detail: "ls", task: "t1" },
    { type: "task_end", task: "t1" },
  ]);
});

test("reaching max_steps emits an incomplete event, keeps summary, and lets a follow-up continue", async (t) => {
  const { app, request } = await setup(t);
  app.args.maxSteps = 1;
  fakeChat(
    t,
    { tool_calls: [toolCall("c1", "echo step1")] },
    { content: "Done: step1. Remaining: step2. Next: run step2." },
    { content: "Finished step2." },
  );
  const events = record(app, t);
  assert.equal((await request("POST", "/api/send", { text: "big job" })).status, 202);
  await app.running;
  const incomplete = events.find((event) => event.type === "incomplete");
  assert.deepEqual(incomplete, {
    type: "incomplete",
    reason: "max_steps",
    max_steps: 1,
    summary: "Done: step1. Remaining: step2. Next: run step2.",
  });
  assert.equal(events.some((event) => event.type === "error"), false);
  const state = (await request("GET", "/api/state")).body;
  assert.match(state.messages.at(-1).content, /Done: step1[\s\S]*max_steps=1/);

  assert.equal((await request("POST", "/api/send", { text: "continue" })).status, 202);
  await app.running;
  const resumed = (await request("GET", "/api/state")).body;
  assert.equal(resumed.messages.at(-1).content, "Finished step2.");
});
