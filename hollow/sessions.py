"""Active session state: model, effort, profile, and running a turn."""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

from . import agent, llm, oauth, ui
from .profiles import apply_system_prompt, make_refresh, profile_config, profile_name
from .storage import list_sessions, load_session, new_session, save_session

EFFORT_LEVELS = ("none", "low", "medium", "high", "xhigh", "max")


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
        env_name, default = "OPENAI_MODEL", llm.DEFAULT_MODEL
    saved_model = session["model"] if session and session["auth_mode"] == auth_mode else None
    configured = profile_config(args, session).get("model")
    configured = configured if isinstance(configured, str) and configured.strip() else None
    return args.model or configured or os.environ.get(env_name) or saved_model or default


def context_warn(args: argparse.Namespace, session: dict | None = None) -> int:
    if args.context_warn is not None:
        return args.context_warn
    configured = profile_config(args, session).get("context_warn")
    if isinstance(configured, int) and not isinstance(configured, bool):
        return configured
    return agent.DEFAULT_CONTEXT_WARN


def activate_session(args: argparse.Namespace, auth_mode: str, resume: str | None) -> dict:
    if resume is None:
        session = new_session(session_model(args, auth_mode), auth_mode, [])
    else:
        session = load_session(args.sessions_dir, resume)
    apply_system_prompt(args, session)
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
    effort = session_effort(args, session)
    refresh = make_refresh(args, session)
    messages = session["messages"].copy()
    profile = profile_name(args, session)
    try:
        agent.run_turn(
            messages,
            user_input,
            base_url=args.base_url or llm.DEFAULT_BASE_URL,
            api_key=args.api_key,
            model=model,
            max_steps=args.max_steps,
            timeout=args.timeout,
            confirm=args.confirm,
            credentials=credentials,
            effort=effort,
            refresh=refresh,
            context_warn=context_warn(args, session),
        )
    except BaseException as error:
        if messages != session["messages"]:  # the model made progress: keep it
            save_session(args.sessions_dir, session, model, auth_mode, messages, effort=effort, profile=profile)
            reason = "interrupted" if isinstance(error, KeyboardInterrupt) else str(error) or type(error).__name__
            ui.current().notice(f"turn stopped ({reason}); progress saved. Say 'continue' to pick up.")
        raise
    save_session(args.sessions_dir, session, model, auth_mode, messages, effort=effort, profile=profile)


def replace_messages(args: argparse.Namespace, session: dict, auth_mode: str, messages: list[dict]) -> None:
    """Replace the session's messages, saving them if the session is already on disk."""
    if session["updated_at"] is None:
        session["messages"] = messages
        return
    save_session(
        args.sessions_dir, session, session_model(args, auth_mode, session), auth_mode, messages,
        effort=session_effort(args, session), profile=profile_name(args, session),
    )


def show_session_id(session: dict) -> None:
    print(f"[session {session['id']}]", file=sys.stderr)
