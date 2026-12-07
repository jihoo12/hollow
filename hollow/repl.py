"""Interactive REPL and its slash commands."""

from __future__ import annotations

import argparse
import os
import select
import sys
from typing import Callable

try:
    import readline  # noqa: F401 - enables UTF-8 line editing & history in input()
except ImportError:
    pass

from . import context, oauth
from .agent import build_initial_messages
from .profiles import apply_system_prompt, create_profile, list_profiles, load_system_prompt, profile_dir, profile_name
from .sessions import (
    EFFORT_LEVELS, activate_session, normalize_effort, print_sessions, replace_messages, run_session_turn,
    session_effort, session_model, show_session_id,
)


BLOCK = '"""'
PASTE_WAIT = 0.03  # seconds: lines arriving this fast after Enter are part of a paste


class Cancelled(Exception):
    """Ctrl+C while writing a multi-line message: drop it, keep the REPL."""


def pending_input(wait: float = PASTE_WAIT) -> bool:
    """True if more typed or pasted input is already waiting on a terminal."""
    if os.name == "nt" or not sys.stdin.isatty():
        return False
    try:
        return bool(select.select([sys.stdin], [], [], wait)[0])
    except (OSError, ValueError):
        return False


def read_message(read: Callable[[str], str] | None = None, pending: Callable[[], bool] | None = None) -> str:
    """Read one message, which may span lines.

    - a line starting with three double quotes opens a block, closed by a line ending with them
    - a line ending with a backslash continues on the next line
    - lines pasted together are kept together
    """
    read = read or input
    pending = pending or pending_input
    first = read("\n> ")
    if first.lstrip().startswith(BLOCK):
        text = first.lstrip()[len(BLOCK):]
        if text.rstrip().endswith(BLOCK):
            return text.rstrip()[: -len(BLOCK)]
        lines = [text] if text.strip() else []
        try:
            while True:
                line = read("... ")
                if line.rstrip().endswith(BLOCK):
                    lines.append(line.rstrip()[: -len(BLOCK)])
                    break
                lines.append(line)
        except KeyboardInterrupt:
            raise Cancelled() from None
        return "\n".join(lines).strip("\n")
    lines = [first]
    try:
        while True:
            if lines[-1].endswith("\\"):
                lines[-1] = lines[-1][:-1]
                lines.append(read("... "))
            elif pending():
                lines.append(read(""))
            else:
                break
    except KeyboardInterrupt:
        raise Cancelled() from None
    return "\n".join(lines)


class Repl:
    def __init__(self, args: argparse.Namespace, credentials: oauth.Credentials | None, session: dict):
        self.args = args
        self.credentials = credentials
        self.auth_mode = "oauth" if credentials is not None else "api-key"
        self.session = session
        self.commands: dict[str, Callable[[str], None]] = {
            "/model": self.model,
            "/effort": self.effort,
            "/profile": self.profile,
            "/sessions": lambda _: print_sessions(self.args.sessions_dir),
            "/resume": lambda argument: self.switch_session(argument),
            "/new": lambda _: self.switch_session(None),
            "/clear": self.clear,
            "/context": lambda _: print(context.describe(self.session["messages"])),
        }

    def run(self) -> None:
        if hasattr(sys.stdin, "reconfigure"):
            try:
                sys.stdin.reconfigure(errors="replace")
            except Exception:
                pass
        model = session_model(self.args, self.auth_mode, self.session)
        effort = session_effort(self.args, self.session) or "default"
        print(
            f"hollow ({model}, {self.auth_mode}, effort={effort}, profile={profile_name(self.args, self.session)})  "
            "/model  /effort  /profile  /context  /sessions  /resume [id]  /new  /clear  /quit  "
            '(multi-line: \"\"\" ... \"\"\" or end a line with \\)',
            file=sys.stderr,
        )
        while True:
            try:
                user_input = read_message().strip()
            except Cancelled:
                print("\n[cancelled]", file=sys.stderr)
                continue
            except (EOFError, KeyboardInterrupt):
                print()
                return
            except UnicodeDecodeError as error:
                print(f"[error] invalid input encoding: {error}", file=sys.stderr)
                continue
            if not user_input:
                continue
            if user_input in ("/quit", "/exit"):
                return
            command, _, argument = user_input.partition(" ")
            try:
                handler = self.commands.get(command)
                if handler is None:
                    run_session_turn(self.args, self.session, self.credentials, user_input)
                else:
                    handler(argument.strip())
            except KeyboardInterrupt:
                print("\n[interrupted]", file=sys.stderr)
            except Exception as error:
                print(f"[error] {error}", file=sys.stderr)

    def model(self, argument: str) -> None:
        if argument:
            self.args.model = argument
            print(f"[model: {argument}]", file=sys.stderr)
            return
        current = session_model(self.args, self.auth_mode, self.session)
        print(f"model: {current}")
        if self.credentials is None:
            return
        try:
            for slug, display_name in oauth.list_models(self.credentials):
                label = f"{slug}\t{display_name}" if display_name != slug else slug
                print(f"  {'*' if slug == current else ' '} {label}")
        except Exception as error:
            print(f"[could not list models: {error}]", file=sys.stderr)

    def effort(self, argument: str) -> None:
        if argument:
            normalized = normalize_effort(argument)
            self.args.effort = normalized or "default"
            print(f"[effort: {normalized or 'default'}]", file=sys.stderr)
            return
        current = session_effort(self.args, self.session) or "default"
        choices = list(EFFORT_LEVELS)
        if self.credentials is not None:
            try:
                model = session_model(self.args, self.auth_mode, self.session)
                supported = [level for level in oauth.supported_efforts(self.credentials, model) or [] if level in EFFORT_LEVELS]
                choices = supported or choices
            except Exception:
                pass
        print(f"effort: {current}  (choices: {', '.join(choices)}, default)")

    def profile(self, argument: str) -> None:
        args, parts = self.args, argument.split()
        current = profile_name(args, self.session)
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
        previous, args.profile = args.profile, name
        try:
            apply_system_prompt(args, self.session)
        except Exception:
            args.profile = previous
            raise
        print(f"[profile: {name}]", file=sys.stderr)

    def switch_session(self, resume: str | None) -> None:
        self.session = activate_session(self.args, self.auth_mode, resume)
        show_session_id(self.session)

    def clear(self, _: str) -> None:
        initial = build_initial_messages(load_system_prompt(self.args, self.session))
        replace_messages(self.args, self.session, self.auth_mode, initial)
        print("[cleared]", file=sys.stderr)
