"""Built-in bash tool and profile tools loaded from tools/*.py."""

from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import traceback
import types
from pathlib import Path
from typing import Any, Callable

Handler = Callable[[dict], Any]

MAX_OUTPUT_CHARS = 20_000
RESERVED_NAMES = {"bash", "context"}
TOOL_NAME = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "bash",
            "description": "Execute a bash command and return its output and exit code.",
            "parameters": {
                "type": "object",
                "properties": {
                    "command": {
                        "type": "string",
                        "description": "The bash command to run.",
                    }
                },
                "required": ["command"],
            },
        },
    }
]


def truncate(text: str) -> str:
    """Keep the head and the tail: errors and summaries usually come last."""
    if len(text) <= MAX_OUTPUT_CHARS:
        return text
    half = MAX_OUTPUT_CHARS // 2
    return f"{text[:half]}\n...[truncated {len(text) - 2 * half} chars]...\n{text[-half:]}"


def _kill(proc: subprocess.Popen) -> None:
    """Kill the command and everything it started (its own process group)."""
    try:
        if os.name == "nt":
            proc.kill()
        else:
            os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def run_bash(command: str, timeout: int = 30) -> str:
    shell_bin = "/bin/bash" if os.path.exists("/bin/bash") else None
    proc = subprocess.Popen(
        command,
        shell=True,
        executable=shell_bin,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        start_new_session=os.name != "nt",
    )
    note = ""
    try:
        raw, _ = proc.communicate(timeout=timeout)
        code = proc.returncode
    except subprocess.TimeoutExpired:
        _kill(proc)
        try:
            raw, _ = proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:  # a descendant escaped the group and holds the pipe
            raw = b""
        note, code = f"\n[timed out after {timeout}s]", 124
    except BaseException:  # Ctrl+C: the command is in its own session, so stop it ourselves.
        _kill(proc)
        proc.wait()
        raise
    out = truncate(raw.decode("utf-8", errors="replace") + note)
    return f"{out}\n[exit_code={code}]".lstrip("\n")


def execute_tool(
    name: str,
    raw_args: str,
    *,
    timeout: int,
    confirm: bool,
    handlers: dict[str, Callable[[dict], Any]] | None = None,
) -> str:
    handlers = handlers or {}
    if name != "bash" and name not in handlers:
        return f"[error] unknown tool: {name}"
    try:
        args = json.loads(raw_args) if raw_args else {}
        if not isinstance(args, dict):
            raise TypeError("arguments must be a JSON object")
        command = args["command"] if name == "bash" else None
    except (json.JSONDecodeError, KeyError, TypeError) as e:
        return f"[error] invalid arguments: {e}"

    print(f"\n$ {command}" if name == "bash" else f"\n[{name}] {raw_args}", file=sys.stderr)
    if confirm:
        ans = input("Run? [y/N] ").strip().lower()
        if ans not in ("y", "yes"):
            return "[denied by user]"

    if name == "bash":
        result = run_bash(command, timeout=timeout)
    else:
        try:
            value = handlers[name](args)
            result = truncate(value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, default=str))
        except Exception:
            result = "[error] tool raised:\n" + truncate(traceback.format_exc(limit=-3))
    print(result, file=sys.stderr)
    return result


def load_tools(profile: Path) -> tuple[list[dict[str, Any]], dict[str, Callable[[dict], Any]], list[str]]:
    """Load profile tools fresh from tools/*.py so edits apply on the next step."""
    specs: list[dict[str, Any]] = list(TOOLS)
    handlers: dict[str, Callable[[dict], Any]] = {}
    errors: list[str] = []
    for file in sorted((profile / "tools").glob("*.py")):
        if file.name.startswith("_"):
            continue
        try:
            module = types.ModuleType(f"hollow_tool_{file.stem}")
            module.__file__ = str(file)
            exec(compile(file.read_text(encoding="utf-8"), str(file), "exec"), module.__dict__)
            spec = dict(module.SPEC)
            name = spec.get("name")
            if not isinstance(name, str) or not TOOL_NAME.match(name):
                raise ValueError(f"invalid tool name {name!r}")
            if name in RESERVED_NAMES or name in handlers:
                raise ValueError(f"duplicate tool name {name!r}")
            if not callable(getattr(module, "run", None)):
                raise TypeError("missing run(args) function")
            parameters = spec.get("parameters") or {"type": "object", "properties": {}}
            specs.append({
                "type": "function",
                "function": {"name": name, "description": str(spec.get("description", "")), "parameters": parameters},
            })
            handlers[name] = module.run
        except (Exception, SystemExit) as error:
            errors.append(f"tools/{file.name}: {type(error).__name__}: {error}")
    return specs, handlers, errors
