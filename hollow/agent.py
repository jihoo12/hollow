"""The agent loop: call the model, run requested tools, repeat."""

from __future__ import annotations

from functools import partial
from typing import Any, Callable

from . import context, llm, oauth, tools, ui

Refresh = Callable[[], tuple[str, list[dict[str, Any]], dict[str, tools.Handler]]]
DEFAULT_CONTEXT_WARN = 100_000
INTERRUPTED_OUTPUT = "[not run: the turn was interrupted]"


def build_initial_messages(system_prompt: str) -> list[dict[str, Any]]:
    return [{"role": "system", "content": system_prompt}] if system_prompt.strip() else []


def close_interrupted_turn(messages: list[dict[str, Any]], error: BaseException) -> None:
    """Keep the work done so far, answering any tool calls that never ran so the history stays valid."""
    last = context.frozen_from(messages)
    if last < len(messages):
        answered = {message.get("tool_call_id") for message in messages[last + 1 :]}
        for call in messages[last].get("tool_calls") or []:
            if call["id"] not in answered:
                messages.append({"role": "tool", "tool_call_id": call["id"], "content": INTERRUPTED_OUTPUT})
    reason = "interrupted by the user" if isinstance(error, KeyboardInterrupt) else str(error) or type(error).__name__
    messages.append({"role": "assistant", "content": f"[hollow: turn stopped early: {reason}]"})


def context_footer(messages: list[dict[str, Any]], input_tokens: int | None, warn: int) -> str:
    tokens = max(input_tokens or 0, context.estimate_tokens(messages))
    if warn <= 0 or tokens < warn:
        return ""
    return (
        f"\n[hollow: context is ~{tokens:,} tokens. Prune what you no longer need with the context tool "
        "(list, then set/replace).]"
    )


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
    context_warn: int = DEFAULT_CONTEXT_WARN,
) -> None:
    """Run one user turn, mutating messages.

    On failure before the model answered, messages are restored. After that, the work done so far is kept
    (with the turn marked as stopped) and the error is re-raised, so callers may still save it.
    """
    if credentials is None:
        request = partial(llm.call_llm, base_url=base_url, api_key=api_key, model=model, effort=effort)
    else:
        request = partial(oauth.call_responses, credentials=credentials, model=model, effort=effort)
    start_len = len(messages)
    step_tools, handlers = tools.TOOLS, {}
    progressed = False
    out = ui.current()

    def show(text: str) -> None:
        nonlocal streamed
        streamed = True
        out.text(text)

    try:
        messages.append({"role": "user", "content": user_input})
        for _ in range(max_steps):
            if refresh is not None:
                system, step_tools, handlers = refresh()
                if system and messages and messages[0]["role"] == "system":
                    messages[0] = {"role": "system", "content": system}
            step_handlers = {**handlers, "context": context.make_handler(messages)}
            streamed = False
            try:
                msg = request(messages, tools=[*step_tools, context.SPEC], on_text=show)
            finally:
                if streamed:
                    out.text_end()
            assistant_msg: dict[str, Any] = {"role": "assistant", "content": msg.get("content")}
            tool_calls = msg.get("tool_calls") or []
            if tool_calls:
                assistant_msg["tool_calls"] = tool_calls
            if credentials is not None and msg.get("reasoning_items"):
                assistant_msg["reasoning_items"] = msg["reasoning_items"]
            messages.append(assistant_msg)
            progressed = True

            if msg.get("content") and not streamed:
                out.message(msg["content"])

            if not tool_calls:
                return

            for tc in tool_calls:
                fn = tc.get("function", {})
                output = tools.execute_tool(
                    fn.get("name", ""),
                    fn.get("arguments", ""),
                    timeout=timeout,
                    confirm=confirm,
                    handlers=step_handlers,
                )
                messages.append({"role": "tool", "tool_call_id": tc["id"], "content": output})
            footer = context_footer(messages, (msg.get("usage") or {}).get("input_tokens"), context_warn)
            if footer:
                messages[-1] = {**messages[-1], "content": messages[-1]["content"] + footer}
        raise RuntimeError(f"stopped after max_steps={max_steps}")
    except BaseException as error:
        if progressed:
            close_interrupted_turn(messages, error)
        else:
            del messages[start_len:]
        raise

