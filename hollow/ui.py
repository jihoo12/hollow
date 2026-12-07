"""Where a turn's output goes: the terminal by default, or another front end such as the web UI.

The agent, tools and retry helpers report through ui.current() instead of printing, so a front end
only has to implement these methods and install itself with ui.use().
"""

from __future__ import annotations

import sys
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Iterator, Protocol


class Frontend(Protocol):
    def text(self, chunk: str) -> None: ...  # a piece of streamed model output
    def text_end(self) -> None: ...  # the streamed output is complete
    def message(self, content: str) -> None: ...  # model output that was not streamed
    def tool_call(self, name: str, detail: str) -> None: ...  # detail: the bash command, or the raw arguments
    def confirm(self) -> bool: ...  # may the tool call just shown run?
    def tool_result(self, name: str, result: str) -> None: ...
    def notice(self, text: str) -> None: ...  # a status line from the harness


class Console:
    """The terminal: model text on stdout, tool calls and harness notices on stderr."""

    def text(self, chunk: str) -> None:
        print(chunk, end="", flush=True)

    def text_end(self) -> None:
        print(flush=True)

    def message(self, content: str) -> None:
        print(content)

    def tool_call(self, name: str, detail: str) -> None:
        print(f"\n$ {detail}" if name == "bash" else f"\n[{name}] {detail}", file=sys.stderr)

    def confirm(self) -> bool:
        return input("Run? [y/N] ").strip().lower() in ("y", "yes")

    def tool_result(self, name: str, result: str) -> None:
        print(result, file=sys.stderr)

    def notice(self, text: str) -> None:
        print(f"[{text}]", file=sys.stderr)


_current: ContextVar[Frontend] = ContextVar("hollow_frontend", default=Console())


def current() -> Frontend:
    return _current.get()


@contextmanager
def use(frontend: Frontend) -> Iterator[Frontend]:
    token = _current.set(frontend)
    try:
        yield frontend
    finally:
        _current.reset(token)
