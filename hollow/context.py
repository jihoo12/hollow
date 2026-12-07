"""The context tool: the agent inspects, prunes and compresses its own conversation.

The harness never trims the conversation by itself. The model decides what to keep.
"""

from __future__ import annotations

import json
from typing import Any, Callable

from .tools import truncate

NOTE_PREFIX = "[context note written by the assistant, not the user]\n"
SPEC = {
    "type": "function",
    "function": {
        "name": "context",
        "description": (
            "Manage your own conversation context (it is sent with every request and nothing trims it for you). "
            "list: index, role, size and preview of every message. show: one message in full. "
            "set: rewrite one message's text, e.g. cut a large tool output down to what still matters. "
            "replace: swap messages start..end (inclusive) for one note with your summary, or remove them if "
            "content is empty. A tool call and its output must be kept or removed together. "
            "Index 0 (system) and the messages of your current step cannot be changed."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "show", "set", "replace"]},
                "index": {"type": "integer", "description": "show/set: message index."},
                "start": {"type": "integer", "description": "replace: first index."},
                "end": {"type": "integer", "description": "replace: last index (inclusive)."},
                "content": {"type": "string", "description": "set: new text. replace: the summary note."},
            },
            "required": ["action"],
        },
    },
}


def message_chars(message: dict[str, Any]) -> int:
    size = len(message.get("content") or "")
    for call in message.get("tool_calls") or []:
        function = call.get("function") or {}
        size += len(function.get("name") or "") + len(function.get("arguments") or "")
    return size


def estimate_tokens(messages: list[dict[str, Any]]) -> int:
    return sum(message_chars(message) for message in messages) // 4


def preview(message: dict[str, Any], width: int = 70) -> str:
    parts = []
    if message.get("content"):
        parts.append(message["content"])
    for call in message.get("tool_calls") or []:
        function = call.get("function") or {}
        parts.append(f"-> {function.get('name')}({function.get('arguments') or ''})")
    text = " ".join(" ".join(parts).split())
    return text if len(text) <= width else text[: width - 1] + "…"


def describe(messages: list[dict[str, Any]]) -> str:
    lines = [f"{len(messages)} messages, ~{estimate_tokens(messages):,} tokens (chars/4)"]
    for index, message in enumerate(messages):
        lines.append(f"{index:4}  {message['role']:<9} {message_chars(message):>7,}  {preview(message)}")
    return "\n".join(lines)


def frozen_from(messages: list[dict[str, Any]]) -> int:
    """Index of the latest assistant message: it and everything after belong to the current step."""
    for index in range(len(messages) - 1, -1, -1):
        if messages[index]["role"] == "assistant":
            return index
    return len(messages)


def _index(args: dict, key: str) -> int:
    value = args.get(key)
    if not isinstance(value, int) or isinstance(value, bool):
        raise ValueError(f"{key!r} must be an integer")
    return value


def _editable(messages: list[dict[str, Any]], index: int) -> None:
    limit = frozen_from(messages)
    if not 1 <= index < limit:
        raise ValueError(f"index {index} is not editable (editable: 1..{limit - 1})")


def apply(messages: list[dict[str, Any]], args: dict) -> str:
    action = args.get("action")
    if action == "list":
        return describe(messages)
    if action == "show":
        index = _index(args, "index")
        if not 0 <= index < len(messages):
            raise ValueError(f"index {index} out of range 0..{len(messages) - 1}")
        message = messages[index]
        shown = {key: message[key] for key in ("role", "content", "tool_calls", "tool_call_id") if key in message}
        return truncate(json.dumps(shown, ensure_ascii=False, indent=1))
    if action == "set":
        index = _index(args, "index")
        _editable(messages, index)
        content = args.get("content")
        if not isinstance(content, str):
            raise ValueError("'content' must be a string")
        before = message_chars(messages[index])
        if messages[index]["role"] == "assistant":
            content = content or None  # an assistant message with tool calls may have no text
        messages[index] = {**messages[index], "content": content}
        return f"set message {index}: {before:,} -> {message_chars(messages[index]):,} chars"
    if action == "replace":
        start, end = _index(args, "start"), _index(args, "end")
        if start > end:
            raise ValueError("start must be <= end")
        _editable(messages, start)
        _editable(messages, end)
        span = messages[start : end + 1]
        called = {call["id"] for message in span for call in message.get("tool_calls") or []}
        answered = {message.get("tool_call_id") for message in span if message["role"] == "tool"}
        if called != answered:
            raise ValueError(
                "range splits a tool call from its output; widen it to include both "
                f"(unmatched: {', '.join(sorted(str(i) for i in called ^ answered))})"
            )
        before = sum(message_chars(message) for message in span)
        content = args.get("content") or ""
        if not isinstance(content, str):
            raise ValueError("'content' must be a string")
        note = [{"role": "user", "content": NOTE_PREFIX + content}] if content.strip() else []
        messages[start : end + 1] = note
        verb = "replaced" if note else "removed"
        return (
            f"{verb} messages {start}..{end} ({before:,} chars); indexes after {start} shifted. "
            f"Now {len(messages)} messages, ~{estimate_tokens(messages):,} tokens."
        )
    raise ValueError(f"unknown action {action!r}")


def make_handler(messages: list[dict[str, Any]]) -> Callable[[dict], str]:
    def handler(args: dict) -> str:
        try:
            return apply(messages, args)
        except ValueError as error:
            return f"[error] {error}"

    return handler
