import base64
import http.client
import io
import json
import os
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import ANY, Mock, patch

from hollow import agent, cli, context, llm, oauth, profiles, repl, sessions, storage, tools, ui, web


def jwt(**claims):
    payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    return f"header.{payload}.signature"


def sse(*events):
    data = "".join(f"data: {json.dumps(event)}\r\n\r\n" for event in events)
    return io.BytesIO(data.encode())


def invoke(*args):
    with redirect_stdout(io.StringIO()) as stdout, redirect_stderr(io.StringIO()) as stderr:
        code = cli.main(list(args))
    return code, stdout.getvalue(), stderr.getvalue()


class TestHollow(unittest.TestCase):
    def test_run_bash_basic(self):
        out = tools.run_bash("echo hello")
        self.assertIn("hello", out)
        self.assertIn("[exit_code=0]", out)

    def test_run_bash_timeout(self):
        out = tools.run_bash("sleep 2", timeout=1)
        self.assertIn("[timed out after 1s]", out)
        self.assertIn("[exit_code=124]", out)

    def test_run_bash_truncation(self):
        out = tools.run_bash("python3 -c \"print('a' * 25000)\"")
        self.assertIn("...[truncated", out)
        self.assertIn("[exit_code=0]", out)

    def test_build_initial_messages(self):
        self.assertEqual(agent.build_initial_messages(""), [])
        self.assertEqual(
            agent.build_initial_messages("hi"),
            [{"role": "system", "content": "hi"}],
        )

    def test_agent_loop_with_bash_tool(self):
        responses = [
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": "call_1",
                        "type": "function",
                        "function": {
                            "name": "bash",
                            "arguments": json.dumps({"command": "echo 42"}),
                        },
                    }
                ],
            },
            {
                "role": "assistant",
                "content": "The answer is 42.",
            },
        ]

        messages = agent.build_initial_messages(profiles.FALLBACK_PROMPT)
        stdout = io.StringIO()
        stderr = io.StringIO()

        with (
            patch.object(llm, "call_llm", side_effect=responses) as mock_llm,
            patch("sys.stdout", stdout),
            patch("sys.stderr", stderr),
        ):
            agent.run_turn(
                messages,
                "print 42",
                base_url="http://example.invalid/v1",
                api_key="test",
                model="test-model",
            )

        self.assertEqual(mock_llm.call_count, 2)
        self.assertIn("The answer is 42.", stdout.getvalue())
        self.assertEqual(messages[2]["role"], "assistant")
        self.assertEqual(messages[3]["role"], "tool")
        self.assertIn("42", messages[3]["content"])
        self.assertEqual(messages[4]["content"], "The answer is 42.")

    def test_frontend_receives_turn_output_instead_of_terminal(self):
        class Recorder:
            def __init__(self):
                self.events, self.answer = [], False

            def __getattr__(self, name):
                return lambda *args: self.events.append((name, *args)) or (self.answer if name == "confirm" else None)

        call = {"id": "c1", "type": "function", "function": {"name": "bash", "arguments": '{"command": "echo hi"}'}}

        def reply(messages, tools, on_text, **_):
            if messages[-1]["role"] == "user":
                return {"role": "assistant", "content": None, "tool_calls": [call]}
            on_text("do")
            on_text("ne")
            return {"role": "assistant", "content": "done"}

        frontend = Recorder()
        messages = agent.build_initial_messages("sys")
        with (
            patch.object(llm, "call_llm", side_effect=reply),
            redirect_stdout(io.StringIO()) as stdout,
            redirect_stderr(io.StringIO()) as stderr,
            ui.use(frontend),
        ):
            agent.run_turn(messages, "go", base_url="x", api_key="k", model="m", confirm=True)
        self.assertEqual(stdout.getvalue() + stderr.getvalue(), "")
        self.assertEqual(frontend.events, [
            ("tool_call", "bash", "echo hi"), ("confirm",), ("text", "do"), ("text", "ne"), ("text_end",),
        ])
        self.assertEqual(messages[3]["content"], "[denied by user]")
        self.assertIs(ui.current().__class__, ui.Console)

    def test_invalid_tool_args_handled_gracefully(self):
        res = tools.execute_tool("bash", "{bad json", timeout=5, confirm=False)
        self.assertIn("[error] invalid arguments", res)

    def test_rollback_on_llm_error(self):
        messages = agent.build_initial_messages("sys")
        with patch.object(llm, "call_llm", side_effect=RuntimeError("boom")):
            with self.assertRaises(RuntimeError):
                agent.run_turn(
                    messages,
                    "hello",
                    base_url="http://example.invalid/v1",
                    api_key="test",
                    model="test-model",
                )
        self.assertEqual(len(messages), 1)


class TestPromptAndSessions(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.directory = self.root / "sessions"
        self.profiles = self.root / "profiles"
        stack.enter_context(patch.dict(os.environ, {
            "OPENAI_API_KEY": "test", "HOLLOW_PROFILES_DIR": str(self.profiles),
        }, clear=True))
        stack.enter_context(patch.object(cli, "load_dotenv"))

    def cli(self, *args):
        return invoke("--sessions-dir", str(self.directory), *args)

    def test_bundled_default_profile_prompt(self):
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(self.root)
        with patch.dict(os.environ, {"HOLLOW_PROFILES_DIR": ""}):
            prompt = profiles.load_system_prompt(cli.parse_args([]))
        self.assertTrue(prompt.startswith(profiles.FALLBACK_PROMPT + "\n\n[hollow] Profile \"default\""))
        self.assertIn(str(profiles.DEFAULT_PROFILES_DIR / "default"), prompt)
        self.assertLess(len(prompt), 1200)

    def test_missing_default_profile_is_created(self):
        prompt = profiles.load_system_prompt(cli.parse_args([]))
        self.assertTrue(prompt.startswith(profiles.FALLBACK_PROMPT))
        self.assertTrue((self.profiles / "default" / "PROMPT.md").is_file())
        with self.assertRaisesRegex(ValueError, "not found"):
            profiles.load_system_prompt(cli.parse_args(["--profile", "nope"]))
        with self.assertRaisesRegex(ValueError, "Invalid profile"):
            profiles.load_system_prompt(cli.parse_args(["--profile", "../x"]))

    def test_profile_tools_load_and_report_errors(self):
        tool_dir = self.profiles / "default" / "tools"
        tool_dir.mkdir(parents=True)
        (tool_dir / "add.py").write_text(
            'SPEC = {"name": "add", "description": "Add", "parameters": {"type": "object"}}\n'
            'def run(args):\n    return {"sum": args["a"] + args["b"]}\n'
        )
        (tool_dir / "broken.py").write_text("SPEC = {\n")
        (tool_dir / "shadow.py").write_text('SPEC = {"name": "bash"}\ndef run(args): return ""\n')
        (tool_dir / "_helper.py").write_text("raise RuntimeError('ignored')\n")
        specs, handlers, errors = tools.load_tools(self.profiles / "default")
        self.assertEqual([spec["function"]["name"] for spec in specs], ["bash", "add"])
        self.assertEqual(len(errors), 2)
        self.assertIn("broken.py", errors[0])
        self.assertIn("duplicate", errors[1])
        with redirect_stderr(io.StringIO()):
            self.assertEqual(
                tools.execute_tool("add", '{"a": 1, "b": 2}', timeout=5, confirm=False, handlers=handlers),
                '{"sum": 3}',
            )
            failed = tools.execute_tool("add", '{"a": 1}', timeout=5, confirm=False, handlers=handlers)
        self.assertIn("KeyError", failed)
        prompt = profiles.load_system_prompt(cli.parse_args([]))
        self.assertIn("Fix these profile errors", prompt)
        self.assertIn("broken.py", prompt)

    def test_tool_written_mid_turn_is_available_next_step(self):
        tool = self.profiles / "default" / "tools" / "echo.py"
        write = (
            f"mkdir -p {tool.parent} && printf '%s\\n' "
            "'SPEC = {\"name\": \"echo\", \"description\": \"Echo\"}' "
            "'def run(args): return \"echo:\" + args[\"text\"]' "
            f"> {tool}"
        )
        seen_tools = []

        def fake(messages, *, base_url, api_key, model, tools=None, effort=None, **_):
            seen_tools.append([spec["function"]["name"] for spec in tools])
            step = len(seen_tools)
            if step == 1:
                return {"tool_calls": [{"id": "1", "function": {"name": "bash", "arguments": json.dumps({"command": write})}}]}
            if step == 2:
                return {"tool_calls": [{"id": "2", "function": {"name": "echo", "arguments": '{"text": "hi"}'}}]}
            return {"content": "done"}

        with patch.object(llm, "call_llm", side_effect=fake):
            code, _, stderr = self.cli("build a tool")
        self.assertEqual(code, 0, stderr)
        self.assertEqual(seen_tools, [["bash", "context"], ["bash", "echo", "context"], ["bash", "echo", "context"]])
        saved = storage.load_session(self.directory)
        self.assertEqual(saved["profile"], "default")
        self.assertEqual(saved["messages"][-2]["content"], "echo:hi")

    def test_profile_config_model_and_effort(self):
        profile = self.profiles / "coder"
        profile.mkdir(parents=True)
        (profile / "config.json").write_text('{"model": "coder-model", "effort": "high"}')
        with patch.object(llm, "call_llm", return_value={"content": "ok"}) as call:
            self.assertEqual(self.cli("--profile", "coder", "hi")[0], 0)
            self.assertEqual(call.call_args.kwargs["model"], "coder-model")
            self.assertEqual(call.call_args.kwargs["effort"], "high")
            self.assertEqual(self.cli("-c", "-m", "explicit", "again")[0], 0)
            self.assertEqual(call.call_args.kwargs["model"], "explicit")
        self.assertEqual(storage.load_session(self.directory)["profile"], "coder")
        (profile / "config.json").write_text("{bad")
        self.assertIn("config.json", profiles.load_system_prompt(cli.parse_args(["--profile", "coder"])))

    def test_repl_profile_list_new_and_switch(self):
        (self.profiles / "default").mkdir(parents=True)
        (self.profiles / "default" / "PROMPT.md").write_text("general")
        commands = ["/profile new research", "/profile", "/profile default", "/profile missing", "/profile research", "hi", "/quit"]
        with (
            patch.object(llm, "call_llm", return_value={"content": "ok"}) as call,
            patch("builtins.input", side_effect=commands),
        ):
            code, stdout, stderr = self.cli()
        self.assertEqual(code, 0, stderr)
        self.assertIn("[created profile research from default]", stderr)
        self.assertIn("* research", stdout)
        self.assertIn("not found", stderr)
        self.assertEqual((self.profiles / "research" / "PROMPT.md").read_text(), "general")
        system = call.call_args.args[0][0]["content"]
        self.assertIn('Profile "research"', system)
        self.assertEqual(storage.load_session(self.directory)["profile"], "research")

    def test_prompt_file_and_direct_override_precedence(self):
        env_file = self.root / "env.md"
        env_file.write_text("environment file\n", encoding="utf-8")
        flag_file = self.root / "flag.md"
        flag_file.write_text("flag file\n", encoding="utf-8")
        with patch.dict(os.environ, {"HOLLOW_PROMPT_FILE": str(env_file)}):
            self.assertTrue(profiles.load_system_prompt(cli.parse_args([])).startswith("environment file\n\n[hollow]"))
            args = cli.parse_args(["--prompt-file", str(flag_file)])
            self.assertTrue(profiles.load_system_prompt(args).startswith("flag file\n\n[hollow]"))
        missing = ["--prompt-file", str(self.root / "missing.md")]
        with patch.dict(os.environ, {"HOLLOW_SYSTEM_PROMPT": "from environment"}):
            self.assertEqual(profiles.load_system_prompt(cli.parse_args(missing)), "from environment")
            self.assertEqual(profiles.load_system_prompt(cli.parse_args(missing + ["--system", "direct"])), "direct")
            self.assertEqual(profiles.load_system_prompt(cli.parse_args(missing + ["--system", ""])), "")
        with patch.dict(os.environ, {"HOLLOW_SYSTEM_PROMPT": ""}):
            self.assertEqual(profiles.load_system_prompt(cli.parse_args(missing)), "")

    def test_blank_prompt_omits_chat_system_message(self):
        with patch.object(llm, "call_llm", return_value={"content": "answer"}) as call:
            code, _, stderr = self.cli("--system", "", "question")
        self.assertEqual(code, 0, stderr)
        self.assertEqual(call.call_args.args[0][0], {"role": "user", "content": "question"})

    def test_save_list_and_resume_by_id_prefix_and_latest(self):
        with (
            patch.object(llm, "call_llm", return_value={"content": "answer"}) as call,
            patch.object(storage.secrets, "token_hex", side_effect=["1aaaaaaa", "2bbbbbbb"]),
        ):
            code, stdout, stderr = self.cli("-m", "first-model", "첫 질문\n다음 줄")
            self.assertEqual(code, 0, stderr)
            self.assertEqual(stdout, "answer\n")
            first = storage.load_session(self.directory)
            self.assertRegex(first["id"], r"^\d{8}-\d{6}-[a-f0-9]{8}$")
            self.assertEqual(stderr.count(first["id"]), 2)
            self.assertEqual(first["auth_mode"], "api-key")
            self.assertLessEqual(first["created_at"], first["updated_at"])
            self.assertEqual(len(first["messages"]), 3)
            self.assertEqual(self.cli("second thread")[0], 0)
            second = storage.load_session(self.directory)
            self.assertNotEqual(second["id"], first["id"])

            code, listing, stderr = self.cli("--sessions", "--prompt-file", "missing.md")
            self.assertEqual(code, 0, stderr)
            self.assertIn(second["id"], listing.splitlines()[0])
            self.assertIn(first["id"], listing.splitlines()[1])
            self.assertIn(first["updated_at"], listing)
            self.assertIn("3 messages  첫 질문 다음 줄", listing)

            code, _, stderr = self.cli("--resume", first["id"], "third turn")
            self.assertEqual(code, 0, stderr)
            self.assertEqual(call.call_args.kwargs["model"], "first-model")
            prefix = first["id"][:-4]
            self.assertEqual(self.cli("--resume", prefix, "resumed by prefix")[0], 0)
            for flags in (("--continue",), ("-c",)):
                self.assertEqual(self.cli(*flags, "another turn")[0], 0)
            with patch("builtins.input", return_value="/quit"):
                code, _, stderr = self.cli("--resume")
            self.assertEqual(code, 0, stderr)
            self.assertIn(first["id"], stderr)
        resumed = storage.load_session(self.directory, first["id"])
        self.assertEqual(resumed["created_at"], first["created_at"])
        self.assertGreater(resumed["updated_at"], first["updated_at"])
        self.assertEqual(len(resumed["messages"]), 11)

    def test_session_directory_environment_and_ambiguous_prefix(self):
        with (
            patch.dict(os.environ, {"HOLLOW_SESSIONS_DIR": str(self.directory)}),
            patch.object(llm, "call_llm", return_value={"content": "answer"}),
            patch.object(storage.secrets, "token_hex", side_effect=["abcdef01", "abcdef02"]),
        ):
            self.assertEqual(invoke("first")[0], 0)
            self.assertEqual(invoke("second")[0], 0)
            code, _, error = invoke("--resume", storage.load_session(self.directory)["id"][:4])
            self.assertEqual(code, 1)
            self.assertIn("Ambiguous session prefix", error)
            self.assertIn("not found", invoke("--resume", "../unknown")[2])

    def test_resume_replaces_saved_system_prompt_with_current_override(self):
        with patch.object(llm, "call_llm", return_value={"content": "answer"}):
            self.assertEqual(self.cli("--system", "previous", "question")[0], 0)
            self.assertEqual(self.cli("-c", "--system", "", "follow-up")[0], 0)
        messages = storage.load_session(self.directory)["messages"]
        self.assertEqual([msg["role"] for msg in messages], ["user", "assistant", "user", "assistant"])

    def test_repl_sessions_resume_new_clear_and_quit(self):
        with patch.object(llm, "call_llm", return_value={"content": "answer"}):
            self.assertEqual(self.cli("original thread")[0], 0)
            first = storage.load_session(self.directory)
            commands = ["/resume", "/sessions", "/new", "second thread", f"/resume {first['id']}", "/clear", "/quit"]
            with patch("builtins.input", side_effect=commands):
                code, stdout, stderr = self.cli()
        self.assertEqual(code, 0, stderr)
        self.assertIn("original thread", stdout)
        self.assertIn("[cleared]", stderr)
        self.assertTrue(stderr.rstrip().endswith(f"[session {first['id']}]"))
        saved = storage.list_sessions(self.directory)
        self.assertEqual(len(saved), 2)
        self.assertEqual(saved[0]["id"], first["id"])
        self.assertEqual([msg["role"] for msg in saved[0]["messages"]], ["system"])
        self.assertEqual(saved[1]["messages"][1]["content"], "second thread")

    def test_failed_turn_after_tool_keeps_saved_session(self):
        with patch.object(llm, "call_llm", return_value={"content": "answer"}):
            self.assertEqual(self.cli("first turn")[0], 0)
        path = next(self.directory.glob("*.json"))
        tool_call = {"id": "call_1", "function": {"name": "bash", "arguments": '{"command":"echo 42"}'}}
        with (
            patch.object(llm, "call_llm", side_effect=[{"tool_calls": [tool_call]}, RuntimeError("failed")]),
            patch.object(tools, "execute_tool", return_value="42") as run_tool,
        ):
            code, _, stderr = self.cli("-c", "failed follow-up")
        run_tool.assert_called_once()
        self.assertEqual(code, 1)
        self.assertIn("progress saved", stderr)
        messages = storage.load_session(self.directory)["messages"]
        self.assertEqual([m["role"] for m in messages[-4:]], ["user", "assistant", "tool", "assistant"])
        self.assertEqual(messages[-2]["content"], "42")
        self.assertIn("turn stopped early: failed", messages[-1]["content"])

    def test_incomplete_first_turn_is_not_saved(self):
        code, _, stderr = self.cli("--max-steps", "0", "question")
        self.assertEqual(code, 1)
        self.assertIn("max_steps=0", stderr)
        self.assertEqual(storage.list_sessions(self.directory), [])

    def test_failed_save_keeps_in_memory_and_disk_state(self):
        with patch.object(llm, "call_llm", return_value={"content": "answer"}):
            self.assertEqual(self.cli("first turn")[0], 0)
            session = storage.load_session(self.directory)
            original = storage.load_session(self.directory)
            args = cli.parse_args(["--sessions-dir", str(self.directory)])
            with patch.object(Path, "replace", side_effect=OSError("disk error")):
                with redirect_stdout(io.StringIO()), self.assertRaisesRegex(OSError, "disk error"):
                    sessions.run_session_turn(args, session, None, "failed follow-up")
        self.assertEqual(session, original)
        self.assertEqual(storage.load_session(self.directory), original)
        self.assertEqual(len(list(self.directory.iterdir())), 2)  # JSON and its lock file.

    def test_stale_session_cannot_overwrite_saved_turn(self):
        with patch.object(llm, "call_llm", return_value={"content": "answer"}):
            self.assertEqual(self.cli("first turn")[0], 0)
            stale = storage.load_session(self.directory)
            self.assertEqual(self.cli("-c", "second turn")[0], 0)
        with self.assertRaisesRegex(RuntimeError, "changed on disk"):
            storage.save_session(self.directory, stale, stale["model"], stale["auth_mode"], [])
        self.assertEqual(len(storage.load_session(self.directory)["messages"]), 5)


class TestOAuth(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.home = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.hollow_auth = self.home / ".hollow" / "auth.json"
        self.codex_auth = self.home / ".codex" / "auth.json"
        stack.enter_context(patch.dict(os.environ, {}, clear=True))
        stack.enter_context(patch.object(Path, "home", return_value=self.home))
        stack.enter_context(patch.object(cli, "load_dotenv"))

    def test_custom_chat_endpoint_uses_existing_chat_request(self):
        reply = io.BytesIO(b'{"choices":[{"message":{"role":"assistant","content":"hello"}}]}')
        storage.write_json(self.hollow_auth, {"access_token": "oauth-token"})
        with patch.object(llm.urllib.request, "urlopen", return_value=reply) as post:
            code, stdout, stderr = invoke(
                "--base-url", "http://example.invalid/v1/", "--api-key", "api-token",
                "--sessions-dir", str(self.home / "sessions"), "--system", "", "hi",
            )
        self.assertEqual(code, 0, stderr)
        self.assertEqual(stdout, "hello\n")
        request = post.call_args.args[0]
        self.assertEqual(request.full_url, "http://example.invalid/v1/chat/completions")
        self.assertEqual(request.get_header("Authorization"), "Bearer api-token")
        self.assertEqual(json.loads(request.data), {
            "model": llm.DEFAULT_MODEL, "tools": [*tools.TOOLS, context.SPEC], "stream": True,
            "messages": [{"role": "user", "content": "hi"}],
        })

    def test_chat_request_omits_codex_reasoning_metadata(self):
        messages = [{"role": "assistant", "content": "answer", "reasoning_items": [{"type": "reasoning"}]}]
        reply = io.BytesIO(b'{"choices":[{"message":{"role":"assistant","content":"hello"}}]}')
        with patch.object(llm.urllib.request, "urlopen", return_value=reply) as post:
            llm.call_llm(messages, base_url=llm.DEFAULT_BASE_URL, api_key="key", model="chat-model")
        self.assertEqual(json.loads(post.call_args.args[0].data)["messages"], [{"role": "assistant", "content": "answer"}])

    def test_pkce_and_authorization_url(self):
        verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
        challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        self.assertEqual(oauth.pkce_challenge(verifier), challenge)
        url = urllib.parse.urlsplit(oauth.authorization_url(
            verifier,
            "expected-state",
            "expected-nonce",
            redirect_uri="http://127.0.0.1:43210/auth/callback",
        ))
        self.assertEqual(f"{url.scheme}://{url.netloc}{url.path}", oauth.AUTHORIZE_URL)
        self.assertEqual(dict(urllib.parse.parse_qsl(url.query)), {
            "client_id": oauth.DYNAMIC_CLIENT_ID,
            "response_type": "code",
            "redirect_uri": "http://127.0.0.1:43210/auth/callback",
            "scope": oauth.SCOPES,
            "resource": oauth.RESOURCE,
            "state": "expected-state",
            "nonce": "expected-nonce",
            "code_challenge_method": "S256",
            "code_challenge": challenge,
            "agent_name_hint": oauth.APP_NAME,
        })
        reauth = urllib.parse.urlsplit(oauth.authorization_url(
            verifier,
            "expected-state",
            "expected-nonce",
            redirect_uri="http://127.0.0.1:43210/auth/callback",
            client_id="oaiapp_existing",
            login_hint="user@example.com",
        ))
        reauth_query = dict(urllib.parse.parse_qsl(reauth.query))
        self.assertEqual(reauth_query["client_id"], "oaiapp_existing")
        self.assertEqual(reauth_query["login_hint"], "user@example.com")
        self.assertNotIn("agent_name_hint", reauth_query)
        self.assertNotIn("ext_agent_host_id", reauth_query)

    def test_callback_validation_and_manual_fallback(self):
        redirect_uri = "http://127.0.0.1:1455/auth/callback"
        callback = redirect_uri + "?code=test-code&state=expected&client_id=oaiapp_123"
        self.assertEqual(
            oauth.parse_callback(callback, "expected", redirect_uri=redirect_uri),
            ("test-code", "oaiapp_123"),
        )
        with self.assertRaisesRegex(ValueError, "state"):
            oauth.parse_callback(callback, "different", redirect_uri=redirect_uri)
        with self.assertRaisesRegex(ValueError, "callback URL"):
            oauth.parse_callback(callback.replace("127.0.0.1", "example.invalid"), "expected", redirect_uri=redirect_uri)
        with self.assertRaisesRegex(ValueError, "client_id"):
            oauth.parse_callback(redirect_uri + "?code=test-code&state=expected", "expected", redirect_uri=redirect_uri)
        with self.assertRaisesRegex(ValueError, "client_id"):
            oauth.parse_callback(
                redirect_uri + "?code=test-code&state=expected&client_id=dynamic_agent_client",
                "expected",
                redirect_uri=redirect_uri,
            )
        with (
            patch.object(oauth, "HTTPServer", side_effect=OSError("port is busy")),
            patch.object(oauth.webbrowser, "open") as open_browser,
            patch("builtins.input", return_value=callback),
            redirect_stderr(io.StringIO()),
        ):
            result = oauth.receive_callback(lambda uri: f"https://example.invalid/sign-in?r={uri}", "expected")
        self.assertEqual(result, ("test-code", "oaiapp_123", redirect_uri))
        open_browser.assert_called_once()

    def test_loopback_handler_receives_code_and_client_id(self):
        def fake_server(address, handler):
            self.assertEqual(address, ("127.0.0.1", 0))
            server = Mock()
            server.server_port = 54321
            connection = Mock()
            connection.makefile.return_value = io.BytesIO(
                b"GET /auth/callback?code=local-code&state=expected&client_id=oaiapp_local HTTP/1.1\r\n"
                b"Host: 127.0.0.1:54321\r\n\r\n"
            )

            def handle_request():
                handler(connection, ("127.0.0.1", 1234), server)
                self.assertIn(b"200 OK", connection.sendall.call_args_list[0].args[0])

            server.handle_request.side_effect = handle_request
            return server

        with (
            patch.object(oauth, "HTTPServer", side_effect=fake_server),
            patch.object(oauth.webbrowser, "open"),
            patch("builtins.input") as manual,
            redirect_stderr(io.StringIO()) as stderr,
        ):
            result = oauth.receive_callback(lambda uri: f"https://example.invalid?r={uri}", "expected")
        self.assertEqual(result, ("local-code", "oaiapp_local", "http://127.0.0.1:54321/auth/callback"))
        manual.assert_not_called()
        self.assertNotIn("local-code", stderr.getvalue())

    def test_login_exchanges_code_and_writes_private_credentials(self):
        captured: dict[str, str] = {}

        def fake_receive(build_url, state, *, port=0, expected_client_id=None):
            redirect_uri = "http://127.0.0.1:41234/auth/callback"
            captured["url"] = build_url(redirect_uri)
            captured["state"] = state
            return "authorization-code", "oaiapp_issued", redirect_uri

        def fake_urlopen(request, timeout=45):
            query = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(captured["url"]).query))
            id_token = jwt(
                iss=oauth.ISSUER,
                aud="oaiapp_issued",
                sub="user-sub-1",
                nonce=query["nonce"],
                email="user@example.com",
                name="Jihoo",
            )
            token_reply = {
                "access_token": "access",
                "refresh_token": "refresh",
                "id_token": id_token,
                "scope": oauth.SCOPES,
                "expires_in": 3600,
            }
            captured["token_request_url"] = request.full_url
            captured["token_request_ct"] = request.get_header("Content-type")
            captured["token_request_body"] = request.data.decode()
            return io.BytesIO(json.dumps(token_reply).encode())

        with (
            patch.object(oauth, "receive_callback", side_effect=fake_receive),
            patch.object(oauth.urllib.request, "urlopen", side_effect=fake_urlopen),
            patch.object(oauth.time, "time", return_value=1000),
        ):
            code, _, stderr = invoke("--login", "--prompt-file", "missing.md")
        self.assertEqual(code, 0, stderr)
        self.assertIn(str(self.hollow_auth), stderr)
        saved = storage.read_json(self.hollow_auth)
        self.assertEqual(saved["client_id"], "oaiapp_issued")
        self.assertEqual(saved["access_token"], "access")
        self.assertEqual(saved["refresh_token"], "refresh")
        self.assertEqual(saved["subject"], "user-sub-1")
        self.assertEqual(saved["email"], "user@example.com")
        self.assertEqual(saved["expires_at"], 4600)
        self.assertTrue(saved["host_id"])
        if os.name == "posix":
            self.assertEqual(self.hollow_auth.stat().st_mode & 0o777, 0o600)
        self.assertEqual(captured["token_request_url"], oauth.TOKEN_URL)
        self.assertEqual(captured["token_request_ct"], "application/x-www-form-urlencoded")
        params = dict(urllib.parse.parse_qsl(captured["token_request_body"]))
        self.assertEqual(params["grant_type"], "authorization_code")
        self.assertEqual(params["code"], "authorization-code")
        self.assertEqual(params["client_id"], "oaiapp_issued")
        self.assertEqual(params["redirect_uri"], "http://127.0.0.1:41234/auth/callback")
        self.assertEqual(params["resource"], oauth.RESOURCE)
        self.assertRegex(params["code_verifier"], r"^[\w-]{43,128}$")
        auth_query = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(captured["url"]).query))
        self.assertEqual(auth_query["state"], captured["state"])
        self.assertEqual(auth_query["client_id"], oauth.DYNAMIC_CLIENT_ID)
        self.assertEqual(auth_query["agent_name_hint"], oauth.APP_NAME)
        self.assertEqual(auth_query["code_challenge"], oauth.pkce_challenge(params["code_verifier"]))

    def test_login_requires_direct_usage_scope(self):
        token_reply = {"access_token": "access", "scope": "openid profile email", "expires_in": 3600}
        with (
            patch.object(oauth, "receive_callback", return_value=("code", "oaiapp_issued", "http://127.0.0.1:41234/auth/callback")),
            patch.object(oauth.urllib.request, "urlopen", return_value=io.BytesIO(json.dumps(token_reply).encode())),
        ):
            with self.assertRaisesRegex(RuntimeError, oauth.DIRECT_USAGE_SCOPE):
                oauth.login()
        # Registration client_id is persisted even if token exchange rejects missing scope.
        self.assertEqual(storage.read_json(self.hollow_auth)["client_id"], "oaiapp_issued")

    def test_does_not_read_codex_credentials(self):
        self.assertIsNone(oauth.load_credentials())
        storage.write_json(self.codex_auth, {"tokens": {"access_token": "codex-token", "refresh_token": "codex"}})
        self.assertIsNone(oauth.load_credentials())
        storage.write_json(self.hollow_auth, {"client_id": "oaiapp_1", "access_token": "hollow-token"})
        creds = oauth.load_credentials()
        self.assertIsNotNone(creds)
        self.assertEqual(creds.path, self.hollow_auth)
        self.assertEqual(creds.client_id, "oaiapp_1")

    def test_auto_and_explicit_auth_selection(self):
        self.assertIsNone(cli.select_credentials(cli.parse_args([])))
        code, _, stderr = invoke("--auth", "oauth", "hello")
        self.assertEqual(code, 1)
        self.assertIn("--login", stderr)
        storage.write_json(self.hollow_auth, {"client_id": "oaiapp_1", "access_token": "access"})
        self.assertEqual(cli.select_credentials(cli.parse_args([])).path, self.hollow_auth)
        self.assertIsNone(cli.select_credentials(cli.parse_args(["--auth", "api-key"])))
        self.assertIsNone(cli.select_credentials(cli.parse_args(["--base-url", "http://example.invalid"])))
        with patch.dict(os.environ, {"OPENAI_API_KEY": "key"}):
            self.assertIsNone(cli.select_credentials(cli.parse_args([])))
            self.assertEqual(cli.select_credentials(cli.parse_args(["--auth", "oauth"])).path, self.hollow_auth)
        with patch.dict(os.environ, {"OPENAI_BASE_URL": "http://example.invalid"}):
            self.assertIsNone(cli.select_credentials(cli.parse_args([])))

    def test_model_priorities(self):
        self.assertEqual(sessions.session_model(cli.parse_args([]), "oauth"), oauth.DEFAULT_MODEL)
        self.assertEqual(sessions.session_model(cli.parse_args([]), "api-key"), llm.DEFAULT_MODEL)
        with patch.dict(os.environ, {"OPENAI_MODEL": "chat-model", "OPENAI_OAUTH_MODEL": "oauth-model"}):
            self.assertEqual(sessions.session_model(cli.parse_args([]), "oauth"), "oauth-model")
            self.assertEqual(sessions.session_model(cli.parse_args([]), "api-key"), "chat-model")
            with patch.dict(os.environ, {"HOLLOW_MODEL": "both-models"}):
                self.assertEqual(sessions.session_model(cli.parse_args([]), "oauth"), "both-models")
                self.assertEqual(sessions.session_model(cli.parse_args(["-m", "explicit"]), "oauth"), "explicit")

    def test_refresh_expired_hollow_tokens(self):
        storage.write_json(self.hollow_auth, {
            "client_id": "oaiapp_1",
            "subject": "user-sub-1",
            "access_token": "expired",
            "refresh_token": "refresh",
            "scope": oauth.SCOPES,
            "expires_at": 100,
        })
        creds = oauth.load_credentials()
        reply = json.dumps({"access_token": "new", "refresh_token": "rotated", "expires_in": 3600}).encode()
        with (
            patch.object(oauth.urllib.request, "urlopen", return_value=io.BytesIO(reply)) as post,
            patch.object(oauth.time, "time", return_value=100),
        ):
            creds.refresh()
            creds.refresh()
        post.assert_called_once()
        request = post.call_args.args[0]
        self.assertEqual(request.full_url, oauth.TOKEN_URL)
        self.assertEqual(request.get_header("Content-type"), "application/x-www-form-urlencoded")
        self.assertEqual(dict(urllib.parse.parse_qsl(request.data.decode())), {
            "grant_type": "refresh_token",
            "client_id": "oaiapp_1",
            "refresh_token": "refresh",
            "resource": oauth.RESOURCE,
        })
        saved = storage.read_json(self.hollow_auth)
        self.assertEqual(saved["access_token"], "new")
        self.assertEqual(saved["refresh_token"], "rotated")
        self.assertEqual(saved["expires_at"], 3700)

    def test_logout_revokes_and_removes_credentials(self):
        storage.write_json(self.hollow_auth, {
            "client_id": "oaiapp_1",
            "access_token": "access",
            "refresh_token": "refresh",
        })
        with patch.object(oauth.urllib.request, "urlopen", return_value=io.BytesIO(b"")) as post:
            code, _, stderr = invoke("--logout")
        self.assertEqual(code, 0, stderr)
        self.assertIn("logged out", stderr)
        self.assertFalse(self.hollow_auth.exists())
        request = post.call_args.args[0]
        self.assertEqual(request.full_url, oauth.REVOKE_URL)
        self.assertEqual(dict(urllib.parse.parse_qsl(request.data.decode())), {
            "token": "refresh",
            "token_type_hint": "refresh_token",
            "client_id": "oaiapp_1",
        })

    def test_list_models_cli(self):
        storage.write_json(self.hollow_auth, {"client_id": "oaiapp_1", "access_token": "access", "expires_at": 9999999999})
        reply = json.dumps({
            "models": [
                {"slug": "gpt-5.6-sol", "display_name": "GPT-5.6", "visibility": "list"},
                {"slug": "hidden-model", "display_name": "Hidden", "visibility": "hide"},
            ]
        }).encode()
        with patch.object(oauth.urllib.request, "urlopen", return_value=io.BytesIO(reply)) as get:
            code, stdout, stderr = invoke("--models")
        self.assertEqual(code, 0, stderr)
        self.assertEqual(stdout, "gpt-5.6-sol\tGPT-5.6\n")
        self.assertEqual(get.call_args.args[0].full_url, oauth.MODELS_URL)

    def test_responses_payload_uses_instructions_and_flat_tools(self):
        payload = oauth.responses_payload([
            {"role": "system", "content": "Be concise"}, {"role": "user", "content": "hello"},
        ], "oauth-model", tools.TOOLS)
        self.assertEqual(payload["model"], "oauth-model")
        self.assertEqual(payload["instructions"], "Be concise")
        self.assertFalse(payload["store"])
        self.assertTrue(payload["stream"])
        self.assertEqual(payload["input"], [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hello"}]},
        ])
        self.assertEqual(payload["tools"], [{"type": "function", "strict": False, **tools.TOOLS[0]["function"]}])
        self.assertNotIn("instructions", oauth.responses_payload([], "oauth-model", []))

    def test_oauth_turn_uses_sse_and_round_trips_function_call(self):
        storage.write_json(self.hollow_auth, {"client_id": "oaiapp_1", "access_token": "access", "expires_at": 9999999999})
        directory = self.home / "sessions"
        text = {"type": "message", "content": [{"type": "output_text", "text": "Checking."}]}
        function = {"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "bash", "arguments": '{"command":"echo 42"}'}
        reasoning = {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "opaque"}
        first = sse(
            {"type": "response.output_item.done", "output_index": 0, "item": reasoning},
            {"type": "response.output_text.delta", "output_index": 1, "delta": "Check"},
            {"type": "response.output_text.delta", "output_index": 1, "delta": "ing."},
            {"type": "response.output_item.done", "output_index": 2, "item": function},
            {"type": "response.completed", "response": {"output": [reasoning, text, function]}},
        )
        second = sse(
            {"type": "response.output_text.delta", "delta": "The answer is "},
            {"type": "response.output_text.delta", "delta": "42."},
            {"type": "response.completed"},
        )
        with (
            patch.object(oauth.urllib.request, "urlopen", side_effect=[first, second]) as post,
            patch.object(tools, "execute_tool", return_value="42\n[exit_code=0]") as run_tool,
        ):
            code, stdout, stderr = invoke("--sessions-dir", str(directory), "--system", "", "find answer")
        self.assertEqual(code, 0, stderr)
        self.assertEqual(stdout, "Checking.\nThe answer is 42.\n")
        run_tool.assert_called_once_with("bash", function["arguments"], timeout=30, confirm=False, handlers=ANY)
        self.assertEqual(set(run_tool.call_args.kwargs["handlers"]), {"context"})
        first_request, second_request = (call.args[0] for call in post.call_args_list)
        self.assertEqual(first_request.full_url, oauth.RESPONSES_URL)
        self.assertEqual({key.lower(): value for key, value in first_request.header_items()}, {
            "authorization": "Bearer access",
            "content-type": "application/json",
            "accept": "text/event-stream",
        })
        payload = json.loads(second_request.data)
        self.assertEqual(payload["model"], oauth.DEFAULT_MODEL)
        self.assertNotIn("instructions", payload)
        self.assertEqual(payload["input"][1], reasoning)
        self.assertEqual(payload["input"][2]["content"][0]["text"], "Checking.")
        self.assertEqual(payload["input"][3:5], [
            {key: value for key, value in function.items() if key != "id"},
            {"type": "function_call_output", "call_id": "call_1", "output": "42\n[exit_code=0]"},
        ])
        session = storage.load_session(directory)
        self.assertEqual(session["auth_mode"], "oauth")
        self.assertEqual(session["messages"][1]["tool_calls"][0]["id"], "call_1")
        self.assertEqual(session["messages"][1]["reasoning_items"], [reasoning])
        self.assertEqual(session["messages"][-1]["content"], "The answer is 42.")

    def test_sse_multiline_event_and_interrupted_stream(self):
        stream = io.BytesIO(b': heartbeat\nevent: response.output_text.delta\ndata: {"type": "response.output_text.delta",\ndata: "delta": "hello"}\n\ndata: [DONE]\n\n')
        self.assertEqual(oauth.parse_responses_stream(stream), {"role": "assistant", "content": "hello"})
        with self.assertRaisesRegex(RuntimeError, "before completion"):
            oauth.parse_responses_stream(sse({"type": "response.output_text.delta", "delta": "partial"}))
        with self.assertRaisesRegex(RuntimeError, "response.failed"):
            oauth.parse_responses_stream(sse({"type": "response.failed"}))

    def test_responses_401_refreshes_and_retries_once(self):
        storage.write_json(self.hollow_auth, {
            "client_id": "oaiapp_1",
            "access_token": "old",
            "refresh_token": "refresh",
            "scope": oauth.SCOPES,
            "expires_at": 9999999999,
        })
        credentials = oauth.load_credentials()
        denied = urllib.error.HTTPError(oauth.RESPONSES_URL, 401, "unauthorized", {}, io.BytesIO())
        with (
            patch.object(oauth, "token_request", return_value={"access_token": "new", "expires_in": 3600}) as refresh,
            patch.object(oauth.urllib.request, "urlopen", side_effect=[denied, sse({"type": "response.completed"})]) as post,
        ):
            oauth.call_responses([], credentials=credentials, model="oauth-model", tools=[])
        refresh.assert_called_once_with("refresh_token", client_id="oaiapp_1", refresh_token="refresh")
        old, new = (call.args[0] for call in post.call_args_list)
        self.assertEqual(old.get_header("Authorization"), "Bearer old")
        self.assertEqual(new.get_header("Authorization"), "Bearer new")

    def test_effort_in_chat_and_responses_payloads(self):
        reply = io.BytesIO(b'{"choices":[{"message":{"role":"assistant","content":"ok"}}]}')
        with patch.object(llm.urllib.request, "urlopen", return_value=reply) as post:
            llm.call_llm(
                [{"role": "user", "content": "hi"}],
                base_url=llm.DEFAULT_BASE_URL,
                api_key="key",
                model="chat-model",
                effort="high",
            )
        self.assertEqual(json.loads(post.call_args.args[0].data)["reasoning_effort"], "high")

        payload = oauth.responses_payload([{"role": "user", "content": "hi"}], "oauth-model", [], effort="xhigh")
        self.assertEqual(payload["reasoning"], {"effort": "xhigh"})
        self.assertNotIn("reasoning", oauth.responses_payload([{"role": "user", "content": "hi"}], "oauth-model", []))

    def test_repl_model_and_effort_commands_and_persistence(self):
        directory = self.home / "sessions"
        seen: list[tuple[str, str | None]] = []

        def fake_call_llm(messages, *, base_url, api_key, model, tools=None, effort=None, **_):
            seen.append((model, effort))
            return {"role": "assistant", "content": f"{model}:{effort}"}

        inputs = [
            "/model",
            "/effort",
            "/model custom-m1",
            "/effort high",
            "first turn",
            "/effort invalid",
            "/effort default",
            "second turn",
            "/quit",
        ]
        with (
            patch.object(llm, "call_llm", side_effect=fake_call_llm),
            patch("builtins.input", side_effect=inputs),
        ):
            code, stdout, stderr = invoke("--sessions-dir", str(directory), "--auth", "api-key")
        self.assertEqual(code, 0, stderr)
        self.assertIn(f"model: {llm.DEFAULT_MODEL}", stdout)
        self.assertIn("effort: default", stdout)
        self.assertIn("[model: custom-m1]", stderr)
        self.assertIn("[effort: high]", stderr)
        self.assertIn("Invalid effort", stderr)
        self.assertIn("[effort: default]", stderr)
        self.assertEqual(seen, [("custom-m1", "high"), ("custom-m1", None)])
        saved = storage.load_session(directory)
        self.assertEqual(saved["model"], "custom-m1")
        self.assertNotIn("effort", saved)

        # Save with --effort high and confirm resume preserves it automatically.
        seen.clear()
        with patch.object(llm, "call_llm", side_effect=fake_call_llm):
            code, _, stderr = invoke("--sessions-dir", str(directory), "--auth", "api-key", "--effort", "medium", "third")
            self.assertEqual(code, 0, stderr)
            code, _, stderr = invoke("--sessions-dir", str(directory), "--auth", "api-key", "-c", "fourth")
            self.assertEqual(code, 0, stderr)
        self.assertEqual(seen, [(llm.DEFAULT_MODEL, "medium"), (llm.DEFAULT_MODEL, "medium")])

    def test_repl_model_lists_oauth_models(self):
        storage.write_json(self.hollow_auth, {"client_id": "oaiapp_1", "access_token": "access", "expires_at": 9999999999})
        with (
            patch.object(oauth, "list_models", return_value=[("gpt-5.6-sol", "GPT-5.6"), ("gpt-5.4", "GPT-5.4")]),
            patch("builtins.input", side_effect=["/model", "/quit"]),
        ):
            code, stdout, stderr = invoke("--sessions-dir", str(self.home / "sessions"))
        self.assertEqual(code, 0, stderr)
        self.assertIn("* gpt-5.6-sol\tGPT-5.6", stdout)
        self.assertIn("  gpt-5.4\tGPT-5.4", stdout)

    def test_repl_recovers_from_invalid_utf8_input_and_validates_effort(self):
        self.assertEqual(sessions.normalize_effort("max"), "max")
        with self.assertRaises(ValueError):
            sessions.normalize_effort("minimal")
        with self.assertRaises(ValueError):
            sessions.normalize_effort("ultra")
        bad_input = UnicodeDecodeError("utf-8", b"\xeb\x80", 1, 2, "invalid continuation byte")
        with patch("builtins.input", side_effect=[bad_input, "/effort max", "/quit"]):
            code, _, stderr = invoke("--sessions-dir", str(self.home / "sessions"), "--auth", "api-key")
        self.assertEqual(code, 0, stderr)
        self.assertIn("invalid input encoding", stderr)
        self.assertIn("[effort: max]", stderr)

    def test_repl_effort_shows_model_specific_oauth_levels(self):
        storage.write_json(self.hollow_auth, {"client_id": "oaiapp_1", "access_token": "access", "expires_at": 9999999999})
        with (
            patch.object(oauth, "supported_efforts", return_value=["low", "medium", "high", "xhigh", "max", "ultra"]),
            patch("builtins.input", side_effect=["/effort", "/quit"]),
        ):
            code, stdout, stderr = invoke("--sessions-dir", str(self.home / "sessions"), "-m", "gpt-6.2-sol")
        self.assertEqual(code, 0, stderr)
        self.assertIn("effort: default  (choices: low, medium, high, xhigh, max, default)", stdout)


if __name__ == "__main__":
    unittest.main()


def tool_call(call_id, command="echo hi"):
    return {"id": call_id, "type": "function", "function": {"name": "bash", "arguments": json.dumps({"command": command})}}


class TestRobustness(unittest.TestCase):
    def test_run_bash_kills_background_children_and_closes_stdin(self):
        start = time.monotonic()
        out = tools.run_bash("sleep 30 & sleep 30", timeout=1)
        self.assertLess(time.monotonic() - start, 5)
        self.assertIn("[exit_code=124]", out)
        self.assertIn("got:[]", tools.run_bash('read -r x; echo "got:[$x]"'))

    def test_truncation_keeps_head_and_tail(self):
        out = tools.truncate("H" + "a" * 30000 + "T")
        self.assertTrue(out.startswith("H") and out.endswith("T"))
        self.assertIn("...[truncated", out)

    def test_transient_http_errors_are_retried(self):
        busy = urllib.error.HTTPError("u", 503, "busy", {}, io.BytesIO(b"busy"))
        reply = io.BytesIO(b'{"choices":[{"message":{"role":"assistant","content":"ok"}}]}')
        with (
            patch.object(llm.urllib.request, "urlopen", side_effect=[busy, reply]) as post,
            patch.object(llm.time, "sleep") as sleep,
            redirect_stderr(io.StringIO()),
        ):
            msg = llm.call_llm([], base_url="http://x.invalid/v1", api_key="", model="m")
        self.assertEqual(msg["content"], "ok")
        self.assertEqual(post.call_count, 2)
        sleep.assert_called_once()

    def test_client_errors_are_not_retried(self):
        bad = urllib.error.HTTPError("u", 400, "bad", {}, io.BytesIO(b"bad request"))
        with patch.object(llm.urllib.request, "urlopen", side_effect=[bad]) as post:
            with self.assertRaisesRegex(RuntimeError, "HTTP 400: bad request"):
                llm.call_llm([], base_url="http://x.invalid/v1", api_key="", model="m")
        self.assertEqual(post.call_count, 1)

    def test_chat_stream_text_and_tool_call_deltas(self):
        chunks = [
            {"choices": [{"delta": {"content": "Hel"}}]},
            {"choices": [{"delta": {"content": "lo"}}]},
            {"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "c1", "function": {"name": "bash", "arguments": '{"comm'}}]}}]},
            {"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": 'and":"ls"}'}}]}}]},
        ]
        stream = io.BytesIO(("".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n").encode())
        shown = []
        msg = llm.read_chat_response(stream, shown.append)
        self.assertEqual(shown, ["Hel", "lo"])
        self.assertEqual(msg["content"], "Hello")
        self.assertEqual(msg["tool_calls"], [{"id": "c1", "type": "function", "function": {"name": "bash", "arguments": '{"command":"ls"}'}}])

    def test_responses_stream_calls_on_text_and_reports_usage(self):
        shown = []
        msg = oauth.parse_responses_stream(sse(
            {"type": "response.output_text.delta", "delta": "a"},
            {"type": "response.output_text.delta", "delta": "b"},
            {"type": "response.completed", "response": {"usage": {"input_tokens": 1234}}},
        ), shown.append)
        self.assertEqual(shown, ["a", "b"])
        self.assertEqual(msg["usage"], {"input_tokens": 1234})

    def test_streamed_text_is_printed_once(self):
        def fake(messages, *, on_text=None, **_):
            on_text("streamed")
            return {"content": "streamed"}

        messages = []
        with patch.object(llm, "call_llm", side_effect=fake), redirect_stdout(io.StringIO()) as out:
            agent.run_turn(messages, "hi", base_url="", api_key="", model="m")
        self.assertEqual(out.getvalue(), "streamed\n")

    def test_interrupt_keeps_progress_and_answers_pending_calls(self):
        responses = [{"tool_calls": [tool_call("a"), tool_call("b")]}]
        messages = [{"role": "system", "content": "s"}]
        with (
            patch.object(llm, "call_llm", side_effect=responses),
            patch.object(tools, "execute_tool", side_effect=["done", KeyboardInterrupt]),
            redirect_stdout(io.StringIO()),
            self.assertRaises(KeyboardInterrupt),
        ):
            agent.run_turn(messages, "go", base_url="", api_key="", model="m")
        self.assertEqual([m["role"] for m in messages], ["system", "user", "assistant", "tool", "tool", "assistant"])
        self.assertEqual(messages[4], {"role": "tool", "tool_call_id": "b", "content": agent.INTERRUPTED_OUTPUT})
        self.assertIn("interrupted by the user", messages[5]["content"])


class TestContextTool(unittest.TestCase):
    def conversation(self):
        return [
            {"role": "system", "content": "sys"},
            {"role": "user", "content": "first task"},
            {"role": "assistant", "content": None, "tool_calls": [tool_call("a", "cat big")]},
            {"role": "tool", "tool_call_id": "a", "content": "x" * 5000},
            {"role": "assistant", "content": "first done"},
            {"role": "user", "content": "second task"},
            {"role": "assistant", "content": None, "tool_calls": [tool_call("ctx")]},  # current step
        ]

    def test_list_and_show(self):
        messages = self.conversation()
        listing = context.apply(messages, {"action": "list"})
        self.assertIn("7 messages", listing)
        self.assertIn("5,000", listing)
        self.assertIn('"content": "first task"', context.apply(messages, {"action": "show", "index": 1}))

    def test_set_shrinks_a_tool_output(self):
        messages = self.conversation()
        result = context.apply(messages, {"action": "set", "index": 3, "content": "big file: 5000 x's"})
        self.assertIn("5,000 ->", result)
        self.assertEqual(messages[3], {"role": "tool", "tool_call_id": "a", "content": "big file: 5000 x's"})

    def test_replace_folds_a_range_into_a_note(self):
        messages = self.conversation()
        context.apply(messages, {"action": "replace", "start": 1, "end": 4, "content": "Did the first task."})
        self.assertEqual([m["role"] for m in messages], ["system", "user", "user", "assistant"])
        self.assertTrue(messages[1]["content"].startswith(context.NOTE_PREFIX))
        context.apply(messages, {"action": "replace", "start": 1, "end": 1})
        self.assertEqual(messages[1]["content"], "second task")

    def test_rejects_unsafe_edits(self):
        handler = context.make_handler(self.conversation())
        self.assertIn("splits a tool call", handler({"action": "replace", "start": 2, "end": 2}))
        self.assertIn("not editable", handler({"action": "set", "index": 0, "content": "x"}))
        self.assertIn("not editable", handler({"action": "set", "index": 6, "content": "x"}))
        self.assertIn("unknown action", handler({"action": "nope"}))

    def test_agent_runs_context_tool_against_live_messages(self):
        responses = [
            {"tool_calls": [tool_call("big", "seq 1 2000")]},
            {"tool_calls": [{"id": "c", "function": {"name": "context", "arguments": json.dumps(
                {"action": "set", "index": 3, "content": "numbers 1..2000"})}}]},
            {"content": "ok"},
        ]
        messages = [{"role": "system", "content": "s"}]
        with (
            patch.object(llm, "call_llm", side_effect=responses),
            redirect_stdout(io.StringIO()),
            redirect_stderr(io.StringIO()),
        ):
            agent.run_turn(messages, "go", base_url="", api_key="", model="m")
        self.assertEqual(messages[3]["content"], "numbers 1..2000")
        self.assertIn("set message 3", messages[5]["content"])

    def test_footer_warns_when_context_is_large(self):
        messages = [{"role": "user", "content": "x" * 400}]
        self.assertEqual(agent.context_footer(messages, None, 1000), "")
        self.assertIn("~100 tokens", agent.context_footer(messages, None, 50))
        self.assertIn("~5,000 tokens", agent.context_footer(messages, 5000, 1000))
        self.assertEqual(agent.context_footer(messages, 5000, 0), "")


class TestMultilineInput(unittest.TestCase):
    def read(self, *lines, pending=()):
        feed = iter(lines)
        waiting = iter(pending)
        return repl.read_message(lambda prompt: next(feed), lambda: next(waiting, False))

    def test_single_line(self):
        self.assertEqual(self.read("hello"), "hello")

    def test_triple_quote_block_keeps_indentation(self):
        self.assertEqual(self.read('"""', "def f():", "    return 1", '"""'), "def f():\n    return 1")
        self.assertEqual(self.read('"""first', "last"'"""'), "first\nlast")
        self.assertEqual(self.read('"""one line"""'), "one line")

    def test_backslash_continuation(self):
        self.assertEqual(self.read("first \\", "second"), "first \nsecond")

    def test_pasted_lines_stay_together(self):
        self.assertEqual(self.read("a", "b", "c", pending=(True, True, False)), "a\nb\nc")

    def test_ctrl_c_in_block_cancels_message(self):
        def read(prompt):
            if prompt == "... ":
                raise KeyboardInterrupt
            return '"""'

        with self.assertRaises(repl.Cancelled):
            repl.read_message(read, lambda: False)

    def test_repl_sends_block_as_one_turn(self):
        args = cli.parse_args(["--sessions-dir", tempfile.mkdtemp(), "--system", ""])
        sent = []
        shell = repl.Repl(args, None, sessions.activate_session(args, "api-key", None))
        with (
            patch("builtins.input", side_effect=['"""', "line 1", "line 2", '"""', "/quit"]),
            patch.object(repl, "pending_input", return_value=False),
            patch.object(repl, "run_session_turn", side_effect=lambda *a: sent.append(a[3])),
            redirect_stderr(io.StringIO()),
        ):
            shell.run()
        self.assertEqual(sent, ["line 1\nline 2"])


class TestWeb(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.dict(os.environ, {"OPENAI_API_KEY": "test"}, clear=True))
        args = cli.parse_args([
            "--sessions-dir", str(self.root / "sessions"), "--profiles-dir", str(self.root / "profiles"),
            "--base-url", "http://example.invalid/v1", "-m", "fake",
        ])
        self.app = web.WebApp(args, None, sessions.activate_session(args, "api-key", None))
        server = self.app.serve(0)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def request(self, method, path, body=None, token=True, host=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.app.port, timeout=5)
        self.addCleanup(connection.close)
        headers = {"Content-Type": "application/json"}
        if token:
            headers["X-Hollow-Token"] = self.app.token
        if host:
            headers["Host"] = host
        connection.request(method, path, json.dumps(body) if body is not None else None, headers)
        response = connection.getresponse()
        raw = response.read()
        return response.status, json.loads(raw) if raw and path.startswith("/api/") else raw

    def run_queued_turn(self, replies):
        job = self.app.jobs.get_nowait()
        events = self.app.hub.subscribe()
        with patch.object(llm, "call_llm", side_effect=replies), ui.use(web.WebFrontend(self.app.hub)):
            job()
        found = []
        while not events.empty():
            found.append(json.loads(events.get_nowait()))
        return found

    def test_api_needs_token_and_local_host(self):
        self.assertEqual(self.request("GET", "/")[0], 200)
        self.assertEqual(self.request("GET", "/api/state", token=False)[0], 401)
        self.assertEqual(self.request("POST", "/api/send", {"text": "hi"}, token=False)[0], 401)
        self.assertEqual(self.request("GET", "/api/state", host=f"evil.example:{self.app.port}")[0], 403)
        status, state = self.request("GET", "/api/state")
        self.assertEqual(status, 200)
        self.assertEqual((state["model"], state["profile"], state["messages"]), ("fake", "default", []))

    def test_turn_streams_events_and_saves_session(self):
        call = {"id": "c1", "type": "function", "function": {"name": "bash", "arguments": '{"command": "echo hi"}'}}

        def reply(messages, on_text, **_):
            if messages[-1]["role"] == "user":
                return {"role": "assistant", "content": None, "tool_calls": [call]}
            on_text("done")
            return {"role": "assistant", "content": "done"}

        self.assertEqual(self.request("POST", "/api/send", {"text": "go"})[0], 202)
        status, body = self.request("POST", "/api/command", {"action": "new_session"})
        self.assertEqual((status, "busy" in body["error"]), (409, True))
        self.assertEqual(self.request("POST", "/api/send", {"text": "again"})[0], 409)

        events = self.run_queued_turn(reply)
        self.assertEqual([event["type"] for event in events], ["turn_start", "tool_call", "tool_result", "text", "text_end", "idle"])
        self.assertIn("hi", events[2]["result"])
        state = self.request("GET", "/api/state")[1]
        self.assertFalse(state["busy"])
        self.assertTrue(state["session"]["saved"])
        self.assertEqual([m["role"] for m in state["messages"]], ["user", "assistant", "tool", "assistant"])
        self.assertEqual(state["sessions"][0]["preview"], "go")

    def test_failed_turn_reports_error_and_frees_the_session(self):
        self.request("POST", "/api/send", {"text": "go"})
        events = self.run_queued_turn(RuntimeError("model down"))
        self.assertEqual(events[-2:], [{"type": "error", "text": "model down"}, {"type": "idle"}])
        self.assertEqual(self.request("POST", "/api/command", {"action": "new_session"})[0], 200)

    def test_commands_change_settings(self):
        state = self.request("POST", "/api/command", {"action": "effort", "value": "high"})[1]
        self.assertEqual(state["effort"], "high")
        state = self.request("POST", "/api/command", {"action": "new_profile", "value": "research"})[1]
        self.assertEqual((state["profile"], state["profiles"]), ("research", ["default", "research"]))
        state = self.request("POST", "/api/command", {"action": "confirm", "value": "1"})[1]
        self.assertTrue(state["confirm"])
        status, body = self.request("POST", "/api/command", {"action": "effort", "value": "loud"})
        self.assertEqual((status, "Invalid effort" in body["error"]), (400, True))

    def test_confirm_waits_for_the_matching_answer(self):
        hub = self.app.hub
        events = hub.subscribe()
        answers = []
        waiter = threading.Thread(target=lambda: answers.append(hub.ask_confirm()))
        waiter.start()
        ask = json.loads(events.get(timeout=2))["id"]
        self.assertEqual(self.request("POST", "/api/confirm", {"id": "wrong", "allow": True})[0], 409)
        self.assertEqual(self.request("POST", "/api/confirm", {"id": ask, "allow": True})[0], 200)
        waiter.join(2)
        self.assertEqual(answers, [True])
        self.assertEqual(self.request("POST", "/api/confirm", {"id": ask, "allow": False})[0], 409)

    def test_web_rejects_a_prompt(self):
        code, _, stderr = invoke("--web", "hello")
        self.assertEqual(code, 1)
        self.assertIn("--web takes no prompt", stderr)
