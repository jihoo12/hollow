"""Local web UI: `python3 -m hollow --web` serves a browser front end on 127.0.0.1.

Turns run on the main thread, exactly as in the REPL, so the stop button can interrupt them the way
Ctrl+C does. The HTTP server runs in background threads and streams the turn's output to the page as
server-sent events. Every API request must carry the random token printed with the URL: the server can run
shell commands, so other web pages in the browser must not be able to reach it.
"""

from __future__ import annotations

import argparse
import hmac
import json
import queue
import secrets
import signal
import sys
import threading
import webbrowser
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable

from . import context, oauth, ui
from .agent import build_initial_messages
from .profiles import apply_system_prompt, create_profile, list_profiles, load_system_prompt, profile_dir, profile_name
from .sessions import (
    EFFORT_LEVELS, activate_session, context_warn, normalize_effort, replace_messages, run_session_turn,
    session_effort, session_model,
)
from .storage import list_sessions

PAGE = Path(__file__).resolve().parent / "static" / "index.html"
DEFAULT_PORT = 8765
KEEPALIVE = 15.0  # seconds between SSE comments, so dead connections are noticed
MAX_BODY = 1 << 20


class Busy(Exception):
    """A turn or command is already running."""


class Hub:
    """Fans events out to every open page, and replays the running turn to pages that join late."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.subscribers: list[queue.Queue] = []
        self.turn: list[str] = []
        self.confirm_id: str | None = None
        self.confirm_answer: bool | None = None
        self.confirm_event = threading.Event()

    def emit(self, kind: str, **data: Any) -> None:
        line = json.dumps({"type": kind, **data}, ensure_ascii=False)
        with self.lock:
            self.turn.append(line)
            for subscriber in self.subscribers:
                subscriber.put(line)

    def start_turn(self, text: str) -> None:
        with self.lock:
            self.turn = []
        self.emit("turn_start", text=text)

    def end_turn(self) -> None:
        self.emit("idle")
        with self.lock:
            self.turn = []

    def subscribe(self) -> queue.Queue:
        subscriber: queue.Queue = queue.Queue()
        with self.lock:
            for line in self.turn:
                subscriber.put(line)
            self.subscribers.append(subscriber)
        return subscriber

    def unsubscribe(self, subscriber: queue.Queue) -> None:
        with self.lock:
            if subscriber in self.subscribers:
                self.subscribers.remove(subscriber)

    def ask_confirm(self) -> bool:
        """Block the turn until a page answers (or the turn is stopped)."""
        with self.lock:
            self.confirm_id = secrets.token_hex(8)
            self.confirm_answer = None
            self.confirm_event.clear()
            ask = self.confirm_id
        self.emit("confirm", id=ask)
        try:
            while not self.confirm_event.wait(0.2):  # short waits so a stop signal gets through
                pass
            return bool(self.confirm_answer)
        finally:
            with self.lock:
                self.confirm_id = None
            self.emit("confirmed", id=ask)

    def answer_confirm(self, ask: str, allow: bool) -> bool:
        with self.lock:
            if ask != self.confirm_id or self.confirm_event.is_set():
                return False
            self.confirm_answer = allow
            self.confirm_event.set()
            return True


class WebFrontend:
    """ui.Frontend that turns a turn's output into events for the page."""

    def __init__(self, hub: Hub) -> None:
        self.hub = hub

    def text(self, chunk: str) -> None:
        self.hub.emit("text", text=chunk)

    def text_end(self) -> None:
        self.hub.emit("text_end")

    def message(self, content: str) -> None:
        self.hub.emit("message", text=content)

    def tool_call(self, name: str, detail: str) -> None:
        self.hub.emit("tool_call", name=name, detail=detail)

    def confirm(self) -> bool:
        return self.hub.ask_confirm()

    def tool_result(self, name: str, result: str) -> None:
        self.hub.emit("tool_result", name=name, result=result)

    def notice(self, text: str) -> None:
        self.hub.emit("notice", text=text)


def session_summary(session: dict) -> dict[str, Any]:
    messages = session["messages"]
    first_user = next((message.get("content") or "" for message in messages if message["role"] == "user"), "")
    return {
        "id": session["id"],
        "updated_at": session["updated_at"],
        "messages": len(messages),
        "preview": " ".join(str(first_user).split())[:80],
    }


def visible_message(message: dict[str, Any]) -> dict[str, Any]:
    """What the page shows of a stored message: no system prompt, no opaque reasoning items."""
    return {key: value for key, value in message.items() if key in ("role", "content", "tool_calls", "tool_call_id")}


class WebApp:
    def __init__(self, args: argparse.Namespace, credentials: oauth.Credentials | None, session: dict) -> None:
        self.args = args
        self.credentials = credentials
        self.auth_mode = "oauth" if credentials is not None else "api-key"
        self.session = session
        self.hub = Hub()
        self.jobs: queue.Queue[Callable[[], None]] = queue.Queue()
        self.token = secrets.token_urlsafe(24)
        self.lock = threading.Lock()
        self.busy = False  # a turn or command holds the session
        self.turning = False  # a turn is running on the main thread and may be interrupted
        self.stop_requested = False
        self.snapshot: dict[str, Any] = {}
        self.port = 0

    # ---- state ------------------------------------------------------------------------------------

    def state(self) -> dict[str, Any]:
        with self.lock:
            if self.busy and self.snapshot:  # the turn may be rewriting the session right now
                return {**self.snapshot, "busy": True, "pending_confirm": self.hub.confirm_id}
        args, session = self.args, self.session
        messages = session["messages"]
        current = profile_name(args, session)
        snapshot = {
            "session": {"id": session["id"], "saved": session["updated_at"] is not None},
            "model": session_model(args, self.auth_mode, session),
            "effort": session_effort(args, session) or "default",
            "efforts": list(EFFORT_LEVELS),
            "profile": current,
            "profiles": list_profiles(args.profiles_dir) or [current],
            "auth_mode": self.auth_mode,
            "confirm": bool(args.confirm),
            "context_tokens": context.estimate_tokens(messages),
            "context_warn": context_warn(args, session),
            "messages": [visible_message(message) for message in messages if message["role"] != "system"],
            "sessions": [session_summary(saved) for saved in list_sessions(args.sessions_dir)],
        }
        with self.lock:
            self.snapshot = snapshot
            return {**snapshot, "busy": self.busy, "pending_confirm": self.hub.confirm_id}

    def options(self) -> dict[str, Any]:
        """Models and efforts the account offers (OAuth only; may need the network)."""
        result: dict[str, Any] = {"models": [], "efforts": list(EFFORT_LEVELS)}
        if self.credentials is None:
            return result
        try:
            result["models"] = [{"slug": slug, "name": name} for slug, name in oauth.list_models(self.credentials)]
            model = session_model(self.args, self.auth_mode, self.session)
            supported = [level for level in oauth.supported_efforts(self.credentials, model) or [] if level in EFFORT_LEVELS]
            result["efforts"] = supported or result["efforts"]
        except Exception as error:
            result["error"] = str(error)
        return result

    # ---- turns ------------------------------------------------------------------------------------

    def send(self, text: str) -> None:
        text = text.strip()
        if not text:
            raise ValueError("Empty message.")
        self.state()  # refresh the snapshot pages read while the turn runs
        with self.lock:
            if self.busy:
                raise Busy()
            self.busy = self.turning = True
            self.stop_requested = False
        self.jobs.put(partial(self.turn, text))

    def turn(self, text: str) -> None:
        self.hub.start_turn(text)
        try:
            run_session_turn(self.args, self.session, self.credentials, text)
        except KeyboardInterrupt:
            with self.lock:
                requested, self.stop_requested = self.stop_requested, False
            if not requested:  # Ctrl+C in the terminal: quit the server
                raise
        except Exception as error:
            self.hub.emit("error", text=str(error) or type(error).__name__)
        finally:
            with self.lock:
                self.busy = self.turning = False
            self.hub.end_turn()

    def stop(self) -> bool:
        with self.lock:
            if not self.turning or self.stop_requested:
                return False
            self.stop_requested = True
        if hasattr(signal, "pthread_kill"):  # wakes blocking reads and waits, like Ctrl+C
            signal.pthread_kill(threading.main_thread().ident, signal.SIGINT)
        else:
            import _thread
            _thread.interrupt_main()
        return True

    def work(self) -> None:
        """Run queued turns on the main thread until Ctrl+C in the terminal."""
        while True:
            try:
                job = self.jobs.get(timeout=0.5)
            except queue.Empty:
                continue
            except KeyboardInterrupt:
                with self.lock:  # a stop that arrived just after its turn ended
                    requested, self.stop_requested = self.stop_requested, False
                if requested:
                    continue
                raise
            job()

    # ---- commands ---------------------------------------------------------------------------------

    def command(self, action: str, value: str) -> None:
        handlers: dict[str, Callable[[str], None]] = {
            "model": self.set_model,
            "effort": self.set_effort,
            "profile": self.set_profile,
            "new_profile": self.new_profile,
            "confirm": lambda v: setattr(self.args, "confirm", v in ("1", "true", "on")),
            "new_session": lambda _: self.switch_session(None),
            "resume": lambda v: self.switch_session(v or ""),
            "clear": self.clear,
        }
        handler = handlers.get(action)
        if handler is None:
            raise ValueError(f"Unknown command {action!r}.")
        with self.lock:
            if self.busy:
                raise Busy()
            self.busy = True
        try:
            handler(value.strip())
        finally:
            with self.lock:
                self.busy = False

    def set_model(self, value: str) -> None:
        self.args.model = value or None

    def set_effort(self, value: str) -> None:
        self.args.effort = normalize_effort(value) or "default"

    def set_profile(self, name: str) -> None:
        previous, self.args.profile = self.args.profile, name
        try:
            apply_system_prompt(self.args, self.session)
        except Exception:
            self.args.profile = previous
            raise

    def new_profile(self, name: str) -> None:
        source = profile_dir(self.args, self.session)
        create_profile(self.args.profiles_dir, name, source)
        self.set_profile(name)

    def switch_session(self, resume: str | None) -> None:
        self.session = activate_session(self.args, self.auth_mode, resume)

    def clear(self, _: str) -> None:
        initial = build_initial_messages(load_system_prompt(self.args, self.session))
        replace_messages(self.args, self.session, self.auth_mode, initial)

    # ---- server -----------------------------------------------------------------------------------

    def serve(self, port: int) -> ThreadingHTTPServer:
        try:
            server = ThreadingHTTPServer(("127.0.0.1", port), partial(Handler, self))
        except OSError:
            if port == 0:
                raise
            server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, self))
        server.daemon_threads = True
        self.port = server.server_port
        threading.Thread(target=server.serve_forever, name="hollow-web", daemon=True).start()
        return server

    def run(self) -> None:
        # Stop works by raising KeyboardInterrupt on this thread, so make sure SIGINT does that even when
        # hollow was started with it ignored (nohup, a background job, some launchers).
        signal.signal(signal.SIGINT, signal.default_int_handler)
        port = self.args.port if self.args.port is not None else DEFAULT_PORT
        server = self.serve(port)
        url = f"http://127.0.0.1:{self.port}/#token={self.token}"
        print(f"hollow web UI: {url}  (Ctrl+C to quit)", file=sys.stderr)
        if not self.args.no_browser:
            webbrowser.open(url)
        try:
            with ui.use(WebFrontend(self.hub)):
                self.work()
        except KeyboardInterrupt:
            print(file=sys.stderr)
        finally:
            server.shutdown()
            server.server_close()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "hollow"

    def __init__(self, app: WebApp, *args: Any) -> None:
        self.app = app
        super().__init__(*args)

    def log_message(self, format: str, *args: Any) -> None:  # keep the terminal quiet
        pass

    # ---- plumbing ---------------------------------------------------------------------------------

    def reply(self, status: int, body: bytes, content_type: str = "application/json; charset=utf-8") -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        self.wfile.write(body)

    def json(self, data: Any, status: int = 200) -> None:
        self.reply(status, json.dumps(data, ensure_ascii=False).encode("utf-8"))

    def error(self, status: int, message: str) -> None:
        self.json({"error": message}, status)

    def host_ok(self) -> bool:
        """Refuse other host names, so a DNS-rebinding page cannot pose as this origin."""
        return self.headers.get("Host", "") in (f"127.0.0.1:{self.app.port}", f"localhost:{self.app.port}")

    def token_ok(self) -> bool:
        return hmac.compare_digest(self.headers.get("X-Hollow-Token", ""), self.app.token)

    def body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            raise ValueError("Request too large.")
        data = json.loads(self.rfile.read(length) or b"{}")
        if not isinstance(data, dict):
            raise ValueError("Expected a JSON object.")
        return data

    # ---- routes -----------------------------------------------------------------------------------

    def do_GET(self) -> None:
        if not self.host_ok():
            return self.error(403, "Unexpected Host header.")
        if self.path == "/":
            page = PAGE.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(page)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'")
            self.send_header("Referrer-Policy", "no-referrer")
            self.end_headers()
            self.wfile.write(page)
            return
        if not self.path.startswith("/api/"):
            return self.error(404, "Not found.")
        if not self.token_ok():
            return self.error(401, "Missing or wrong token. Open the URL printed in the terminal.")
        try:
            if self.path == "/api/state":
                return self.json(self.app.state())
            if self.path == "/api/options":
                return self.json(self.app.options())
            if self.path == "/api/events":
                return self.events()
        except Exception as error:
            return self.error(500, str(error) or type(error).__name__)
        self.error(404, "Not found.")

    def do_POST(self) -> None:
        if not self.host_ok():
            return self.error(403, "Unexpected Host header.")
        if not self.token_ok():
            return self.error(401, "Missing or wrong token. Open the URL printed in the terminal.")
        try:
            data = self.body()
            if self.path == "/api/send":
                self.app.send(str(data.get("text", "")))
                return self.json({"ok": True}, 202)
            if self.path == "/api/stop":
                return self.json({"stopping": self.app.stop()})
            if self.path == "/api/confirm":
                answered = self.app.hub.answer_confirm(str(data.get("id", "")), bool(data.get("allow")))
                return self.json({"ok": answered}, 200 if answered else 409)
            if self.path == "/api/command":
                self.app.command(str(data.get("action", "")), str(data.get("value", "")))
                return self.json(self.app.state())
        except Busy:
            return self.error(409, "hollow is busy with a turn. Wait for it or press Stop.")
        except (ValueError, RuntimeError) as error:
            return self.error(400, str(error))
        except Exception as error:
            return self.error(500, str(error) or type(error).__name__)
        self.error(404, "Not found.")

    def events(self) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        subscriber = self.app.hub.subscribe()
        try:
            self.wfile.write(b": hello\n\n")
            self.wfile.flush()
            while True:
                try:
                    line = subscriber.get(timeout=KEEPALIVE)
                    chunk = f"data: {line}\n\n"
                except queue.Empty:
                    chunk = ": keepalive\n\n"
                self.wfile.write(chunk.encode("utf-8"))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            self.app.hub.unsubscribe(subscriber)
