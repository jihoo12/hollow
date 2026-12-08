import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test, type TestContext } from "node:test";

import * as cli from "../src/cli.ts";
import * as agent from "../src/agent.ts";
import * as canvasMod from "../src/canvas.ts";
import * as context from "../src/context.ts";
import * as llm from "../src/llm.ts";
import * as oauth from "../src/oauth.ts";
import * as sessions from "../src/sessions.ts";
import * as storage from "../src/storage.ts";
import * as swarmMod from "../src/swarm.ts";
import * as tools from "../src/tools.ts";
import * as ui from "../src/ui.ts";
import { capture, chatJson, fakeServer, invoke, jwt, scriptLines, setEnv, sse, tempDir, useEnv } from "./helpers.ts";

const FAR_FUTURE = 9999999999;

function setup(t: TestContext) {
  const home = tempDir(t);
  useEnv(t, home);
  const savedEndpoints = { ...oauth.endpoints };
  const savedOpen = ui.browser.open;
  ui.browser.open = () => {};
  t.after(() => {
    Object.assign(oauth.endpoints, savedEndpoints);
    ui.browser.open = savedOpen;
  });
  return { home, auth: path.join(home, ".hollow", "auth.json"), codex: path.join(home, ".codex", "auth.json") };
}

/** Point every OAuth endpoint at one fake server. */
async function fakeOpenAI(t: TestContext, ...responses: Parameters<typeof fakeServer>[1][]) {
  const server = await fakeServer(t, ...responses);
  Object.assign(oauth.endpoints, {
    authorize: `${server.url}/authorize`,
    token: `${server.url}/token`,
    revoke: `${server.url}/revoke`,
    responses: `${server.url}/responses`,
    models: `${server.url}/models`,
  });
  return server;
}

const form = (body: string) => Object.fromEntries(new URLSearchParams(body));

test("a custom chat endpoint uses the chat request, not OAuth", async (t) => {
  const { home, auth } = setup(t);
  storage.writeJson(auth, { access_token: "oauth-token" });
  const server = await fakeServer(t, { body: chatJson("hello") });
  const { code, out, err } = await invoke(
    "--base-url", server.url + "/v1/", "--api-key", "api-token", "--sessions-dir", path.join(home, "sessions"), "--system", "", "hi",
  );
  assert.equal(code, 0, err);
  assert.equal(out, "hello\n");
  const [request] = server.requests;
  assert.equal(request.url, "/v1/chat/completions");
  assert.equal(request.headers.authorization, "Bearer api-token");
  assert.deepEqual(JSON.parse(request.body), {
    model: llm.DEFAULT_MODEL, tools: [...tools.TOOLS, context.SPEC, agent.TASK_SPEC, canvasMod.SPEC, swarmMod.SWARM_SPEC], stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: "user", content: "hi" }],
  });
});

test("PKCE and the authorization URL", () => {
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
  assert.equal(oauth.pkceChallenge(verifier), challenge);
  const url = new URL(oauth.authorizationUrl(verifier, "expected-state", "expected-nonce", {
    redirectUri: "http://127.0.0.1:43210/auth/callback",
  }));
  assert.equal(`${url.origin}${url.pathname}`, oauth.endpoints.authorize);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: oauth.DYNAMIC_CLIENT_ID,
    response_type: "code",
    redirect_uri: "http://127.0.0.1:43210/auth/callback",
    scope: oauth.SCOPES,
    resource: oauth.RESOURCE,
    state: "expected-state",
    nonce: "expected-nonce",
    code_challenge_method: "S256",
    code_challenge: challenge,
    agent_name_hint: oauth.APP_NAME,
  });
  const reauth = new URL(oauth.authorizationUrl(verifier, "s", "n", {
    redirectUri: "http://127.0.0.1:43210/auth/callback", clientId: "oaiapp_existing", loginHint: "user@example.com",
  })).searchParams;
  assert.equal(reauth.get("client_id"), "oaiapp_existing");
  assert.equal(reauth.get("login_hint"), "user@example.com");
  assert.ok(!reauth.has("agent_name_hint"));
  assert.ok(!reauth.has("ext_agent_host_id"));
});

test("callback validation, and pasting the URL when the port is taken", async (t) => {
  setup(t);
  const redirectUri = "http://127.0.0.1:1455/auth/callback";
  const callback = redirectUri + "?code=test-code&state=expected&client_id=oaiapp_123";
  assert.deepEqual(oauth.parseCallback(callback, "expected", { redirectUri }), { code: "test-code", clientId: "oaiapp_123" });
  assert.throws(() => oauth.parseCallback(callback, "different", { redirectUri }), /state/);
  assert.throws(() => oauth.parseCallback(callback.replace("127.0.0.1", "example.invalid"), "expected", { redirectUri }), /callback URL/);
  assert.throws(() => oauth.parseCallback(redirectUri + "?code=test-code&state=expected", "expected", { redirectUri }), /client_id/);
  assert.throws(
    () => oauth.parseCallback(redirectUri + "?code=c&state=expected&client_id=dynamic_agent_client", "expected", { redirectUri }),
    /client_id/,
  );
  assert.throws(() => oauth.parseCallback(redirectUri + "?error=denied&state=expected", "expected", { redirectUri }), /authorization failed: denied/);

  const blocker = http.createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => blocker.close());
  const port = (blocker.address() as { port: number }).port;
  const busyRedirect = `http://127.0.0.1:${port}/auth/callback`;
  const opened: string[] = [];
  ui.browser.open = (url) => void opened.push(url);
  const { value } = await capture(() =>
    oauth.receiveCallback((uri) => `https://example.invalid/sign-in?r=${uri}`, "expected", {
      port,
      ask: async () => busyRedirect + "?code=test-code&state=expected&client_id=oaiapp_123",
    }),
  );
  assert.deepEqual(value, { code: "test-code", clientId: "oaiapp_123", redirectUri: busyRedirect });
  assert.equal(opened.length, 1);
});

test("the loopback server receives the code and client_id", async (t) => {
  setup(t);
  let page = "";
  ui.browser.open = (url) => {
    const redirect = new URL(url).searchParams.get("r")!;
    fetch(`${redirect}?code=local-code&state=expected&client_id=oaiapp_local`).then(async (r) => (page = await r.text()));
  };
  const { value, err } = await capture(() =>
    oauth.receiveCallback((uri) => `https://example.invalid/?r=${encodeURIComponent(uri)}`, "expected", {
      ask: async () => assert.fail("should not ask"),
    }),
  );
  assert.equal(value.code, "local-code");
  assert.equal(value.clientId, "oaiapp_local");
  assert.match(value.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  assert.ok(!err.includes("local-code"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(page, /Return to hollow/);
});

test("login exchanges the code and writes private credentials", async (t) => {
  const { auth } = setup(t);
  let nonce = "";
  let state = "";
  ui.browser.open = (url) => {
    const query = new URL(url).searchParams;
    nonce = query.get("nonce")!;
    state = query.get("state")!;
    fetch(`${query.get("redirect_uri")}?code=authorization-code&state=${state}&client_id=oaiapp_issued`);
  };
  const server = await fakeOpenAI(t, {});
  // The token reply needs the nonce, which is only known once the flow started: answer lazily.
  const tokenReply = () => JSON.stringify({
    access_token: "access", refresh_token: "refresh", scope: oauth.SCOPES, expires_in: 3600,
    id_token: jwt({ iss: oauth.ISSUER, aud: "oaiapp_issued", sub: "user-sub-1", nonce, email: "user@example.com", name: "Jihoo" }),
  });
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    if (String(input) === oauth.endpoints.token) {
      server.requests.push({ method: "POST", url: "/token", headers: Object.fromEntries(new Headers(init?.headers).entries()), body: String(init?.body) });
      return new Response(tokenReply(), { status: 200 });
    }
    return realFetch(input, init);
  });
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { code, err } = await invoke("--login", "--prompt-file", "missing.md");
  t.mock.timers.reset();
  assert.equal(code, 0, err);
  assert.ok(err.includes(auth));
  const saved = storage.readJson(auth);
  assert.equal(saved.client_id, "oaiapp_issued");
  assert.equal(saved.access_token, "access");
  assert.equal(saved.refresh_token, "refresh");
  assert.equal(saved.subject, "user-sub-1");
  assert.equal(saved.email, "user@example.com");
  assert.equal(saved.expires_at, 4600);
  assert.ok(saved.host_id);
  assert.equal(fs.statSync(auth).mode & 0o777, 0o600);
  const request = server.requests.find((r) => r.url === "/token")!;
  assert.equal(request.headers["content-type"], "application/x-www-form-urlencoded");
  const params = form(request.body);
  assert.equal(params.grant_type, "authorization_code");
  assert.equal(params.code, "authorization-code");
  assert.equal(params.client_id, "oaiapp_issued");
  assert.match(params.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  assert.equal(params.resource, oauth.RESOURCE);
  assert.match(params.code_verifier, /^[\w-]{43,128}$/);
});

test("login requires the direct usage scope, but keeps the registration", async (t) => {
  const { auth } = setup(t);
  await fakeOpenAI(t, { body: JSON.stringify({ access_token: "access", scope: "openid profile email", expires_in: 3600 }) });
  await assert.rejects(
    capture(() => oauth.login({
      ask: async (prompt) => {
        assert.match(prompt, /Paste/);
        return "";
      },
      port: -1, // not a valid port: no loopback server, straight to pasting
    })),
    /callback URL|invalid/i,
  );
  ui.browser.open = (url) => {
    const query = new URL(url).searchParams;
    fetch(`${query.get("redirect_uri")}?code=c&state=${query.get("state")}&client_id=oaiapp_issued`);
  };
  await assert.rejects(capture(() => oauth.login()), new RegExp(oauth.DIRECT_USAGE_SCOPE));
  assert.equal(storage.readJson(auth).client_id, "oaiapp_issued");
});

test("only hollow's own credentials are read", (t) => {
  const { auth, codex } = setup(t);
  assert.equal(oauth.loadCredentials(), null);
  storage.writeJson(codex, { tokens: { access_token: "codex-token", refresh_token: "codex" } });
  assert.equal(oauth.loadCredentials(), null);
  storage.writeJson(auth, { client_id: "oaiapp_1", access_token: "hollow-token" });
  const credentials = oauth.loadCredentials()!;
  assert.equal(credentials.path, auth);
  assert.equal(credentials.clientId, "oaiapp_1");
});

test("auto and explicit auth selection", async (t) => {
  const { auth } = setup(t);
  assert.equal(cli.selectCredentials(cli.parseArgs([])), null);
  const { code, err } = await invoke("--auth", "oauth", "hello");
  assert.equal(code, 1);
  assert.match(err, /--login/);
  storage.writeJson(auth, { client_id: "oaiapp_1", access_token: "access" });
  assert.equal(cli.selectCredentials(cli.parseArgs([]))!.path, auth);
  assert.equal(cli.selectCredentials(cli.parseArgs(["--auth", "api-key"])), null);
  assert.equal(cli.selectCredentials(cli.parseArgs(["--base-url", "http://example.invalid"])), null);
  setEnv(t, { OPENAI_API_KEY: "key" });
  assert.equal(cli.selectCredentials(cli.parseArgs([])), null);
  assert.equal(cli.selectCredentials(cli.parseArgs(["--auth", "oauth"]))!.path, auth);
  setEnv(t, { OPENAI_API_KEY: undefined, OPENAI_BASE_URL: "http://example.invalid" });
  assert.equal(cli.selectCredentials(cli.parseArgs([])), null);
});

test("model priorities", (t) => {
  setup(t);
  assert.equal(sessions.sessionModel(cli.parseArgs([]), "oauth"), oauth.DEFAULT_MODEL);
  assert.equal(sessions.sessionModel(cli.parseArgs([]), "api-key"), llm.DEFAULT_MODEL);
  setEnv(t, { OPENAI_MODEL: "chat-model", OPENAI_OAUTH_MODEL: "oauth-model" });
  assert.equal(sessions.sessionModel(cli.parseArgs([]), "oauth"), "oauth-model");
  assert.equal(sessions.sessionModel(cli.parseArgs([]), "api-key"), "chat-model");
  setEnv(t, { HOLLOW_MODEL: "both-models" });
  assert.equal(sessions.sessionModel(cli.parseArgs([]), "oauth"), "both-models");
  assert.equal(sessions.sessionModel(cli.parseArgs(["-m", "explicit"]), "oauth"), "explicit");
});

test("expired tokens are refreshed once", async (t) => {
  const { auth } = setup(t);
  storage.writeJson(auth, {
    client_id: "oaiapp_1", subject: "user-sub-1", access_token: "expired", refresh_token: "refresh",
    scope: oauth.SCOPES, expires_at: 100,
  });
  const server = await fakeOpenAI(t, { body: JSON.stringify({ access_token: "new", refresh_token: "rotated", expires_in: 3600 }) });
  const credentials = oauth.loadCredentials()!;
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  await credentials.refresh();
  await credentials.refresh();
  t.mock.timers.reset();
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].url, "/token");
  assert.equal(server.requests[0].headers["content-type"], "application/x-www-form-urlencoded");
  assert.deepEqual(form(server.requests[0].body), {
    grant_type: "refresh_token", client_id: "oaiapp_1", refresh_token: "refresh", resource: oauth.RESOURCE,
  });
  const saved = storage.readJson(auth);
  assert.equal(saved.access_token, "new");
  assert.equal(saved.refresh_token, "rotated");
  assert.equal(saved.expires_at, 3700);
});

test("logout revokes and removes credentials", async (t) => {
  const { auth } = setup(t);
  storage.writeJson(auth, { client_id: "oaiapp_1", access_token: "access", refresh_token: "refresh" });
  const server = await fakeOpenAI(t, {});
  const { code, err } = await invoke("--logout");
  assert.equal(code, 0, err);
  assert.match(err, /logged out/);
  assert.ok(!fs.existsSync(auth));
  assert.equal(server.requests[0].url, "/revoke");
  assert.deepEqual(form(server.requests[0].body), { token: "refresh", token_type_hint: "refresh_token", client_id: "oaiapp_1" });
});

test("--models lists the visible models", async (t) => {
  const { auth } = setup(t);
  storage.writeJson(auth, { client_id: "oaiapp_1", access_token: "access", expires_at: FAR_FUTURE });
  const server = await fakeOpenAI(t, { body: JSON.stringify({ models: [
    { slug: "gpt-5.6-sol", display_name: "GPT-5.6", visibility: "list" },
    { slug: "hidden-model", display_name: "Hidden", visibility: "hide" },
  ] }) });
  const { code, out, err } = await invoke("--models");
  assert.equal(code, 0, err);
  assert.equal(out, "gpt-5.6-sol\tGPT-5.6\n");
  assert.equal(server.requests[0].url, "/models");
  assert.equal(server.requests[0].headers.authorization, "Bearer access");
});

test("the Responses payload: instructions, flat tools, effort", () => {
  const payload = oauth.responsesPayload([{ role: "system", content: "Be concise" }, { role: "user", content: "hello" }], "oauth-model", tools.TOOLS);
  assert.equal(payload.model, "oauth-model");
  assert.equal(payload.instructions, "Be concise");
  assert.equal(payload.store, false);
  assert.equal(payload.stream, true);
  assert.deepEqual(payload.input, [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }]);
  assert.deepEqual(payload.tools, [{ type: "function", strict: false, ...tools.TOOLS[0].function }]);
  assert.ok(!("instructions" in oauth.responsesPayload([], "oauth-model", [])));
  assert.deepEqual(oauth.responsesPayload([{ role: "user", content: "hi" }], "m", [], "xhigh", "sess-1").reasoning, { effort: "xhigh" });
  assert.equal(oauth.responsesPayload([{ role: "user", content: "hi" }], "m", [], null, "sess-1").prompt_cache_key, "sess-1");
  assert.ok(!("prompt_cache_key" in oauth.responsesPayload([{ role: "user", content: "hi" }], "m", [])));
  assert.ok(!("reasoning" in oauth.responsesPayload([{ role: "user", content: "hi" }], "m", [])));
});

test("an OAuth turn streams over SSE and round-trips a function call", async (t) => {
  const { home, auth } = setup(t);
  storage.writeJson(auth, { client_id: "oaiapp_1", access_token: "access", expires_at: FAR_FUTURE });
  const directory = path.join(home, "sessions");
  const text = { type: "message", content: [{ type: "output_text", text: "Checking." }] };
  const fn = { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: '{"command":"echo 42"}' };
  const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" };
  const server = await fakeOpenAI(
    t,
    { headers: { "Content-Type": "text/event-stream" }, body: sse(
      { type: "response.output_item.done", output_index: 0, item: reasoning },
      { type: "response.output_text.delta", output_index: 1, delta: "Check" },
      { type: "response.output_text.delta", output_index: 1, delta: "ing." },
      { type: "response.output_item.done", output_index: 2, item: fn },
      { type: "response.completed", response: { output: [reasoning, text, fn] } },
    ) },
    { headers: { "Content-Type": "text/event-stream" }, body: sse(
      { type: "response.output_text.delta", delta: "The answer is " },
      { type: "response.output_text.delta", delta: "42." },
      { type: "response.completed" },
    ) },
  );
  const { code, out, err } = await invoke("--sessions-dir", directory, "--system", "", "find answer");
  assert.equal(code, 0, err);
  assert.equal(out, "Checking.\nThe answer is 42.\n");
  const [first, second] = server.requests;
  assert.equal(first.url, "/responses");
  assert.equal(first.headers.authorization, "Bearer access");
  assert.equal(first.headers["content-type"], "application/json");
  assert.equal(first.headers.accept, "text/event-stream");
  const payload = JSON.parse(second.body);
  assert.equal(payload.model, oauth.DEFAULT_MODEL);
  assert.ok(!("instructions" in payload));
  assert.deepEqual(payload.input[1], reasoning);
  assert.equal(payload.input[2].content[0].text, "Checking.");
  const { id: _, ...call } = fn;
  assert.deepEqual(payload.input[3], call);
  assert.deepEqual(payload.input[4], { type: "function_call_output", call_id: "call_1", output: "42\n\n[exit_code=0]" });
  const session = storage.loadSession(directory);
  assert.equal(session.auth_mode, "oauth");
  assert.equal(session.messages[1].tool_calls![0].id, "call_1");
  assert.deepEqual(session.messages[1].reasoning_items, [reasoning]);
  assert.equal(session.messages.at(-1)!.content, "The answer is 42.");
});

test("a 401 from Responses refreshes the token and retries once", async (t) => {
  const { auth } = setup(t);
  storage.writeJson(auth, { client_id: "oaiapp_1", access_token: "old", refresh_token: "refresh", scope: oauth.SCOPES, expires_at: FAR_FUTURE });
  const server = await fakeOpenAI(
    t,
    { status: 401, body: "unauthorized" },
    { body: JSON.stringify({ access_token: "new", expires_in: 3600 }) },
    { headers: { "Content-Type": "text/event-stream" }, body: sse({ type: "response.completed" }) },
  );
  await oauth.callResponses([], { credentials: oauth.loadCredentials()!, model: "oauth-model", tools: [] });
  assert.deepEqual(server.requests.map((r) => r.url), ["/responses", "/token", "/responses"]);
  assert.equal(server.requests[0].headers.authorization, "Bearer old");
  assert.deepEqual(form(server.requests[1].body), { grant_type: "refresh_token", client_id: "oaiapp_1", refresh_token: "refresh", resource: oauth.RESOURCE });
  assert.equal(server.requests[2].headers.authorization, "Bearer new");
});

test("REPL /model lists OAuth models and /effort the model's levels", async (t) => {
  const { home, auth } = setup(t);
  storage.writeJson(auth, { client_id: "oaiapp_1", access_token: "access", expires_at: FAR_FUTURE });
  await fakeOpenAI(t, { body: JSON.stringify({ models: [
    { slug: "gpt-5.6-sol", display_name: "GPT-5.6", visibility: "list" },
    { slug: "gpt-5.4", display_name: "GPT-5.4", visibility: "list" },
    { slug: "gpt-6.2-sol", display_name: "GPT-6.2", visibility: "hide", supported_reasoning_levels: [
      { effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }, { effort: "max" }, { effort: "ultra" },
    ] },
  ] }) });
  scriptLines(t, ["/model", "/quit"]);
  let result = await invoke("--sessions-dir", path.join(home, "sessions"));
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /\* gpt-5\.6-sol\tGPT-5\.6/);
  assert.match(result.out, / {3}gpt-5\.4\tGPT-5\.4/);
  scriptLines(t, ["/effort", "/quit"]);
  result = await invoke("--sessions-dir", path.join(home, "sessions"), "-m", "gpt-6.2-sol");
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /effort: default {2}\(choices: low, medium, high, xhigh, max, default\)/);
});
