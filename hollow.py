#!/usr/bin/env python3
"""hollow - a minimal AI agent harness."""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import traceback
import types
import urllib.error
import urllib.request
from functools import partial
from pathlib import Path
from typing import Any, Callable

try:
    import readline  # noqa: F401 - enables UTF-8 line editing & history in input()
except ImportError:
    pass

import oauth
from storage import list_sessions, load_session, new_session, save_session

CORE_FILE = Path(__file__).resolve()
DEFAULT_PROFILES_DIR = CORE_FILE.with_name("profiles")
DEFAULT_PROFILE = "default"
FALLBACK_PROMPT = "You are a helpful assistant with a bash tool. Use it when needed."
PROFILE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
TOOL_NAME = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
SELF_NOTE = """\
[hollow] Profile "{name}" at {path} (core: {core}).
You can upgrade your own harness by editing this profile. Changes apply on your next step (config.json: next turn).
- PROMPT.md: your instructions. config.json: {{"model": "...", "effort": "..."}}.
- tools/<name>.py: a new tool. Define SPEC = {{"name", "description", "parameters"}} (JSON schema) and run(args: dict) -> str.
Keep a profile general for its purpose. For task-specific setups, make a new profile \
(cp -r {path} {root}/<name>) and ask the user to switch with /profile <name>. Edit the core only for changes every profile needs."""
DEFAULT_BASE_URL = "https://api.openai.com/v1"
DEFAULT_MODEL = "gpt-4o-mini"
EFFORT_LEVELS = ("none", "low", "medium", "high", "xhigh", "max")
MAX_OUTPUT_CHARS = 20_000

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


def load_dotenv(path: str = ".env") -> None:
    if not os.path.isfile(path):
        return
    with open(path, encoding="utf-8") as f:
        for raw in f:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            os.environ.setdefault(key, val)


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


def call_llm(
    messages: list[dict[str, Any]],
    *,
    base_url: str,
    api_key: str,
    model: str,
    tools: list[dict[str, Any]] | None = None,
    effort: str | None = None,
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

    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {e.code}: {body}") from e

    return data["choices"][0]["message"]


def truncate(text: str) -> str:
    if len(text) > MAX_OUTPUT_CHARS:
        return text[:MAX_OUTPUT_CHARS] + f"\n...[truncated {len(text) - MAX_OUTPUT_CHARS} chars]"
    return text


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
    refresh: Callable[[], tuple[str, list[dict[str, Any]], dict[str, Callable[[dict], Any]]]] | None = None,
) -> None:
    if credentials is None:
        request = partial(call_llm, base_url=base_url, api_key=api_key, model=model, effort=effort)
    else:
        request = partial(oauth.call_responses, credentials=credentials, model=model, effort=effort)
    start_len = len(messages)
    tools, handlers = TOOLS, {}

    try:
        messages.append({"role": "user", "content": user_input})
        for _ in range(max_steps):
            if refresh is not None:
                system, tools, handlers = refresh()
                if system and messages and messages[0]["role"] == "system":
                    messages[0] = {"role": "system", "content": system}
            msg = request(messages, tools=tools)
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
                output = execute_tool(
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


def build_initial_messages(system_prompt: str) -> list[dict[str, Any]]:
    return [{"role": "system", "content": system_prompt}] if system_prompt.strip() else []


def profile_name(args: argparse.Namespace, session: dict | None = None) -> str:
    return args.profile or (session or {}).get("profile") or DEFAULT_PROFILE


def profile_dir(args: argparse.Namespace, session: dict | None = None) -> Path:
    """Return the active profile directory, creating "default" if it is missing."""
    name = profile_name(args, session)
    if not PROFILE_NAME.match(name):
        raise ValueError(f"Invalid profile name {name!r}.")
    path = (args.profiles_dir / name).resolve()
    if not path.is_dir():
        if name != DEFAULT_PROFILE:
            raise ValueError(f"Profile {name!r} not found. Create it with /profile new {name}.")
        path.mkdir(parents=True)
        (path / "PROMPT.md").write_text(FALLBACK_PROMPT + "\n", encoding="utf-8")
    return path


def read_config(profile: Path) -> tuple[dict[str, Any], str | None]:
    path = profile / "config.json"
    if not path.is_file():
        return {}, None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        return {}, f"config.json: {error}"
    if not isinstance(data, dict):
        return {}, "config.json: expected a JSON object"
    return data, None


def profile_config(args: argparse.Namespace, session: dict | None = None) -> dict[str, Any]:
    name = profile_name(args, session)
    if not PROFILE_NAME.match(name):
        return {}
    return read_config(args.profiles_dir / name)[0]


def list_profiles(directory: Path) -> list[str]:
    if not directory.is_dir():
        return []
    return sorted(p.name for p in directory.iterdir() if p.is_dir() and PROFILE_NAME.match(p.name))


def create_profile(directory: Path, name: str, source: Path | None) -> Path:
    if not PROFILE_NAME.match(name) or name == "new":
        raise ValueError(f"Invalid profile name {name!r}.")
    target = directory / name
    if target.exists():
        raise ValueError(f"Profile {name!r} already exists.")
    if source is not None:
        shutil.copytree(source, target, ignore=shutil.ignore_patterns("__pycache__"))
    else:
        target.mkdir(parents=True)
        (target / "PROMPT.md").write_text(FALLBACK_PROMPT + "\n", encoding="utf-8")
    return target


def load_system_prompt(args: argparse.Namespace, session: dict | None = None, errors: list[str] | None = None) -> str:
    if args.system is not None:
        return args.system
    profile = profile_dir(args, session)
    prompt_file = args.prompt_file.expanduser() if args.prompt_file else profile / "PROMPT.md"
    base = prompt_file.read_text(encoding="utf-8").strip() if prompt_file.is_file() or args.prompt_file else ""
    if errors is None:
        errors = load_tools(profile)[2]
        config_error = read_config(profile)[1]
        errors = errors + [config_error] if config_error else errors
    note = SELF_NOTE.format(
        name=profile.name, path=profile, root=args.profiles_dir.resolve(), core=CORE_FILE,
    )
    if errors:
        note += "\nFix these profile errors:\n" + "\n".join(f"- {error}" for error in errors)
    return f"{base}\n\n{note}".strip()


def make_refresh(args: argparse.Namespace, session: dict):
    profile = profile_dir(args, session)

    def refresh():
        tools, handlers, errors = load_tools(profile)
        config_error = read_config(profile)[1]
        if config_error:
            errors.append(config_error)
        return load_system_prompt(args, session, errors), tools, handlers

    return refresh


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="hollow - minimal AI agent harness")
    p.add_argument("prompt", nargs="*", help="One-shot prompt (omit for interactive REPL)")
    p.add_argument("-m", "--model", default=os.environ.get("HOLLOW_MODEL"))
    p.add_argument(
        "--effort", default=os.environ.get("HOLLOW_EFFORT"),
        help=f"Reasoning effort ({', '.join(EFFORT_LEVELS)}, default)",
    )
    p.add_argument("--base-url", default=os.environ.get("OPENAI_BASE_URL"))
    p.add_argument("--api-key", default=os.environ.get("OPENAI_API_KEY", ""))
    p.add_argument(
        "--auth", choices=("auto", "api-key", "oauth"), default="auto",
        help="Authentication mode (default: auto)",
    )
    p.add_argument(
        "--client-id", default=os.environ.get("OPENAI_OAUTH_CLIENT_ID"),
        help="Pre-registered OpenAI OAuth client ID (default: dynamic registration)",
    )
    p.add_argument(
        "--oauth-port", type=int, default=int(os.environ.get("HOLLOW_OAUTH_PORT") or 0),
        help="Localhost callback port for --login (default: 0 for auto)",
    )
    p.add_argument("--system", default=os.environ.get("HOLLOW_SYSTEM_PROMPT"), help="Override the system prompt")
    p.add_argument(
        "--prompt-file", type=Path, default=os.environ.get("HOLLOW_PROMPT_FILE") or None,
        help="Use this file instead of the profile's PROMPT.md",
    )
    p.add_argument("--profile", default=os.environ.get("HOLLOW_PROFILE") or None, help="Harness profile name")
    p.add_argument(
        "--profiles-dir", type=Path, default=os.environ.get("HOLLOW_PROFILES_DIR") or DEFAULT_PROFILES_DIR,
    )
    p.add_argument("--sessions-dir", type=Path, default=os.environ.get("HOLLOW_SESSIONS_DIR") or ".hollow/sessions")
    p.add_argument("--max-steps", type=int, default=20)
    p.add_argument("--timeout", type=int, default=30)
    p.add_argument("--confirm", action="store_true", help="Ask before running each bash command")
    action = p.add_mutually_exclusive_group()
    action.add_argument(
        "--resume", metavar="SESSION_ID", nargs="?", const="", help="Resume by ID, unique prefix, or latest",
    )
    action.add_argument(
        "--continue", "-c", dest="resume", action="store_const", const="", help="Resume the latest session",
    )
    action.add_argument("--sessions", action="store_true", help="List saved sessions and exit")
    action.add_argument("--login", action="store_true", help="Sign in with ChatGPT (official OAuth) and exit")
    action.add_argument("--logout", action="store_true", help="Revoke and remove saved ChatGPT OAuth credentials")
    action.add_argument("--models", action="store_true", help="List available ChatGPT OAuth models and exit")
    return p.parse_args(argv)


def select_credentials(args: argparse.Namespace) -> oauth.Credentials | None:
    if args.auth == "api-key" or (args.auth == "auto" and (args.api_key or args.base_url)):
        return None
    credentials = oauth.load_credentials()
    if credentials is None and args.auth == "oauth":
        raise RuntimeError("No OAuth credentials found. Run --login to sign in.")
    return credentials


def normalize_effort(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip().lower()
    if cleaned in ("", "default", "off", "clear"):
        return None
    if cleaned not in EFFORT_LEVELS:
        raise ValueError(f"Invalid effort {value!r}. Choose one of: {', '.join(EFFORT_LEVELS)}, default.")
    return cleaned


def session_effort(args: argparse.Namespace, session: dict | None = None) -> str | None:
    if args.effort is not None:
        return normalize_effort(args.effort)
    configured = profile_config(args, session).get("effort")
    if isinstance(configured, str):
        try:
            return normalize_effort(configured)
        except ValueError:
            pass
    if session and isinstance(session.get("effort"), str):
        return normalize_effort(session["effort"])
    return None


def session_model(args: argparse.Namespace, auth_mode: str, session: dict | None = None) -> str:
    if auth_mode == "oauth":
        env_name, default = "OPENAI_OAUTH_MODEL", oauth.DEFAULT_MODEL
    else:
        env_name, default = "OPENAI_MODEL", DEFAULT_MODEL
    saved_model = session["model"] if session and session["auth_mode"] == auth_mode else None
    configured = profile_config(args, session).get("model")
    configured = configured if isinstance(configured, str) and configured.strip() else None
    return args.model or configured or os.environ.get(env_name) or saved_model or default


def apply_system_prompt(args: argparse.Namespace, session: dict) -> None:
    initial = build_initial_messages(load_system_prompt(args, session))
    session["messages"] = initial + [message for message in session["messages"] if message["role"] != "system"]


def activate_session(args: argparse.Namespace, auth_mode: str, resume: str | None) -> dict:
    if resume is None:
        session = new_session(session_model(args, auth_mode), auth_mode, [])
    else:
        session = load_session(args.sessions_dir, resume)
    apply_system_prompt(args, session)
    return session


def profile_command(args: argparse.Namespace, session: dict, argument: str) -> None:
    parts = argument.split()
    current = profile_name(args, session)
    if not parts:
        for name in list_profiles(args.profiles_dir) or [current]:
            print(f"  {'*' if name == current else ' '} {name}")
        return
    if parts[0] == "new":
        if len(parts) not in (2, 3):
            raise ValueError("Usage: /profile new <name> [source]")
        source = parts[2] if len(parts) == 3 else current
        source_dir = profile_dir(argparse.Namespace(profile=source, profiles_dir=args.profiles_dir))
        create_profile(args.profiles_dir, parts[1], source_dir)
        print(f"[created profile {parts[1]} from {source}]", file=sys.stderr)
        name = parts[1]
    elif len(parts) == 1:
        name = parts[0]
    else:
        raise ValueError("Usage: /profile [name | new <name> [source]]")
    previous = args.profile
    args.profile = name
    try:
        apply_system_prompt(args, session)
    except Exception:
        args.profile = previous
        raise
    print(f"[profile: {name}]", file=sys.stderr)


def print_sessions(directory: Path) -> None:
    sessions = list_sessions(directory)
    if not sessions:
        print("No saved sessions.")
    for session in sessions:
        messages = session["messages"]
        first_user = next((message.get("content") or "" for message in messages if message["role"] == "user"), "")
        preview = " ".join(first_user.split())
        if len(preview) > 48:
            preview = preview[:47] + "…"
        print(f"{session['id']}  {session['updated_at']}  {len(messages):3} messages  {preview}".rstrip())


def run_session_turn(
    args: argparse.Namespace, session: dict, credentials: oauth.Credentials | None, user_input: str,
) -> None:
    auth_mode = "oauth" if credentials is not None else "api-key"
    model = session_model(args, auth_mode, session)
    effort = session_effort(args, session)
    refresh = make_refresh(args, session)
    messages = session["messages"].copy()
    run_turn(
        messages,
        user_input,
        base_url=args.base_url or DEFAULT_BASE_URL,
        api_key=args.api_key,
        model=model,
        max_steps=args.max_steps,
        timeout=args.timeout,
        confirm=args.confirm,
        credentials=credentials,
        effort=effort,
        refresh=refresh,
    )
    save_session(
        args.sessions_dir, session, model, auth_mode, messages, effort=effort, profile=profile_name(args, session),
    )


def show_session_id(session: dict) -> None:
    print(f"[session {session['id']}]", file=sys.stderr)


def main(argv: list[str] | None = None) -> int:
    load_dotenv()
    args = parse_args(argv)
    args.sessions_dir = args.sessions_dir.expanduser()
    args.profiles_dir = args.profiles_dir.expanduser()
    session = None
    try:
        if args.login:
            saved = oauth.login(client_id=args.client_id, port=args.oauth_port)
            print(f"[OAuth credentials saved to {saved}]", file=sys.stderr)
            return 0
        if args.logout:
            removed = oauth.logout()
            print("[logged out]" if removed else "[no saved OAuth credentials]", file=sys.stderr)
            return 0
        if args.models:
            credentials = oauth.load_credentials()
            if credentials is None:
                raise RuntimeError("No OAuth credentials found. Run --login to sign in.")
            for slug, display_name in oauth.list_models(credentials):
                print(f"{slug}\t{display_name}" if display_name != slug else slug)
            return 0
        if args.sessions:
            print_sessions(args.sessions_dir)
            return 0

        normalize_effort(args.effort)
        credentials = select_credentials(args)
        auth_mode = "oauth" if credentials is not None else "api-key"
        session = activate_session(args, auth_mode, args.resume)
        show_session_id(session)
        if args.prompt:
            run_session_turn(args, session, credentials, " ".join(args.prompt))
            return 0

        if hasattr(sys.stdin, "reconfigure"):
            try:
                sys.stdin.reconfigure(errors="replace")
            except Exception:
                pass
        model = session_model(args, auth_mode, session)
        effort = session_effort(args, session)
        print(
            f"hollow ({model}, {auth_mode}, effort={effort or 'default'}, profile={profile_name(args, session)})  "
            "/model  /effort  /profile  /sessions  /resume [id]  /new  /clear  /quit",
            file=sys.stderr,
        )
        while True:
            try:
                user_input = input("\n> ").strip()
            except (EOFError, KeyboardInterrupt):
                print()
                break
            except UnicodeDecodeError as error:
                print(f"[error] invalid input encoding: {error}", file=sys.stderr)
                continue
            if not user_input:
                continue
            command, *arguments = user_input.split(maxsplit=1)
            if user_input in ("/quit", "/exit"):
                break
            try:
                if command == "/model":
                    if arguments:
                        args.model = arguments[0].strip()
                        print(f"[model: {args.model}]", file=sys.stderr)
                    else:
                        current = session_model(args, auth_mode, session)
                        print(f"model: {current}")
                        if credentials is not None:
                            try:
                                for slug, display_name in oauth.list_models(credentials):
                                    mark = "*" if slug == current else " "
                                    label = f"{slug}\t{display_name}" if display_name != slug else slug
                                    print(f"  {mark} {label}")
                            except Exception as error:
                                print(f"[could not list models: {error}]", file=sys.stderr)
                elif command == "/effort":
                    if arguments:
                        normalized = normalize_effort(arguments[0])
                        args.effort = normalized or "default"
                        print(f"[effort: {normalized or 'default'}]", file=sys.stderr)
                    else:
                        current = session_effort(args, session) or "default"
                        choices = list(EFFORT_LEVELS)
                        if credentials is not None:
                            try:
                                model_levels = oauth.supported_efforts(credentials, session_model(args, auth_mode, session))
                                if model_levels:
                                    filtered = [level for level in model_levels if level in EFFORT_LEVELS]
                                    if filtered:
                                        choices = filtered
                            except Exception:
                                pass
                        print(f"effort: {current}  (choices: {', '.join(choices)}, default)")
                elif command == "/profile":
                    profile_command(args, session, arguments[0] if arguments else "")
                elif user_input == "/sessions":
                    print_sessions(args.sessions_dir)
                elif command == "/resume" or user_input == "/new":
                    resume = arguments[0] if arguments else ""
                    session = activate_session(args, auth_mode, resume if command == "/resume" else None)
                    show_session_id(session)
                elif user_input == "/clear":
                    initial = build_initial_messages(load_system_prompt(args, session))
                    if session["updated_at"] is None:
                        session["messages"] = initial
                    else:
                        model = session_model(args, auth_mode, session)
                        effort = session_effort(args, session)
                        save_session(
                            args.sessions_dir, session, model, auth_mode, initial,
                            effort=effort, profile=profile_name(args, session),
                        )
                    print("[cleared]", file=sys.stderr)
                else:
                    run_session_turn(args, session, credentials, user_input)
            except Exception as error:
                print(f"[error] {error}", file=sys.stderr)
        return 0
    except KeyboardInterrupt:
        print(file=sys.stderr)
        return 130
    except Exception as error:
        print(f"[error] {error}", file=sys.stderr)
        return 1
    finally:
        if session is not None:
            show_session_id(session)


if __name__ == "__main__":
    raise SystemExit(main())
