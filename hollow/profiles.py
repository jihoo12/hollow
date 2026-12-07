"""Harness profiles: prompt, config and tools the agent can edit itself."""

from __future__ import annotations

import argparse
import json
import re
import shutil
from pathlib import Path
from typing import Any

from .agent import build_initial_messages
from .tools import load_tools

CORE_DIR = Path(__file__).resolve().parent
DEFAULT_PROFILES_DIR = CORE_DIR.parent / "profiles"
DEFAULT_PROFILE = "default"
FALLBACK_PROMPT = "You are a helpful assistant with a bash tool. Use it when needed."
PROFILE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
SELF_NOTE = """\
[hollow] Profile "{name}" at {path} (core: {core}/).
You can upgrade your own harness by editing this profile. Changes apply on your next step (config.json: next turn).
- PROMPT.md: your instructions. config.json: {{"model": "...", "effort": "..."}}.
- tools/<name>.py: a new tool. Define SPEC = {{"name", "description", "parameters"}} (JSON schema) and run(args: dict) -> str.
Your context is yours to manage: nothing trims the conversation for you. With the context tool, list it and \
cut large tool outputs or finished sub-tasks down to what still matters (set), or fold old stretches into a short \
note (replace). Prune before the context grows large; keep facts, decisions and open threads you still need. \
config.json "context_warn" (tokens, 0 = off) sets when the harness reminds you.
Keep a profile general for its purpose. For task-specific setups, make a new profile \
(cp -r {path} {root}/<name>) and ask the user to switch with /profile <name>. Edit the core only for changes every profile needs."""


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
        name=profile.name, path=profile, root=args.profiles_dir.resolve(), core=CORE_DIR,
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


def apply_system_prompt(args: argparse.Namespace, session: dict) -> None:
    initial = build_initial_messages(load_system_prompt(args, session))
    session["messages"] = initial + [message for message in session["messages"] if message["role"] != "system"]
