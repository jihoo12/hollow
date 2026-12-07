"""The agent loop: call the model, run requested tools, repeat."""

from __future__ import annotations

from functools import partial
from typing import Any, Callable

from . import llm, oauth, tools

Refresh = Callable[[], tuple[str, list[dict[str, Any]], dict[str, tools.Handler]]]


def build_initial_messages(system_prompt: str) -> list[dict[str, Any]]:
    return [{"role": "system", "content": system_prompt}] if system_prompt.strip() else []


def run_turn(
    messages: list[dict[str, Any]],
    user_input: str,
    *,
    base_url: str,
    api_key: str,
    model: str,
    max_steps: int = 20,
    timeout: int = 30,
    confirm: bool = False,
    credentials: oauth.Credentials | None = None,
    effort: str | None = None,
    refresh: Refresh | None = None,
) -> None:
    if credentials is None:
        request = partial(llm.call_llm, base_url=base_url, api_key=api_key, model=model, effort=effort)
    else:
        request = partial(oauth.call_responses, credentials=credentials, model=model, effort=effort)
    start_len = len(messages)
    step_tools, handlers = tools.TOOLS, {}

    try:
        messages.append({"role": "user", "content": user_input})
        for _ in range(max_steps):
            if refresh is not None:
                system, step_tools, handlers = refresh()
                if system and messages and messages[0]["role"] == "system":
                    messages[0] = {"role": "system", "content": system}
            msg = request(messages, tools=step_tools)
            assistant_msg: dict[str, Any] = {"role": "assistant", "content": msg.get("content")}
            tool_calls = msg.get("tool_calls") or []
            if tool_calls:
                assistant_msg["tool_calls"] = tool_calls
            if credentials is not None and msg.get("reasoning_items"):
                assistant_msg["reasoning_items"] = msg["reasoning_items"]
            messages.append(assistant_msg)

            if msg.get("content"):
                print(msg["content"])

            if not tool_calls:
                return

            for tc in tool_calls:
                fn = tc.get("function", {})
                output = tools.execute_tool(
                    fn.get("name", ""),
                    fn.get("arguments", ""),
                    timeout=timeout,
                    confirm=confirm,
                    handlers=handlers,
                )
                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": tc["id"],
                        "content": output,
                    }
                )
        raise RuntimeError(f"stopped after max_steps={max_steps}")
    except BaseException:
        del messages[start_len:]
        raise
