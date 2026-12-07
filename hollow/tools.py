"""Built-in bash tool and profile tools loaded from tools/*.py."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import traceback
import types
from pathlib import Path
from typing import Any, Callable

Handler = Callable[[dict], Any]

MAX_OUTPUT_CHARS = 20_000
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
    if len(text) > MAX_OUTPUT_CHARS:
        return text[:MAX_OUTPUT_CHARS] + f"\n...[truncated {len(text) - MAX_OUTPUT_CHARS} chars]"
    return text


def run_bash(command: str, timeout: int = 30) -> str:
    shell_bin = "/bin/bash" if os.path.exists("/bin/bash") else None
    try:
        proc = subprocess.run(
            command,
            shell=True,
            executable=shell_bin,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        out = proc.stdout + proc.stderr
        code = proc.returncode
    except subprocess.TimeoutExpired as e:
        stdout = e.stdout.decode("utf-8", errors="replace") if isinstance(e.stdout, bytes) else (e.stdout or "")
        stderr = e.stderr.decode("utf-8", errors="replace") if isinstance(e.stderr, bytes) else (e.stderr or "")
        out = stdout + stderr + f"\n[timed out after {timeout}s]"
        code = 124

    if len(out) > MAX_OUTPUT_CHARS:
        out = out[:MAX_OUTPUT_CHARS] + f"\n...[truncated {len(out) - MAX_OUTPUT_CHARS} chars]"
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
            if name == "bash" or name in handlers:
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
