"""Command line entry point."""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

from . import agent, oauth
from .profiles import DEFAULT_PROFILES_DIR
from .repl import Repl
from .sessions import EFFORT_LEVELS, activate_session, normalize_effort, print_sessions, run_session_turn, show_session_id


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
    p.add_argument(
        "--context-warn", type=int, default=int(os.environ["HOLLOW_CONTEXT_WARN"]) if os.environ.get("HOLLOW_CONTEXT_WARN") else None,
        help=f"Remind the model to prune its context above this many tokens (default {agent.DEFAULT_CONTEXT_WARN}, 0 = never)",
    )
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


def main(argv: list[str] | None = None) -> int:
    load_dotenv()
    args = parse_args(argv)
    args.sessions_dir = args.sessions_dir.expanduser()
    args.profiles_dir = args.profiles_dir.expanduser()
    shell = None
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
        shell = Repl(args, credentials, activate_session(args, auth_mode, args.resume))
        show_session_id(shell.session)
        if args.prompt:
            run_session_turn(args, shell.session, credentials, " ".join(args.prompt))
        else:
            shell.run()
        return 0
    except KeyboardInterrupt:
        print(file=sys.stderr)
        return 130
    except Exception as error:
        print(f"[error] {error}", file=sys.stderr)
        return 1
    finally:
        if shell is not None:
            show_session_id(shell.session)
