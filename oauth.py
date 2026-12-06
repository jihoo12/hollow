"""OpenAI OAuth login and the Codex Responses backend."""

from __future__ import annotations

import base64
import hashlib
import json
import secrets
import sys
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any, Iterable, Iterator

from storage import file_lock, read_json, utc_now, write_json

AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize"
TOKEN_URL = "https://auth.openai.com/oauth/token"
CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
REDIRECT_URI = "http://localhost:1455/auth/callback"
RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses"
DEFAULT_MODEL = "gpt-5.3-codex"
TOKEN_FIELDS = ("access_token", "refresh_token", "id_token", "account_id", "expires_at")


def default_model(home: Path | None = None) -> str:
    config_path = (Path.home() if home is None else home) / ".codex" / "config.toml"
    try:
        config = tomllib.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError):
        return DEFAULT_MODEL
    model = config.get("model")
    return model if isinstance(model, str) and model.strip() else DEFAULT_MODEL


def pkce_challenge(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def authorization_url(verifier: str, state: str) -> str:
    query = urllib.parse.urlencode({
        "response_type": "code",
        "client_id": CLIENT_ID,
        "redirect_uri": REDIRECT_URI,
        "scope": "openid profile email offline_access",
        "code_challenge": pkce_challenge(verifier),
        "code_challenge_method": "S256",
        "state": state,
        "id_token_add_organizations": "true",
        "codex_cli_simplified_flow": "true",
        "originator": "hollow",
    })
    return f"{AUTHORIZE_URL}?{query}"


def callback_code(url: str, state: str) -> str:
    parsed = urllib.parse.urlsplit(url)
    redirect = urllib.parse.urlsplit(REDIRECT_URI)
    if (parsed.scheme, parsed.netloc, parsed.path) != (redirect.scheme, redirect.netloc, redirect.path):
        raise ValueError("Invalid OAuth callback URL.")
    query = urllib.parse.parse_qs(parsed.query)
    if query.get("state") != [state]:
        raise ValueError("Invalid OAuth callback state.")
    if "error" in query:
        raise RuntimeError("OpenAI authorization was denied.")
    code = query.get("code", [])
    if len(code) != 1:
        raise ValueError("Missing or invalid OAuth authorization code.")
    return code[0]


def receive_code(url: str, state: str) -> str:
    result = None
    redirect = urllib.parse.urlsplit(REDIRECT_URI)

    class CallbackHandler(BaseHTTPRequestHandler):
        timeout = 5

        def log_message(self, *_):
            pass  # The query string contains the authorization code.

        def do_GET(self):
            nonlocal result
            if self.path.partition("?")[0] != redirect.path:
                self.send_error(404)
                return
            try:
                result = callback_code(f"{redirect.scheme}://{redirect.netloc}{self.path}", state)
            except ValueError:
                self.send_error(400, "Invalid OAuth callback")
                return
            except RuntimeError as error:
                result = error
                self.send_error(400, "OpenAI authorization was denied")
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.end_headers()
            self.wfile.write(b"Authorization received. Return to hollow to finish signing in.")

    try:
        server = HTTPServer(("127.0.0.1", redirect.port), CallbackHandler)
    except OSError:
        server = None

    try:
        print(f"Open this URL to sign in:\n{url}", file=sys.stderr)
        if server is not None:
            print("Press Ctrl+C to paste the callback URL or code manually.", file=sys.stderr)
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
        return result
    try:
        pasted = input("Paste the callback URL or authorization code: ").strip()
    except EOFError as error:
        raise ValueError("No OAuth authorization code was provided.") from error
    if "://" in pasted:
        return callback_code(pasted, state)
    if not pasted or any(char.isspace() or char in "/?&#" for char in pasted):
        raise ValueError("Missing or invalid OAuth authorization code.")
    return pasted


def jwt_claims(token: str | None) -> dict:
    # Only read metadata from tokens already supplied by the auth service or local store.
    try:
        _, payload, _ = (token or "").split(".")
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    except ValueError:
        return {}
    return claims if isinstance(claims, dict) else {}


def account_id_from_jwt(token: str | None) -> str | None:
    auth = jwt_claims(token).get("https://api.openai.com/auth")
    account_id = auth.get("chatgpt_account_id") if isinstance(auth, dict) else None
    return account_id if isinstance(account_id, str) else None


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


def token_request(grant_type: str, **fields: str) -> dict:
    params = {"grant_type": grant_type, "client_id": CLIENT_ID, **fields}
    if grant_type == "authorization_code":
        data = urllib.parse.urlencode(params).encode("ascii")
        content_type = "application/x-www-form-urlencoded"
    else:
        data = json.dumps(params).encode("utf-8")
        content_type = "application/json"
    request = urllib.request.Request(TOKEN_URL, data=data, headers={"Content-Type": content_type})
    try:
        with urllib.request.urlopen(request, timeout=45) as response:
            tokens = json.load(response)
    except urllib.error.HTTPError as error:
        error.close()
        raise RuntimeError(f"OAuth {grant_type} failed (HTTP {error.code}). Run --login to sign in.") from error
    if not isinstance(tokens, dict) or not isinstance(tokens.get("access_token"), str) or not tokens["access_token"]:
        raise RuntimeError("OAuth token response is missing an access token.")
    return tokens


def updated_tokens(reply: dict, previous: dict | None = None) -> dict:
    previous = previous or {}
    tokens = {field: reply.get(field) or previous.get(field) for field in TOKEN_FIELDS}
    tokens["account_id"] = token_account_id(tokens)
    expires_in = expiry_timestamp(reply.get("expires_in"))
    expiry = expiry_timestamp(reply.get("expires_at"))
    if expires_in is not None:
        expiry = time.time() + expires_in
    elif expiry is None:
        expiry = expiry_timestamp(jwt_claims(tokens["access_token"]).get("exp"))
    tokens["expires_at"] = expiry
    return tokens


def token_account_id(tokens: dict) -> str | None:
    return (
        tokens.get("account_id")
        or account_id_from_jwt(tokens.get("id_token"))
        or account_id_from_jwt(tokens.get("access_token"))
    )


class Credentials:
    def __init__(self, path: Path, document: dict, *, nested: bool, hollow_path: Path):
        self.path = path
        self.document = document
        self.nested = nested
        self.hollow_path = hollow_path

    @property
    def tokens(self) -> dict:
        return self.document["tokens"] if self.nested else self.document

    @property
    def account_id(self) -> str | None:
        return token_account_id(self.tokens)

    def expired(self) -> bool:
        expiry = expiry_timestamp(self.tokens.get("expires_at"))
        if expiry is None:
            expiry = expiry_timestamp(jwt_claims(self.tokens.get("access_token")).get("exp"))
        return not self.tokens.get("access_token") or (expiry is not None and expiry <= time.time())

    def refresh(self, *, rejected_token: str | None = None) -> None:
        if rejected_token is None and not self.expired():
            return
        with file_lock(self.hollow_path):
            current = load_credentials(self.hollow_path.parent.parent)
            if current is None or (self.account_id and current.account_id and self.account_id != current.account_id):
                raise RuntimeError("OAuth credentials changed. Restart hollow to use the current credentials.")
            self.path, self.document, self.nested = current.path, current.document, current.nested
            if not self.expired() and self.tokens.get("access_token") != rejected_token:
                return
            refresh_token = self.tokens.get("refresh_token")
            if not refresh_token:
                raise RuntimeError("OAuth credentials need renewal. Run --login to sign in.")
            reply = token_request("refresh_token", refresh_token=refresh_token)
            tokens = updated_tokens(reply, self.tokens)
            if self.nested:
                document = {**self.document, "tokens": {**self.tokens, **tokens}, "last_refresh": utc_now()}
            else:
                document = {**self.document, **tokens}
            try:
                write_json(self.path, document)
            except PermissionError:
                if not self.nested:
                    raise
                write_json(self.hollow_path, tokens)
                self.path, self.nested, document = self.hollow_path, False, tokens
            self.document = document


def load_credentials(home: Path | None = None) -> Credentials | None:
    home = Path.home() if home is None else home
    hollow_path = home / ".hollow" / "auth.json"
    for path, nested in ((hollow_path, False), (home / ".codex" / "auth.json", True)):
        try:
            document = read_json(path)
        except FileNotFoundError:
            continue
        tokens = document.get("tokens") if nested else document
        if isinstance(tokens, dict) and (tokens.get("access_token") or tokens.get("refresh_token")):
            return Credentials(path, document, nested=nested, hollow_path=hollow_path)
        return None
    return None


def login() -> Path:
    verifier = secrets.token_urlsafe(48)
    state = secrets.token_urlsafe(32)
    code = receive_code(authorization_url(verifier, state), state)
    reply = token_request("authorization_code", code=code, code_verifier=verifier, redirect_uri=REDIRECT_URI)
    path = Path.home() / ".hollow" / "auth.json"
    with file_lock(path):
        write_json(path, updated_tokens(reply))
    return path


def responses_payload(messages: list[dict], model: str, tools: list[dict]) -> dict:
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
                    "type": "function_call", "call_id": call["id"],
                    "name": function["name"], "arguments": function["arguments"],
                })
    return {
        "model": model,
        "instructions": "\n\n".join(instructions) or "You are a helpful assistant.",
        "store": False,
        "stream": True,
        "include": ["reasoning.encrypted_content"],
        "input": items,
        "tools": [{"type": "function", "strict": False, **tool["function"]} for tool in tools],
    }


def sse_data(lines: Iterable[bytes]) -> Iterator[str]:
    data = []
    for line in lines:
        line = line.decode("utf-8").rstrip("\r\n")
        if line.startswith("data:"):
            data.append(line[5:].lstrip(" "))
        elif not line and data:
            yield "\n".join(data)
            data.clear()
    if data:
        yield "\n".join(data)


def parse_responses_stream(lines: Iterable[bytes]) -> dict:
    items = {}
    text_deltas: dict[tuple[int, int], list[str]] = {}
    for data in sse_data(lines):
        if data == "[DONE]":
            break
        event = json.loads(data)
        kind = event.get("type")
        if kind == "response.output_text.delta":
            part = (event.get("output_index", 0), event.get("content_index", 0))
            text_deltas.setdefault(part, []).append(event["delta"])
        elif kind == "response.output_item.done":
            items[event.get("output_index", len(items))] = event["item"]
        elif kind == "response.completed":
            items.update(enumerate(event.get("response", {}).get("output") or []))
            break
        elif kind in ("error", "response.failed", "response.incomplete", "response.cancelled"):
            raise RuntimeError(f"Codex Responses stream ended with {kind}.")
    else:
        raise RuntimeError("Codex Responses stream ended before completion.")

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
                "id": item["call_id"], "type": "function",
                "function": {"name": item["name"], "arguments": item["arguments"]},
            })
        elif item["type"] == "reasoning" and item.get("encrypted_content"):
            reasoning_items.append(item)
    message = {"role": "assistant", "content": "".join(text[part] for part in sorted(text)) or None}
    if tool_calls:
        message["tool_calls"] = tool_calls
    if reasoning_items:
        message["reasoning_items"] = reasoning_items
    return message


def call_responses(messages: list[dict], *, credentials: Credentials, model: str, tools: list[dict]) -> dict:
    data = json.dumps(responses_payload(messages, model, tools)).encode("utf-8")
    credentials.refresh()
    for attempt in range(2):
        token = credentials.tokens["access_token"]
        headers = {
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
            "originator": "hollow",
        }
        account_id = credentials.account_id
        if account_id:
            headers["ChatGPT-Account-ID"] = account_id
        request = urllib.request.Request(RESPONSES_URL, data=data, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                return parse_responses_stream(response)
        except urllib.error.HTTPError as error:
            if attempt == 0 and error.code == 401 and credentials.tokens.get("refresh_token"):
                error.close()
                credentials.refresh(rejected_token=token)
                continue
            with error:
                body = error.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"Codex Responses HTTP {error.code}: {body}") from error
