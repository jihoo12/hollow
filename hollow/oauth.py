"""Official Sign in with ChatGPT (OAuth 2.0 / OIDC PKCE) and Responses API client."""

from __future__ import annotations

import base64
import hashlib
import json
import re
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any, Iterable

from .llm import Streamed, TextCallback, sse_data, with_retries
from .storage import file_lock, read_json, utc_now, write_json

ISSUER = "https://auth.openai.com"
AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize"
TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token"
REVOKE_URL = "https://auth.openai.com/api/accounts/oauth/revoke"
RESOURCE = "https://api.openai.com/v1"
RESPONSES_URL = "https://api.openai.com/v1/responses"
MODELS_URL = "https://api.openai.com/v1/models"
CALLBACK_PATH = "/auth/callback"
DYNAMIC_CLIENT_ID = "dynamic_agent_client"
APP_NAME = "hollow"
DIRECT_USAGE_SCOPE = "chatgpt.tokens.use.direct"
SCOPES = f"openid profile email offline_access resource.invoke {DIRECT_USAGE_SCOPE}"
DEFAULT_MODEL = "gpt-5.6-sol"
CLIENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,200}$")
TOKEN_FIELDS = ("access_token", "refresh_token", "id_token", "scope", "expires_at")


def auth_path(home: Path | None = None) -> Path:
    return (Path.home() if home is None else home) / ".hollow" / "auth.json"


def pkce_challenge(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def validate_client_id(client_id: str | None) -> str:
    if not client_id or not CLIENT_ID_RE.match(client_id) or client_id == DYNAMIC_CLIENT_ID:
        raise ValueError("Missing or invalid OAuth client_id.")
    return client_id


def authorization_url(
    verifier: str,
    state: str,
    nonce: str,
    *,
    redirect_uri: str,
    client_id: str | None = None,
    app_name: str = APP_NAME,
    login_hint: str | None = None,
    host_id: str | None = None,
) -> str:
    params: dict[str, str] = {
        "client_id": client_id or DYNAMIC_CLIENT_ID,
        "response_type": "code",
        "redirect_uri": redirect_uri,
        "scope": SCOPES,
        "resource": RESOURCE,
        "state": state,
        "nonce": nonce,
        "code_challenge_method": "S256",
        "code_challenge": pkce_challenge(verifier),
    }
    if host_id:
        params["ext_agent_host_id"] = host_id
    if not client_id:
        params["agent_name_hint"] = app_name
    if login_hint:
        params["login_hint"] = login_hint
    return f"{AUTHORIZE_URL}?{urllib.parse.urlencode(params)}"


def parse_callback(
    url: str,
    state: str,
    *,
    redirect_uri: str,
    expected_client_id: str | None = None,
) -> tuple[str, str]:
    parsed = urllib.parse.urlsplit(url)
    expected = urllib.parse.urlsplit(redirect_uri)
    if (parsed.scheme, parsed.netloc, parsed.path) != (expected.scheme, expected.netloc, expected.path):
        raise ValueError("Invalid OAuth callback URL.")
    query = urllib.parse.parse_qs(parsed.query)
    states = query.get("state", [])
    if len(states) != 1 or not secrets.compare_digest(states[0], state):
        raise ValueError("Invalid OAuth callback state.")
    if "error" in query:
        detail = query.get("error_description", query["error"])[0]
        raise RuntimeError(f"ChatGPT authorization failed: {detail}")

    codes = query.get("code", [])
    if len(codes) != 1 or not codes[0]:
        raise ValueError("Missing or invalid OAuth authorization code.")
    returned_ids = query.get("client_id", [])
    if len(returned_ids) > 1:
        raise ValueError("Invalid OAuth callback client_id.")
    returned_id = returned_ids[0] if returned_ids else None
    if expected_client_id and returned_id and returned_id != expected_client_id:
        raise ValueError("Mismatched OAuth callback client_id.")
    issued_client_id = validate_client_id(returned_id or expected_client_id)
    return codes[0], issued_client_id


def receive_callback(
    build_url,
    state: str,
    *,
    port: int = 0,
    expected_client_id: str | None = None,
) -> tuple[str, str, str]:
    result: tuple[str, str] | RuntimeError | None = None
    server: HTTPServer | None = None
    redirect_uri = f"http://127.0.0.1:{port or 1455}{CALLBACK_PATH}"

    class CallbackHandler(BaseHTTPRequestHandler):
        timeout = 10

        def log_message(self, *_):
            pass  # Avoid logging authorization codes in query strings.

        def do_GET(self):
            nonlocal result
            if self.path.partition("?")[0] != CALLBACK_PATH:
                self.send_error(404)
                return
            try:
                result = parse_callback(
                    f"http://127.0.0.1:{server.server_port}{self.path}",
                    state,
                    redirect_uri=redirect_uri,
                    expected_client_id=expected_client_id,
                )
            except ValueError:
                self.send_error(400, "Invalid OAuth callback")
                return
            except RuntimeError as error:
                result = error
                self.send_error(400, "ChatGPT authorization failed")
                return
            body = (
                "<!doctype html><meta charset='utf-8'><title>hollow</title>"
                "<h1>Return to hollow</h1>"
                "<p>ChatGPT authorization received. You can close this tab.</p>"
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.end_headers()
            self.wfile.write(body)

    try:
        server = HTTPServer(("127.0.0.1", port), CallbackHandler)
        redirect_uri = f"http://127.0.0.1:{server.server_port}{CALLBACK_PATH}"
    except OSError:
        server = None

    url = build_url(redirect_uri)
    try:
        print(f"Open this URL to sign in with ChatGPT:\n{url}", file=sys.stderr)
        if server is not None:
            print("Press Ctrl+C to paste the callback URL manually.", file=sys.stderr)
        try:
            webbrowser.open(url)
        except (webbrowser.Error, OSError):
            pass
        if server is not None:
            deadline = time.monotonic() + 180
            while result is None and (remaining := deadline - time.monotonic()) > 0:
                server.timeout = remaining
                server.handle_request()
    except KeyboardInterrupt:
        pass
    finally:
        if server is not None:
            server.server_close()

    if isinstance(result, RuntimeError):
        raise result
    if result is not None:
        code, issued_client_id = result
        return code, issued_client_id, redirect_uri

    try:
        pasted = input("Paste the full callback URL: ").strip()
    except EOFError as error:
        raise ValueError("No OAuth callback URL was provided.") from error
    code, issued_client_id = parse_callback(
        pasted,
        state,
        redirect_uri=redirect_uri,
        expected_client_id=expected_client_id,
    )
    return code, issued_client_id, redirect_uri


def jwt_claims(token: str | None) -> dict[str, Any]:
    try:
        _, payload, _ = (token or "").split(".")
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    except ValueError:
        return {}
    return claims if isinstance(claims, dict) else {}


def verify_id_token_claims(id_token: str, *, client_id: str, nonce: str | None = None) -> dict[str, str]:
    claims = jwt_claims(id_token)
    aud = claims.get("aud")
    aud_matches = aud == client_id or (isinstance(aud, list) and client_id in aud)
    azp = claims.get("azp")
    azp_ok = azp is None or azp == client_id
    sub = claims.get("sub")
    if (
        claims.get("iss") != ISSUER
        or not aud_matches
        or not azp_ok
        or not isinstance(sub, str)
        or not sub
        or (nonce is not None and claims.get("nonce") != nonce)
    ):
        raise RuntimeError("ChatGPT returned an invalid id_token. Run --login again.")
    identity = {"subject": sub}
    if isinstance(claims.get("email"), str) and claims["email"]:
        identity["email"] = claims["email"]
    if isinstance(claims.get("name"), str) and claims["name"]:
        identity["name"] = claims["name"]
    return identity


def expiry_timestamp(value: Any) -> float | None:
    try:
        return float(value)
    except (TypeError, ValueError):
        if isinstance(value, str):
            try:
                date = datetime.fromisoformat(value.replace("Z", "+00:00"))
                return (date if date.tzinfo else date.replace(tzinfo=timezone.utc)).timestamp()
            except ValueError:
                pass
    return None


def token_request(grant_type: str, **fields: str) -> dict[str, Any]:
    params = {"grant_type": grant_type, "resource": RESOURCE, **fields}
    data = urllib.parse.urlencode(params).encode("ascii")
    request = urllib.request.Request(
        TOKEN_URL,
        data=data,
        headers={
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=45) as response:
            tokens = json.load(response)
    except urllib.error.HTTPError as error:
        with error:
            body = error.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"OAuth {grant_type} failed (HTTP {error.code}): {body}") from error
    if not isinstance(tokens, dict) or not isinstance(tokens.get("access_token"), str) or not tokens["access_token"]:
        raise RuntimeError("OAuth token response is missing an access token.")
    return tokens


def updated_tokens(reply: dict[str, Any], previous: dict[str, Any] | None = None) -> dict[str, Any]:
    previous = previous or {}
    tokens: dict[str, Any] = {field: reply.get(field) or previous.get(field) for field in TOKEN_FIELDS}
    expires_in = expiry_timestamp(reply.get("expires_in"))
    expiry = expiry_timestamp(reply.get("expires_at"))
    if expires_in is not None:
        expiry = time.time() + expires_in
    elif expiry is None:
        expiry = expiry_timestamp(jwt_claims(tokens.get("access_token")).get("exp"))
    tokens["expires_at"] = expiry
    return tokens


def has_direct_usage_scope(scope: str | None) -> bool:
    return DIRECT_USAGE_SCOPE in (scope or "").split()


class Credentials:
    def __init__(self, path: Path, document: dict[str, Any]):
        self.path = path
        self.document = document

    @property
    def client_id(self) -> str | None:
        value = self.document.get("client_id")
        return value if isinstance(value, str) and value else None

    def expired(self) -> bool:
        expiry = expiry_timestamp(self.document.get("expires_at"))
        if expiry is None:
            expiry = expiry_timestamp(jwt_claims(self.document.get("access_token")).get("exp"))
        return not self.document.get("access_token") or (expiry is not None and expiry <= time.time() + 30)

    def refresh(self, *, rejected_token: str | None = None) -> None:
        if rejected_token is None and not self.expired():
            return
        with file_lock(self.path):
            try:
                current = read_json(self.path)
            except FileNotFoundError as error:
                raise RuntimeError("OAuth credentials were removed. Run --login to sign in.") from error
            if (
                self.document.get("subject")
                and current.get("subject")
                and self.document["subject"] != current["subject"]
            ):
                raise RuntimeError("OAuth credentials changed. Restart hollow to use the current account.")
            self.document = current
            if not self.expired() and self.document.get("access_token") != rejected_token:
                return
            refresh_token = self.document.get("refresh_token")
            client_id = self.client_id
            if not refresh_token or not client_id:
                raise RuntimeError("OAuth credentials need renewal. Run --login to sign in.")
            reply = token_request("refresh_token", client_id=client_id, refresh_token=refresh_token)
            tokens = updated_tokens(reply, self.document)
            if tokens.get("scope") and not has_direct_usage_scope(tokens.get("scope")):
                raise RuntimeError(
                    "ChatGPT plan usage permission was removed. Re-enable it in ChatGPT Settings or run --login."
                )
            updated = {**self.document, **tokens, "updated_at": utc_now()}
            if isinstance(reply.get("id_token"), str) and reply["id_token"]:
                identity = verify_id_token_claims(reply["id_token"], client_id=client_id)
                if self.document.get("subject") and identity["subject"] != self.document["subject"]:
                    raise RuntimeError("Refreshed ChatGPT identity did not match the signed-in account.")
                updated.update(identity)
            write_json(self.path, updated)
            self.document = updated


def load_credentials(home: Path | None = None) -> Credentials | None:
    path = auth_path(home)
    try:
        document = read_json(path)
    except FileNotFoundError:
        return None
    if document.get("access_token") or document.get("refresh_token"):
        return Credentials(path, document)
    return None


def login(
    *,
    home: Path | None = None,
    client_id: str | None = None,
    app_name: str = APP_NAME,
    port: int = 0,
) -> Path:
    path = auth_path(home)
    existing: dict[str, Any] = {}
    try:
        existing = read_json(path)
    except (FileNotFoundError, ValueError):
        existing = {}

    host_id = (
        existing.get("host_id")
        if isinstance(existing.get("host_id"), str) and existing["host_id"].startswith("urn:uuid:")
        else f"urn:uuid:{uuid.uuid4()}"
    )
    saved_client_id = client_id or (
        existing.get("client_id")
        if isinstance(existing.get("client_id"), str) and CLIENT_ID_RE.match(existing["client_id"]) and existing["client_id"] != DYNAMIC_CLIENT_ID
        else None
    )
    login_hint = existing.get("email") if isinstance(existing.get("email"), str) and existing.get("email") else None

    verifier = secrets.token_urlsafe(48)
    state = secrets.token_urlsafe(32)
    nonce = secrets.token_urlsafe(32)

    code, issued_client_id, redirect_uri = receive_callback(
        lambda uri: authorization_url(
            verifier,
            state,
            nonce,
            redirect_uri=uri,
            client_id=saved_client_id,
            app_name=app_name,
            login_hint=login_hint,
        ),
        state,
        port=port,
        expected_client_id=saved_client_id,
    )

    # Persist dynamic client registration before exchanging the one-time code.
    with file_lock(path):
        registration = {**existing, "client_id": issued_client_id, "host_id": host_id, "updated_at": utc_now()}
        write_json(path, registration)

    reply = token_request(
        "authorization_code",
        client_id=issued_client_id,
        code=code,
        code_verifier=verifier,
        redirect_uri=redirect_uri,
    )
    tokens = updated_tokens(reply)
    if not has_direct_usage_scope(tokens.get("scope")):
        raise RuntimeError(
            f"ChatGPT did not grant '{DIRECT_USAGE_SCOPE}'. "
            "Approve ChatGPT plan usage on the consent screen and try --login again."
        )
    identity: dict[str, str] = {}
    if isinstance(reply.get("id_token"), str) and reply["id_token"]:
        identity = verify_id_token_claims(reply["id_token"], client_id=issued_client_id, nonce=nonce)

    with file_lock(path):
        document = {
            **existing,
            **tokens,
            **identity,
            "client_id": issued_client_id,
            "host_id": host_id,
            "updated_at": utc_now(),
        }
        write_json(path, document)
    return path


def logout(*, home: Path | None = None) -> bool:
    path = auth_path(home)
    with file_lock(path):
        try:
            document = read_json(path)
        except FileNotFoundError:
            return False
        refresh_token = document.get("refresh_token")
        client_id = document.get("client_id")
        if isinstance(refresh_token, str) and refresh_token and isinstance(client_id, str) and client_id:
            data = urllib.parse.urlencode({
                "token": refresh_token,
                "token_type_hint": "refresh_token",
                "client_id": client_id,
            }).encode("ascii")
            request = urllib.request.Request(
                REVOKE_URL,
                data=data,
                headers={"Content-Type": "application/x-www-form-urlencoded"},
                method="POST",
            )
            try:
                with urllib.request.urlopen(request, timeout=15):
                    pass
            except (urllib.error.URLError, OSError):
                pass
        path.unlink(missing_ok=True)
    return True


def fetch_model_catalog(credentials: Credentials) -> list[dict[str, Any]]:
    credentials.refresh()
    for attempt in range(2):
        token = credentials.document["access_token"]
        request = urllib.request.Request(
            MODELS_URL,
            headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
            method="GET",
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                body = json.load(response)
            break
        except urllib.error.HTTPError as error:
            if attempt == 0 and error.code == 401 and credentials.document.get("refresh_token"):
                error.close()
                credentials.refresh(rejected_token=token)
                continue
            with error:
                detail = error.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"OpenAI Models HTTP {error.code}: {detail}") from error
    models = body.get("models")
    if isinstance(models, list):
        return [item for item in models if isinstance(item, dict) and isinstance(item.get("slug"), str)]
    data = body.get("data")
    if isinstance(data, list):
        return [
            {"slug": item["id"], "display_name": item["id"], "visibility": "list"}
            for item in data
            if isinstance(item, dict) and isinstance(item.get("id"), str)
        ]
    return []


def list_models(credentials: Credentials) -> list[tuple[str, str]]:
    return [
        (item["slug"], item.get("display_name") or item["slug"])
        for item in fetch_model_catalog(credentials)
        if item.get("visibility") == "list"
    ]


def supported_efforts(credentials: Credentials, model_slug: str) -> list[str] | None:
    for item in fetch_model_catalog(credentials):
        if item["slug"] == model_slug:
            levels = [
                entry["effort"]
                for entry in (item.get("supported_reasoning_levels") or [])
                if isinstance(entry, dict) and isinstance(entry.get("effort"), str)
            ]
            return levels or None
    return None


def responses_payload(
    messages: list[dict[str, Any]],
    model: str,
    tools: list[dict[str, Any]],
    *,
    effort: str | None = None,
) -> dict[str, Any]:
    instructions = []
    items = []
    for message in messages:
        role, content = message["role"], message.get("content")
        if role == "system":
            if content:
                instructions.append(content)
        elif role == "tool":
            items.append({"type": "function_call_output", "call_id": message["tool_call_id"], "output": content})
        else:
            items.extend(message.get("reasoning_items", []))
            if content is not None and (role != "assistant" or content):
                part = {"type": "input_text", "text": content}
                if role == "assistant":
                    part = {"type": "output_text", "text": content, "annotations": []}
                items.append({"type": "message", "role": role, "content": [part]})
            for call in message.get("tool_calls") or []:
                function = call["function"]
                items.append({
                    "type": "function_call",
                    "call_id": call["id"],
                    "name": function["name"],
                    "arguments": function["arguments"],
                })
    payload: dict[str, Any] = {
        "model": model,
        "store": False,
        "stream": True,
        "input": items,
        "tools": [{"type": "function", "strict": False, **tool["function"]} for tool in tools],
    }
    if instructions:
        payload["instructions"] = "\n\n".join(instructions)
    if effort:
        payload["reasoning"] = {"effort": effort}
    return payload


def parse_responses_stream(lines: Iterable[bytes], on_text: TextCallback | None = None) -> dict[str, Any]:
    items: dict[int, dict[str, Any]] = {}
    usage: dict[str, Any] = {}
    text_deltas: dict[tuple[int, int], list[str]] = {}
    for data in sse_data(lines):
        if data == "[DONE]":
            break
        event = json.loads(data)
        kind = event.get("type")
        if kind == "response.output_text.delta":
            part = (event.get("output_index", 0), event.get("content_index", 0))
            text_deltas.setdefault(part, []).append(event["delta"])
            if on_text:
                on_text(event["delta"])
        elif kind == "response.output_item.done":
            items[event.get("output_index", len(items))] = event["item"]
        elif kind == "response.completed":
            response = event.get("response") or {}
            items.update(enumerate(response.get("output") or []))
            usage = response.get("usage") or {}
            break
        elif kind in ("error", "response.failed", "response.incomplete", "response.cancelled"):
            raise RuntimeError(f"OpenAI Responses stream ended with {kind}.")
    else:
        raise RuntimeError("OpenAI Responses stream ended before completion.")

    text = {part: "".join(deltas) for part, deltas in text_deltas.items()}
    tool_calls = []
    reasoning_items = []
    for index, item in sorted(items.items()):
        if item["type"] == "message":
            for part_index, part in enumerate(item.get("content", [])):
                final_text = part.get("text") or part.get("refusal")
                if final_text:
                    text[index, part_index] = final_text
        elif item["type"] == "function_call":
            tool_calls.append({
                "id": item["call_id"],
                "type": "function",
                "function": {"name": item["name"], "arguments": item["arguments"]},
            })
        elif item["type"] == "reasoning" and item.get("encrypted_content"):
            reasoning_items.append(item)
    message: dict[str, Any] = {"role": "assistant", "content": "".join(text[part] for part in sorted(text)) or None}
    if tool_calls:
        message["tool_calls"] = tool_calls
    if reasoning_items:
        message["reasoning_items"] = reasoning_items
    if isinstance(usage.get("input_tokens"), int):
        message["usage"] = {"input_tokens": usage["input_tokens"]}
    return message


def call_responses(
    messages: list[dict[str, Any]],
    *,
    credentials: Credentials,
    model: str,
    tools: list[dict[str, Any]],
    effort: str | None = None,
    on_text: TextCallback | None = None,
) -> dict[str, Any]:
    data = json.dumps(responses_payload(messages, model, tools, effort=effort)).encode("utf-8")
    credentials.refresh()
    refreshed = False

    def send() -> dict[str, Any]:
        nonlocal refreshed
        shown = False

        def show(text: str) -> None:
            nonlocal shown
            shown = True
            on_text(text)

        while True:
            token = credentials.document["access_token"]
            headers = {
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
            }
            request = urllib.request.Request(RESPONSES_URL, data=data, headers=headers, method="POST")
            try:
                with urllib.request.urlopen(request, timeout=120) as response:
                    return parse_responses_stream(response, show if on_text else None)
            except urllib.error.HTTPError as error:
                if not refreshed and error.code == 401 and credentials.document.get("refresh_token"):
                    error.close()
                    refreshed = True
                    credentials.refresh(rejected_token=token)
                    continue
                raise
            except (OSError, ValueError) as error:
                if shown:
                    raise Streamed() from error
                raise

    try:
        return with_retries(send)
    except urllib.error.HTTPError as error:
        with error:
            body = error.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"OpenAI Responses HTTP {error.code}: {body}") from error
