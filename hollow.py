#!/usr/bin/env python3
"""hollow - a minimal AI agent harness."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from functools import partial
from pathlib import Path
from typing import Any

import oauth
from storage import list_sessions, load_session, new_session, save_session

DEFAULT_PROMPT_FILE = Path(__file__).resolve().with_name("PROMPT.md")
DEFAULT_BASE_URL = "https://api.openai.com/v1"
DEFAULT_MODEL = "gpt-4o-mini"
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
) -> dict[str, Any]:
    url = base_url.rstrip("/") + "/chat/completions"
    chat_messages = [
        {key: value for key, value in message.items() if key != "reasoning_items"}
        for message in messages
    ]
    payload: dict[str, Any] = {"model": model, "messages": chat_messages}
    if tools:
        payload["tools"] = tools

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


def execute_tool(name: str, raw_args: str, *, timeout: int, confirm: bool) -> str:
    if name != "bash":
        return f"[error] unknown tool: {name}"
    try:
        args = json.loads(raw_args) if raw_args else {}
        command = args["command"]
    except (json.JSONDecodeError, KeyError, TypeError) as e:
        return f"[error] invalid arguments: {e}"

    print(f"\n$ {command}", file=sys.stderr)
    if confirm:
        ans = input("Run? [y/N] ").strip().lower()
        if ans not in ("y", "yes"):
            return "[denied by user]"

    result = run_bash(command, timeout=timeout)
    print(result, file=sys.stderr)
    return result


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
) -> None:
    if credentials is None:
        request = partial(call_llm, base_url=base_url, api_key=api_key, model=model, tools=TOOLS)
    else:
        request = partial(oauth.call_responses, credentials=credentials, model=model, tools=TOOLS)
    start_len = len(messages)

    try:
        messages.append({"role": "user", "content": user_input})
        for _ in range(max_steps):
            msg = request(messages)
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


def load_system_prompt(args: argparse.Namespace) -> str:
    if args.system is not None:
        return args.system
    return args.prompt_file.expanduser().read_text(encoding="utf-8").strip()


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="hollow - minimal AI agent harness")
    p.add_argument("prompt", nargs="*", help="One-shot prompt (omit for interactive REPL)")
    p.add_argument("-m", "--model", default=os.environ.get("HOLLOW_MODEL"))
    p.add_argument("--base-url", default=os.environ.get("OPENAI_BASE_URL"))
    p.add_argument("--api-key", default=os.environ.get("OPENAI_API_KEY", ""))
    p.add_argument(
        "--auth", choices=("auto", "api-key", "oauth"), default="auto",
        help="Authentication mode (default: auto)",
    )
    p.add_argument("--system", default=os.environ.get("HOLLOW_SYSTEM_PROMPT"), help="Override the system prompt")
    p.add_argument("--prompt-file", type=Path, default=os.environ.get("HOLLOW_PROMPT_FILE") or DEFAULT_PROMPT_FILE)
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
    action.add_argument("--login", action="store_true", help="Sign in to ChatGPT with OAuth and exit")
    return p.parse_args(argv)


def select_credentials(args: argparse.Namespace) -> oauth.Credentials | None:
    if args.auth == "api-key" or (args.auth == "auto" and (args.api_key or args.base_url)):
        return None
    credentials = oauth.load_credentials()
    if credentials is None and args.auth == "oauth":
        raise RuntimeError("No OAuth credentials found. Run --login to sign in.")
    return credentials


def session_model(args: argparse.Namespace, auth_mode: str, session: dict | None = None) -> str:
    if auth_mode == "oauth":
        env_name, default = "OPENAI_OAUTH_MODEL", oauth.default_model()
    else:
        env_name, default = "OPENAI_MODEL", DEFAULT_MODEL
    saved_model = session["model"] if session and session["auth_mode"] == auth_mode else None
    return args.model or os.environ.get(env_name) or saved_model or default


def activate_session(args: argparse.Namespace, auth_mode: str, prompt: str, resume: str | None) -> dict:
    initial = build_initial_messages(prompt)
    if resume is None:
        return new_session(session_model(args, auth_mode), auth_mode, initial)
    session = load_session(args.sessions_dir, resume)
    session["messages"] = initial + [message for message in session["messages"] if message["role"] != "system"]
    return session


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
    )
    save_session(args.sessions_dir, session, model, auth_mode, messages)


def show_session_id(session: dict) -> None:
    print(f"[session {session['id']}]", file=sys.stderr)


def main(argv: list[str] | None = None) -> int:
    load_dotenv()
    args = parse_args(argv)
    args.sessions_dir = args.sessions_dir.expanduser()
    session = None
    try:
        if args.login:
            print(f"[OAuth credentials saved to {oauth.login()}]", file=sys.stderr)
            return 0
        if args.sessions:
            print_sessions(args.sessions_dir)
            return 0

        prompt = load_system_prompt(args)
        credentials = select_credentials(args)
        auth_mode = "oauth" if credentials is not None else "api-key"
        session = activate_session(args, auth_mode, prompt, args.resume)
        show_session_id(session)
        if args.prompt:
            run_session_turn(args, session, credentials, " ".join(args.prompt))
            return 0

        model = session_model(args, auth_mode, session)
        print(f"hollow ({model}, {auth_mode})  /sessions  /resume [id]  /new  /clear  /quit", file=sys.stderr)
        while True:
            try:
                user_input = input("\n> ").strip()
            except (EOFError, KeyboardInterrupt):
                print()
                break
            if not user_input:
                continue
            command, *arguments = user_input.split(maxsplit=1)
            if user_input in ("/quit", "/exit"):
                break
            try:
                if user_input == "/sessions":
                    print_sessions(args.sessions_dir)
                elif command == "/resume" or user_input == "/new":
                    resume = arguments[0] if arguments else ""
                    session = activate_session(args, auth_mode, prompt, resume if command == "/resume" else None)
                    show_session_id(session)
                elif user_input == "/clear":
                    initial = build_initial_messages(prompt)
                    if session["updated_at"] is None:
                        session["messages"] = initial
                    else:
                        model = session_model(args, auth_mode, session)
                        save_session(args.sessions_dir, session, model, auth_mode, initial)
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
