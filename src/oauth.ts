/** Official Sign in with ChatGPT (OAuth 2.0 / OIDC with PKCE) and the Responses API client. */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { Interrupted } from "./abort.ts";
import { connect, HttpError, sseData, Streamed, withRetries } from "./llm.ts";
import { isNotFound, readJson, utcNow, withFileLock, writeJson } from "./storage.ts";
import type { Message, TextCallback, TokenUsage, ToolCall, ToolSpec } from "./types.ts";
import { isRecord } from "./types.ts";
import * as ui from "./ui.ts";

export const ISSUER = "https://auth.openai.com";
export const RESOURCE = "https://api.openai.com/v1";
/** Remote endpoints. Tests point them at a local fake server. */
export const endpoints = {
  authorize: "https://auth.openai.com/api/accounts/authorize",
  token: "https://auth.openai.com/api/accounts/oauth/token",
  revoke: "https://auth.openai.com/api/accounts/oauth/revoke",
  responses: "https://api.openai.com/v1/responses",
  models: "https://api.openai.com/v1/models",
};
export const CALLBACK_PATH = "/auth/callback";
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const APP_NAME = "hollow";
export const DIRECT_USAGE_SCOPE = "chatgpt.tokens.use.direct";
export const SCOPES = `openid profile email offline_access resource.invoke ${DIRECT_USAGE_SCOPE}`;
export const DEFAULT_MODEL = "gpt-5.6-sol";
export const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
export const TOKEN_FIELDS = ["access_token", "refresh_token", "id_token", "scope", "expires_at"] as const;
const CALLBACK_WAIT_MS = 180_000;

type Doc = Record<string, unknown>;

const str = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const token = (bytes: number) => crypto.randomBytes(bytes).toString("base64url");

export function authPath(home: string = os.homedir()): string {
  return path.join(home, ".hollow", "auth.json");
}

export function pkceChallenge(verifier: string): string {
  return crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function validateClientId(clientId: string | null | undefined): string {
  if (!clientId || !CLIENT_ID_RE.test(clientId) || clientId === DYNAMIC_CLIENT_ID) {
    throw new Error("Missing or invalid OAuth client_id.");
  }
  return clientId;
}

export interface AuthorizationOptions {
  redirectUri: string;
  clientId?: string | null;
  appName?: string;
  loginHint?: string | null;
  hostId?: string | null;
}

export function authorizationUrl(verifier: string, state: string, nonce: string, options: AuthorizationOptions): string {
  const params = new URLSearchParams({
    client_id: options.clientId || DYNAMIC_CLIENT_ID,
    response_type: "code",
    redirect_uri: options.redirectUri,
    scope: SCOPES,
    resource: RESOURCE,
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: pkceChallenge(verifier),
  });
  if (options.hostId) params.set("ext_agent_host_id", options.hostId);
  if (!options.clientId) params.set("agent_name_hint", options.appName ?? APP_NAME);
  if (options.loginHint) params.set("login_hint", options.loginHint);
  return `${endpoints.authorize}?${params}`;
}

/** An OAuth error the provider reported (as opposed to a malformed or forged callback). */
export class AuthorizationFailed extends Error {}

export function parseCallback(
  url: string,
  state: string,
  options: { redirectUri: string; expectedClientId?: string | null },
): { code: string; clientId: string } {
  let parsed: URL;
  let expected: URL;
  try {
    parsed = new URL(url);
    expected = new URL(options.redirectUri);
  } catch {
    throw new Error("Invalid OAuth callback URL.");
  }
  if (parsed.protocol !== expected.protocol || parsed.host !== expected.host || parsed.pathname !== expected.pathname) {
    throw new Error("Invalid OAuth callback URL.");
  }
  const query = parsed.searchParams;
  const states = query.getAll("state");
  if (states.length !== 1 || !sameSecret(states[0], state)) throw new Error("Invalid OAuth callback state.");
  if (query.has("error")) {
    const detail = query.get("error_description") ?? query.get("error");
    throw new AuthorizationFailed(`ChatGPT authorization failed: ${detail}`);
  }
  const codes = query.getAll("code");
  if (codes.length !== 1 || !codes[0]) throw new Error("Missing or invalid OAuth authorization code.");
  const returnedIds = query.getAll("client_id");
  if (returnedIds.length > 1) throw new Error("Invalid OAuth callback client_id.");
  const returnedId = returnedIds[0] ?? null;
  if (options.expectedClientId && returnedId && returnedId !== options.expectedClientId) {
    throw new Error("Mismatched OAuth callback client_id.");
  }
  return { code: codes[0], clientId: validateClientId(returnedId || options.expectedClientId) };
}

const CALLBACK_PAGE =
  "<!doctype html><meta charset='utf-8'><title>hollow</title><h1>Return to hollow</h1>" +
  "<p>ChatGPT authorization received. You can close this tab.</p>";

/**
 * Show the authorization URL and wait for the browser to come back to a loopback server. Ctrl+C (or a
 * port that can't be opened, or three minutes without an answer) falls back to pasting the callback URL.
 */
export async function receiveCallback(
  buildUrl: (redirectUri: string) => string,
  state: string,
  options: { port?: number; expectedClientId?: string | null; ask?: ui.Ask } = {},
): Promise<{ code: string; clientId: string; redirectUri: string }> {
  const port = options.port ?? 0;
  let redirectUri = `http://127.0.0.1:${port || 1455}${CALLBACK_PATH}`;
  let result: { code: string; clientId: string } | AuthorizationFailed | null = null;
  let finish: () => void = () => {};
  const done = new Promise<void>((resolve) => (finish = resolve));

  const server = http.createServer((request, response) => {
    const reply = (status: number, body: string) => {
      response.writeHead(status, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      response.end(body);
    };
    if ((request.url ?? "").split("?")[0] !== CALLBACK_PATH) return reply(404, "Not found");
    try {
      result = parseCallback(`${redirectUri.split(CALLBACK_PATH)[0]}${request.url}`, state, {
        redirectUri,
        expectedClientId: options.expectedClientId,
      });
    } catch (error) {
      if (!(error instanceof AuthorizationFailed)) return reply(400, "Invalid OAuth callback");
      result = error;
      reply(400, "ChatGPT authorization failed");
      return finish();
    }
    reply(200, CALLBACK_PAGE);
    finish();
  });
  const listening = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    try {
      server.listen(port, "127.0.0.1", () => resolve(true));
    } catch {
      resolve(false); // a port number the system rejects outright: paste instead
    }
  });
  if (listening) {
    const address = server.address();
    if (address && typeof address === "object") redirectUri = `http://127.0.0.1:${address.port}${CALLBACK_PATH}`;
  }

  const url = buildUrl(redirectUri);
  ui.eprint(`Open this URL to sign in with ChatGPT:\n${url}`);
  if (listening) {
    ui.eprint("Press Ctrl+C to paste the callback URL manually.");
    ui.browser.open(url);
    const onSigint = () => finish();
    const timer = setTimeout(finish, CALLBACK_WAIT_MS);
    process.on("SIGINT", onSigint);
    try {
      await done;
    } finally {
      clearTimeout(timer);
      process.off("SIGINT", onSigint);
      server.closeAllConnections();
      server.close();
    }
  } else {
    ui.browser.open(url);
  }

  const received = result as { code: string; clientId: string } | AuthorizationFailed | null;
  if (received instanceof AuthorizationFailed) throw received;
  if (received) return { ...received, redirectUri };

  let pasted: string;
  try {
    pasted = (await (options.ask ?? ui.askOnce)("Paste the full callback URL: ")).trim();
  } catch (error) {
    if (error instanceof ui.EndOfInput) throw new Error("No OAuth callback URL was provided.");
    throw error;
  }
  return { ...parseCallback(pasted, state, { redirectUri, expectedClientId: options.expectedClientId }), redirectUri };
}

export function jwtClaims(jwt: unknown): Doc {
  const parts = typeof jwt === "string" ? jwt.split(".") : [];
  if (parts.length !== 3) return {};
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return isRecord(claims) ? claims : {};
  } catch {
    return {};
  }
}

export function verifyIdTokenClaims(
  idToken: string,
  options: { clientId: string; nonce?: string | null },
): Record<string, string> {
  const claims = jwtClaims(idToken);
  const aud = claims.aud;
  const audMatches = aud === options.clientId || (Array.isArray(aud) && aud.includes(options.clientId));
  const azpOk = claims.azp === undefined || claims.azp === null || claims.azp === options.clientId;
  const sub = claims.sub;
  if (
    claims.iss !== ISSUER ||
    !audMatches ||
    !azpOk ||
    typeof sub !== "string" ||
    !sub ||
    (options.nonce != null && claims.nonce !== options.nonce)
  ) {
    throw new Error("ChatGPT returned an invalid id_token. Run --login again.");
  }
  const identity: Record<string, string> = { subject: sub };
  if (str(claims.email)) identity.email = claims.email as string;
  if (str(claims.name)) identity.name = claims.name as string;
  return identity;
}

/** Seconds since the epoch from a number, a numeric string, or an ISO date (UTC if it has no zone). */
export function expiryTimestamp(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const number = Number(value);
  if (Number.isFinite(number)) return number;
  const zoned = /([zZ]|[+-]\d\d:?\d\d)$/.test(value) || !value.includes("T") ? value : value + "Z";
  const millis = Date.parse(zoned);
  return Number.isNaN(millis) ? null : millis / 1000;
}

export async function tokenRequest(grantType: string, fields: Record<string, string>): Promise<Doc> {
  const body = new URLSearchParams({ grant_type: grantType, resource: RESOURCE, ...fields });
  const response = await fetch(endpoints.token, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body,
    signal: AbortSignal.timeout(45_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`OAuth ${grantType} failed (HTTP ${response.status}): ${text}`);
  let tokens: unknown;
  try {
    tokens = JSON.parse(text);
  } catch {
    tokens = null;
  }
  if (!isRecord(tokens) || !str(tokens.access_token)) throw new Error("OAuth token response is missing an access token.");
  return tokens;
}

export function updatedTokens(reply: Doc, previous: Doc = {}): Doc {
  const tokens: Doc = {};
  for (const field of TOKEN_FIELDS) tokens[field] = reply[field] || previous[field] || null;
  const expiresIn = expiryTimestamp(reply.expires_in);
  let expiry = expiryTimestamp(reply.expires_at);
  if (expiresIn !== null) expiry = Date.now() / 1000 + expiresIn;
  else if (expiry === null) expiry = expiryTimestamp(jwtClaims(tokens.access_token).exp);
  tokens.expires_at = expiry;
  return tokens;
}

export function hasDirectUsageScope(scope: unknown): boolean {
  return typeof scope === "string" && scope.split(/\s+/).includes(DIRECT_USAGE_SCOPE);
}

export class Credentials {
  path: string;
  document: Doc;

  constructor(file: string, document: Doc) {
    this.path = file;
    this.document = document;
  }

  get clientId(): string | null {
    return str(this.document.client_id);
  }

  get accessToken(): string {
    return String(this.document.access_token ?? "");
  }

  expired(): boolean {
    let expiry = expiryTimestamp(this.document.expires_at);
    if (expiry === null) expiry = expiryTimestamp(jwtClaims(this.document.access_token).exp);
    return !this.document.access_token || (expiry !== null && expiry <= Date.now() / 1000 + 30);
  }

  /** Refresh the access token if it expired (or the server rejected rejectedToken). */
  async refresh(rejectedToken: string | null = null): Promise<void> {
    if (rejectedToken === null && !this.expired()) return;
    await withFileLock(this.path, async () => {
      let current: Doc;
      try {
        current = readJson(this.path);
      } catch (error) {
        if (isNotFound(error)) throw new Error("OAuth credentials were removed. Run --login to sign in.");
        throw error;
      }
      if (this.document.subject && current.subject && this.document.subject !== current.subject) {
        throw new Error("OAuth credentials changed. Restart hollow to use the current account.");
      }
      this.document = current;
      if (!this.expired() && this.document.access_token !== rejectedToken) return; // another process refreshed
      const refreshToken = str(this.document.refresh_token);
      const clientId = this.clientId;
      if (!refreshToken || !clientId) throw new Error("OAuth credentials need renewal. Run --login to sign in.");
      const reply = await tokenRequest("refresh_token", { client_id: clientId, refresh_token: refreshToken });
      const tokens = updatedTokens(reply, this.document);
      if (tokens.scope && !hasDirectUsageScope(tokens.scope)) {
        throw new Error(
          "ChatGPT plan usage permission was removed. Re-enable it in ChatGPT Settings or run --login.",
        );
      }
      const updated: Doc = { ...this.document, ...tokens, updated_at: utcNow() };
      const idToken = str(reply.id_token);
      if (idToken) {
        const identity = verifyIdTokenClaims(idToken, { clientId });
        if (this.document.subject && identity.subject !== this.document.subject) {
          throw new Error("Refreshed ChatGPT identity did not match the signed-in account.");
        }
        Object.assign(updated, identity);
      }
      writeJson(this.path, updated);
      this.document = updated;
    });
  }
}

export function loadCredentials(home?: string): Credentials | null {
  const file = authPath(home);
  let document: Doc;
  try {
    document = readJson(file);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  return document.access_token || document.refresh_token ? new Credentials(file, document) : null;
}

export interface LoginOptions {
  home?: string;
  clientId?: string | null;
  appName?: string;
  port?: number;
  ask?: ui.Ask;
}

export async function login(options: LoginOptions = {}): Promise<string> {
  const file = authPath(options.home);
  let existing: Doc = {};
  try {
    existing = readJson(file);
  } catch {
    existing = {};
  }
  const hostId =
    typeof existing.host_id === "string" && existing.host_id.startsWith("urn:uuid:")
      ? existing.host_id
      : `urn:uuid:${crypto.randomUUID()}`;
  const savedId = str(existing.client_id);
  const savedClientId =
    options.clientId || (savedId && CLIENT_ID_RE.test(savedId) && savedId !== DYNAMIC_CLIENT_ID ? savedId : null);
  const loginHint = str(existing.email);

  const verifier = token(48);
  const state = token(32);
  const nonce = token(32);

  const { code, clientId: issuedClientId, redirectUri } = await receiveCallback(
    (uri) =>
      authorizationUrl(verifier, state, nonce, {
        redirectUri: uri, clientId: savedClientId, appName: options.appName ?? APP_NAME, loginHint,
      }),
    state,
    { port: options.port ?? 0, expectedClientId: savedClientId, ask: options.ask },
  );

  // Persist the dynamic client registration before exchanging the one-time code.
  await withFileLock(file, () => {
    writeJson(file, { ...existing, client_id: issuedClientId, host_id: hostId, updated_at: utcNow() });
  });

  const reply = await tokenRequest("authorization_code", {
    client_id: issuedClientId,
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  });
  const tokens = updatedTokens(reply);
  if (!hasDirectUsageScope(tokens.scope)) {
    throw new Error(
      `ChatGPT did not grant '${DIRECT_USAGE_SCOPE}'. ` +
        "Approve ChatGPT plan usage on the consent screen and try --login again.",
    );
  }
  const idToken = str(reply.id_token);
  const identity = idToken ? verifyIdTokenClaims(idToken, { clientId: issuedClientId, nonce }) : {};

  await withFileLock(file, () => {
    writeJson(file, {
      ...existing, ...tokens, ...identity, client_id: issuedClientId, host_id: hostId, updated_at: utcNow(),
    });
  });
  return file;
}

export async function logout(options: { home?: string } = {}): Promise<boolean> {
  const file = authPath(options.home);
  return withFileLock(file, async () => {
    let document: Doc;
    try {
      document = readJson(file);
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
    const refreshToken = str(document.refresh_token);
    const clientId = str(document.client_id);
    if (refreshToken && clientId) {
      try {
        await fetch(endpoints.revoke, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token", client_id: clientId }),
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        // revoking is best effort: the local credentials go either way
      }
    }
    fs.rmSync(file, { force: true });
    return true;
  });
}

export interface CatalogModel {
  slug: string;
  display_name?: string;
  visibility?: string;
  supported_reasoning_levels?: unknown[];
  [key: string]: unknown;
}

export async function fetchModelCatalog(credentials: Credentials): Promise<CatalogModel[]> {
  await credentials.refresh();
  let body: Doc = {};
  for (let attempt = 0; attempt < 2; attempt++) {
    const access = credentials.accessToken;
    const response = await fetch(endpoints.models, {
      headers: { Authorization: `Bearer ${access}`, Accept: "application/json" },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (response.ok) {
      const parsed: unknown = JSON.parse(text);
      body = isRecord(parsed) ? parsed : {};
      break;
    }
    if (attempt === 0 && response.status === 401 && credentials.document.refresh_token) {
      await credentials.refresh(access);
      continue;
    }
    throw new Error(`OpenAI Models HTTP ${response.status}: ${text}`);
  }
  if (Array.isArray(body.models)) {
    return body.models.filter((item): item is CatalogModel => isRecord(item) && typeof item.slug === "string");
  }
  if (Array.isArray(body.data)) {
    return body.data
      .filter((item): item is Doc => isRecord(item) && typeof item.id === "string")
      .map((item) => ({ slug: item.id as string, display_name: item.id as string, visibility: "list" }));
  }
  return [];
}

export async function listModels(credentials: Credentials): Promise<[string, string][]> {
  return (await fetchModelCatalog(credentials))
    .filter((item) => item.visibility === "list")
    .map((item) => [item.slug, item.display_name || item.slug]);
}

export async function supportedEfforts(credentials: Credentials, modelSlug: string): Promise<string[] | null> {
  for (const item of await fetchModelCatalog(credentials)) {
    if (item.slug !== modelSlug) continue;
    const levels = (item.supported_reasoning_levels ?? [])
      .filter((entry): entry is Doc => isRecord(entry) && typeof entry.effort === "string")
      .map((entry) => entry.effort as string);
    return levels.length ? levels : null;
  }
  return null;
}

export function responsesPayload(
  messages: Message[],
  model: string,
  tools: ToolSpec[],
  effort: string | null = null,
  promptCacheKey?: string | null,
): Doc {
  const instructions: string[] = [];
  const items: unknown[] = [];
  for (const message of messages) {
    const { role } = message;
    const content = message.content ?? null;
    if (role === "system") {
      if (content) instructions.push(content);
    } else if (role === "tool") {
      items.push({ type: "function_call_output", call_id: message.tool_call_id, output: content });
    } else {
      items.push(...(message.reasoning_items ?? []));
      if (content !== null && (role !== "assistant" || content)) {
        const part =
          role === "assistant"
            ? { type: "output_text", text: content, annotations: [] }
            : { type: "input_text", text: content };
        items.push({ type: "message", role, content: [part] });
      }
      for (const call of message.tool_calls ?? []) {
        items.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments });
      }
    }
  }
  const payload: Doc = {
    model,
    store: false,
    stream: true,
    input: items,
    tools: tools.map((tool) => ({ type: "function", strict: false, ...tool.function })),
  };
  if (instructions.length) payload.instructions = instructions.join("\n\n");
  if (effort) payload.reasoning = { effort };
  if (promptCacheKey) payload.prompt_cache_key = promptCacheKey;
  return payload;
}

export async function parseResponsesStream(lines: AsyncIterable<string>, onText?: TextCallback): Promise<Message> {
  const items = new Map<number, Doc>();
  let usage: Doc = {};
  const textDeltas = new Map<string, string[]>();
  let completed = false;
  for await (const data of sseData(lines)) {
    if (data === "[DONE]") {
      completed = true;
      break;
    }
    const event = JSON.parse(data);
    const kind = event.type;
    if (kind === "response.output_text.delta") {
      const part = `${event.output_index ?? 0}:${event.content_index ?? 0}`;
      if (!textDeltas.has(part)) textDeltas.set(part, []);
      textDeltas.get(part)!.push(event.delta);
      onText?.(event.delta);
    } else if (kind === "response.output_item.done") {
      items.set(typeof event.output_index === "number" ? event.output_index : items.size, event.item);
    } else if (kind === "response.completed") {
      const response = event.response ?? {};
      (response.output ?? []).forEach((item: Doc, index: number) => items.set(index, item));
      usage = response.usage ?? {};
      completed = true;
      break;
    } else if (["error", "response.failed", "response.incomplete", "response.cancelled"].includes(kind)) {
      const detail = event.error ?? event.response?.error ?? event.response?.incomplete_details;
      throw new Error(`OpenAI Responses stream ended with ${kind}${detail ? `: ${JSON.stringify(detail)}` : ""}.`);
    }
  }
  if (!completed) throw new Error("OpenAI Responses stream ended before completion.");

  const text = new Map<string, string>();
  for (const [part, deltas] of textDeltas) text.set(part, deltas.join(""));
  const toolCalls: ToolCall[] = [];
  const reasoningItems: Doc[] = [];
  for (const index of [...items.keys()].sort((a, b) => a - b)) {
    const item = items.get(index)!;
    if (item.type === "message") {
      ((item.content as Doc[] | undefined) ?? []).forEach((part, partIndex) => {
        const finalText = part.text || part.refusal;
        if (finalText) text.set(`${index}:${partIndex}`, String(finalText));
      });
    } else if (item.type === "function_call") {
      toolCalls.push({
        id: String(item.call_id),
        type: "function",
        function: { name: String(item.name), arguments: String(item.arguments) },
      });
    } else if (item.type === "reasoning" && item.encrypted_content) {
      reasoningItems.push(item);
    }
  }
  const order = (key: string) => key.split(":").map(Number);
  const keys = [...text.keys()].sort((a, b) => {
    const [a1, a2] = order(a);
    const [b1, b2] = order(b);
    return a1 - b1 || a2 - b2;
  });
  const message: Message = { role: "assistant", content: keys.map((key) => text.get(key)).join("") || null };
  if (toolCalls.length) message.tool_calls = toolCalls;
  if (reasoningItems.length) message.reasoning_items = reasoningItems;
  const tokenUsage: TokenUsage = {};
  if (typeof usage.input_tokens === "number") tokenUsage.input_tokens = usage.input_tokens;
  const inputDetails = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : null;
  if (inputDetails && typeof inputDetails.cached_tokens === "number") tokenUsage.cached_tokens = inputDetails.cached_tokens;
  if (typeof usage.output_tokens === "number") tokenUsage.output_tokens = usage.output_tokens;
  const outputDetails = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : null;
  if (outputDetails && typeof outputDetails.reasoning_tokens === "number") tokenUsage.reasoning_tokens = outputDetails.reasoning_tokens;
  if (Object.keys(tokenUsage).length) message.usage = tokenUsage;
  return message;
}

export interface ResponsesOptions {
  credentials: Credentials;
  model: string;
  tools: ToolSpec[];
  effort?: string | null;
  promptCacheKey?: string | null;
  onText?: TextCallback;
  signal?: AbortSignal;
}

export async function callResponses(messages: Message[], options: ResponsesOptions): Promise<Message> {
  const { credentials, model, tools, effort = null, promptCacheKey = null, onText, signal } = options;
  const body = JSON.stringify(responsesPayload(messages, model, tools, effort, promptCacheKey));
  await credentials.refresh();
  let refreshed = false;

  const send = async (): Promise<Message> => {
    let shown = false;
    const show = (text: string) => {
      shown = true;
      onText!(text);
    };
    for (;;) {
      const access = credentials.accessToken;
      const headers = {
        Authorization: `Bearer ${access}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      };
      let connection;
      try {
        connection = await connect(endpoints.responses, { method: "POST", headers, body }, signal);
      } catch (error) {
        if (error instanceof HttpError && error.status === 401 && !refreshed && credentials.document.refresh_token) {
          refreshed = true;
          await credentials.refresh(access);
          continue;
        }
        throw error;
      }
      try {
        return await parseResponsesStream(connection.lines(), onText ? show : undefined);
      } catch (error) {
        if (shown && !(error instanceof Interrupted)) throw new Streamed(error);
        throw error;
      } finally {
        connection.close();
      }
    }
  };

  try {
    return await withRetries(send, signal);
  } catch (error) {
    if (error instanceof HttpError) {
      throw new Error(`OpenAI Responses HTTP ${error.status}: ${error.body}`, { cause: error });
    }
    throw error;
  }
}
