"""OpenAI-compatible Chat Completions client, plus retry helpers shared with oauth."""

from __future__ import annotations

import json
import socket
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Iterable, Iterator, TypeVar

from . import ui

DEFAULT_BASE_URL = "https://api.openai.com/v1"
DEFAULT_MODEL = "gpt-4o-mini"
RETRY_STATUS = {408, 409, 429, 500, 502, 503, 504}
MAX_ATTEMPTS = 4
MAX_RETRY_DELAY = 30.0

TextCallback = Callable[[str], None]
T = TypeVar("T")


class Streamed(Exception):
    """Wraps an error raised after output was already shown: retrying would repeat it."""


def retry_delay(error: BaseException, attempt: int) -> float | None:
    """Seconds to wait before retrying, or None if the error is not transient."""
    if isinstance(error, urllib.error.HTTPError):
        if error.code not in RETRY_STATUS:
            return None
        after = error.headers.get("Retry-After") if error.headers else None
        try:
            return min(float(after), MAX_RETRY_DELAY) if after else min(2.0 ** attempt, MAX_RETRY_DELAY)
        except ValueError:
            return min(2.0 ** attempt, MAX_RETRY_DELAY)
    if isinstance(error, (urllib.error.URLError, ConnectionError, socket.timeout, TimeoutError)):
        return min(2.0 ** attempt, MAX_RETRY_DELAY)
    return None


def with_retries(send: Callable[[], T]) -> T:
    """Call send(), retrying transient HTTP and network failures with backoff."""
    for attempt in range(MAX_ATTEMPTS):
        try:
            return send()
        except Streamed as wrapped:
            raise wrapped.__cause__ from None
        except Exception as error:
            delay = retry_delay(error, attempt) if attempt + 1 < MAX_ATTEMPTS else None
            if delay is None:
                raise
            if isinstance(error, urllib.error.HTTPError):
                error.close()
            ui.current().notice(f"retrying in {delay:.0f}s: {error}")
            time.sleep(delay)
    raise AssertionError("unreachable")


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


def parse_chat_stream(lines: Iterable[bytes], on_text: TextCallback | None = None) -> dict[str, Any]:
    content: list[str] = []
    calls: dict[int, dict[str, Any]] = {}
    for data in sse_data(lines):
        if data == "[DONE]":
            break
        chunk = json.loads(data)
        if chunk.get("error"):
            raise RuntimeError(f"Chat stream error: {chunk['error']}")
        for choice in chunk.get("choices") or []:
            delta = choice.get("delta") or {}
            if delta.get("content"):
                content.append(delta["content"])
                if on_text:
                    on_text(delta["content"])
            for part in delta.get("tool_calls") or []:
                call = calls.setdefault(part.get("index", len(calls)), {
                    "id": "", "type": "function", "function": {"name": "", "arguments": ""},
                })
                call["id"] = part.get("id") or call["id"]
                function = part.get("function") or {}
                call["function"]["name"] += function.get("name") or ""
                call["function"]["arguments"] += function.get("arguments") or ""
    message: dict[str, Any] = {"role": "assistant", "content": "".join(content) or None}
    if calls:
        message["tool_calls"] = [calls[index] for index in sorted(calls)]
    return message


def read_chat_response(response, on_text: TextCallback | None = None) -> dict[str, Any]:
    """Parse an SSE stream, or a plain JSON body from servers that ignore "stream"."""
    first = b""
    for first in response:
        if first.strip():
            break
    if first.lstrip().startswith((b"data:", b":", b"event:")):
        def lines():
            yield first
            yield from response
        return parse_chat_stream(lines(), on_text)
    data = json.loads((first + response.read()).decode("utf-8"))
    return data["choices"][0]["message"]


def call_llm(
    messages: list[dict[str, Any]],
    *,
    base_url: str,
    api_key: str,
    model: str,
    tools: list[dict[str, Any]] | None = None,
    effort: str | None = None,
    on_text: TextCallback | None = None,
) -> dict[str, Any]:
    url = base_url.rstrip("/") + "/chat/completions"
    chat_messages = [
        {key: value for key, value in message.items() if key != "reasoning_items"}
        for message in messages
    ]
    payload: dict[str, Any] = {"model": model, "messages": chat_messages}
    if tools:
        payload["tools"] = tools
    if effort:
        payload["reasoning_effort"] = effort
    if on_text:
        payload["stream"] = True

    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    data = json.dumps(payload).encode("utf-8")

    def send() -> dict[str, Any]:
        shown = False

        def show(text: str) -> None:
            nonlocal shown
            shown = True
            on_text(text)

        request = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=120) as resp:
                return read_chat_response(resp, show if on_text else None)
        except (OSError, ValueError) as error:
            if shown:
                raise Streamed() from error
            raise

    try:
        return with_retries(send)
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {e.code}: {body}") from e
