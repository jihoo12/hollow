"""Local JSON storage for sessions and OAuth credentials."""

from __future__ import annotations

import json
import os
import secrets
import tempfile
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

if os.name == "nt":
    import msvcrt
else:
    import fcntl


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


@contextmanager
def file_lock(path: Path):
    """Lock a sibling file so replacing the JSON doesn't replace the lock."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(path.with_suffix(".lock"), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        if os.name == "nt":
            msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
        else:
            fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def read_json(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except ValueError as error:
        raise ValueError(f"Invalid JSON in {path}") from error
    if not isinstance(data, dict):
        raise ValueError(f"Expected a JSON object in {path}")
    return data


def write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    file = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False)
    temp_path = Path(file.name)
    try:
        with file:
            json.dump(data, file, ensure_ascii=False, indent=2)
            file.write("\n")
            file.flush()
            os.fsync(file.fileno())
        temp_path.chmod(0o600)
        temp_path.replace(path)
    finally:
        temp_path.unlink(missing_ok=True)


def new_session(model: str, auth_mode: str, messages: list[dict]) -> dict[str, Any]:
    now = datetime.now(timezone.utc)
    return {
        "id": f"{now:%Y%m%d-%H%M%S}-{secrets.token_hex(4)}",
        "model": model,
        "auth_mode": auth_mode,
        "created_at": now.isoformat(timespec="microseconds"),
        "updated_at": None,
        "messages": messages,
    }


def save_session(
    directory: Path,
    session: dict,
    model: str,
    auth_mode: str,
    messages: list[dict],
    effort: str | None = None,
    profile: str | None = None,
) -> None:
    path = directory / f"{session['id']}.json"
    with file_lock(path):
        try:
            current = read_json(path)["updated_at"]
        except FileNotFoundError:
            current = None
        if current != session["updated_at"]:
            raise RuntimeError(f"Session {session['id']} changed on disk. Resume it again before saving.")
        updated = {
            **session,
            "model": model,
            "auth_mode": auth_mode,
            "updated_at": utc_now(),
            "messages": messages,
        }
        if effort is None:
            updated.pop("effort", None)
        else:
            updated["effort"] = effort
        if profile is not None:
            updated["profile"] = profile
        write_json(path, updated)
        session.clear()
        session.update(updated)


def read_session(path: Path) -> dict[str, Any]:
    session = read_json(path)
    fields = ("id", "model", "auth_mode", "created_at", "updated_at")
    messages = session.get("messages")
    if (
        any(not isinstance(session.get(field), str) for field in fields)
        or session["id"] != path.stem
        or not isinstance(messages, list)
        or any(not isinstance(message, dict) or "role" not in message for message in messages)
    ):
        raise ValueError(f"Invalid session in {path}")
    return session


def list_sessions(directory: Path) -> list[dict]:
    sessions = []
    for path in directory.glob("*.json"):
        try:
            sessions.append(read_session(path))
        except (FileNotFoundError, ValueError):
            continue
    return sorted(sessions, key=lambda session: (session["updated_at"], session["id"]), reverse=True)


def load_session(directory: Path, session_id: str = "") -> dict:
    if not session_id:
        sessions = list_sessions(directory)
        if not sessions:
            raise ValueError("No saved sessions.")
        return sessions[0]

    matches = [path for path in directory.glob("*.json") if path.stem.startswith(session_id)]
    for path in matches:
        if path.stem == session_id:
            return read_session(path)
    if len(matches) == 1:
        return read_session(matches[0])
    if matches:
        raise ValueError(f"Ambiguous session prefix {session_id!r}.")
    raise ValueError(f"Session {session_id!r} not found.")
