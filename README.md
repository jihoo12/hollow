# hollow

**English** | [한국어](README.ko.md)

A lightweight AI agent harness built on the Python 3 standard library alone. The model runs shell commands through a `bash` tool and keeps working with the results.

## Layout

```
hollow/
  cli.py       # command-line arguments, entry point
  repl.py      # interactive REPL and slash commands
  web.py       # local browser UI (--web); page in static/index.html
  ui.py        # where a turn's output goes: the terminal or the web UI
  sessions.py  # per-session model/effort/profile resolution, running a turn
  agent.py     # agent loop (call the model → run tools, repeat)
  context.py   # the context tool the AI uses to edit its own context
  tools.py     # bash tool, loading and running profile tools
  profiles.py  # profiles and the system prompt
  llm.py       # Chat Completions client, retries
  oauth.py     # Sign in with ChatGPT, Responses API
  storage.py   # JSON storage for sessions and credentials
profiles/      # harness profiles (the part the AI edits itself)
tests/
```

Run it from the repository root with `python3 -m hollow`.

## Running and authentication

```bash
export OPENAI_API_KEY="sk-..."        # or put it in .env
python3 -m hollow                     # interactive REPL
python3 -m hollow --web               # the same in a browser window
python3 -m hollow "List the files in the current directory"
python3 -m hollow --base-url http://localhost:11434/v1 -m qwen2.5-coder
```

### Official Sign in with ChatGPT (OAuth)

Instead of an API key you can connect with OpenAI's official **Sign in with ChatGPT** OAuth 2.0 flow (PKCE with dynamic app registration through `dynamic_agent_client`).

```bash
python3 -m hollow --login             # approve the app connection in the browser
python3 -m hollow --models            # list the models your plan can use
python3 -m hollow "Summarize this project"
python3 -m hollow --logout            # revoke tokens and delete local credentials
```

- `--login` opens the ChatGPT consent screen for connecting the `hollow` app and granting plan usage (`chatgpt.tokens.use.direct`).
- The issued app ID (`oaiapp_...`) and tokens are stored only in `~/.hollow/auth.json` (mode `0600`). hollow never reads other tools' credentials.
- If you have a pre-registered app ID, pass it with `--client-id` or `OPENAI_OAUTH_CLIENT_ID`.
- Disconnect the app or manage weekly usage limits in ChatGPT under `Settings > Security and login > Sign in with ChatGPT`, or run `--logout`.
- Once signed in, requests go to the official `https://api.openai.com/v1/responses` endpoint and expired tokens are refreshed automatically.

The default `--auth auto` uses Chat Completions when an API key (`OPENAI_API_KEY` or `--api-key`) or API URL (`OPENAI_BASE_URL` or `--base-url`) is set, and OAuth when both are empty and `~/.hollow/auth.json` exists. Force a mode with `--auth api-key` or `--auth oauth`.

Choose the model with `-m` or `HOLLOW_MODEL`. The OAuth default is `gpt-5.6-sol` (override with `OPENAI_OAUTH_MODEL`); the Chat Completions default is `gpt-4o-mini` (override with `OPENAI_MODEL`). Set reasoning effort with `--effort` or `HOLLOW_EFFORT` (`none`, `low`, `medium`, `high`, `xhigh`, `max`, `default`). When you resume a session with the same auth mode and don't specify these, the saved model and effort are kept.

## Profiles and self-improvement

hollow is designed so the AI can improve its own harness. Those changes happen per **profile**, so a setup tuned for one task never overwrites the general one.

```
profiles/
  default/
    PROMPT.md        # system prompt
    config.json      # optional: {"model": "...", "effort": "...", "context_warn": 100000}
    tools/*.py       # optional: tools the AI writes itself
```

- The system prompt is the profile's `PROMPT.md` plus a short harness note (the profile's path and how to change it).
- A tool file defines `SPEC = {"name", "description", "parameters"}` and `run(args: dict) -> str`. Tools are reloaded every step, so a tool the AI writes is usable within the same turn. Files starting with `_` are ignored.
- If a tool or `config.json` has an error, it is shown in the system prompt so the AI can fix it. The harness keeps running.
- Model/effort precedence: `-m`/`--effort` > profile `config.json` > environment variables > saved session > defaults.
- Profiles live in git, so you can review and revert the AI's changes with `git diff`.

```bash
python3 -m hollow --profile research "..."   # or HOLLOW_PROFILE=research
```

In the REPL, `/profile` lists profiles, `/profile <name>` switches, and `/profile new <name> [source]` copies the current (or given) profile into a new one and switches to it. Sessions remember their profile. Change the profiles location with `--profiles-dir` or `HOLLOW_PROFILES_DIR`; `default` is created automatically if missing.

`--prompt-file` (`HOLLOW_PROMPT_FILE`) uses another file instead of the profile's `PROMPT.md`, and `--system` (`HOLLOW_SYSTEM_PROMPT`) replaces the whole system prompt, harness note included. `--system ""` omits the system message.

## Context management (by the AI)

The harness never trims or summarizes the conversation on its own. Instead it gives the model a built-in `context` tool and leaves context management to it.

- `list`: each message's index, role, size and preview, plus an estimated total token count
- `show`: one message in full
- `set`: rewrite one message (e.g. cut a large tool output down to what still matters)
- `replace`: swap a contiguous range of messages for one summary note, or remove it if no content is given

The system message and the current step's messages are frozen, and a tool call and its output must be kept or removed together, so no edit can produce a history the API would reject. When the context exceeds `--context-warn` (`HOLLOW_CONTEXT_WARN`, or `"context_warn"` in the profile's `config.json`; default 100000 tokens, `0` turns it off), a one-line reminder to prune is appended to tool output. The system prompt is left untouched, so prompt caching keeps working. `/context` in the REPL shows you the same listing.

## Sessions

Each completed turn is saved as JSON under `.hollow/sessions/`. Change the location with `--sessions-dir` or `HOLLOW_SESSIONS_DIR`. The session ID is printed to stderr at start and exit.

```bash
python3 -m hollow --sessions                         # ID, last update, message count, first question
python3 -m hollow --resume                           # latest session (or --continue / -c)
python3 -m hollow --resume 20261206-123000-a1b2       # ID or unique prefix
python3 -m hollow -c "Go on"
```

In the REPL, `/model [name]` shows or changes the model, `/effort [level]` the reasoning effort, `/profile` manages profiles, `/sessions` lists sessions and `/resume [id]` continues one. `/new` starts a new ID and `/clear` empties the current one's history. `/quit` exits.

There are three ways to enter multiple lines in the REPL:

- Start with `"""` and everything up to a line ending with `"""` is one message (indentation kept). Ctrl+C cancels it.
- End a line with `\` to continue on the next line.
- Pasting several lines sends them as one message (on a terminal).

## Web UI

`python3 -m hollow --web` runs the same agent behind a page in your browser instead of the terminal: streamed answers rendered as Markdown, each `bash` command as a collapsible block with its output and exit status, a session list, and profile/model/effort settings. **Stop** interrupts a turn the way Ctrl+C does (the running command is killed and the progress is saved), and with "Ask before running commands" on, each command waits for **Run** or **Deny**. The REPL's slash commands (`/new`, `/clear`, `/model`, `/effort`, `/profile`, `/resume`) also work in the message box. Enter sends; Shift+Enter adds a line.

```bash
python3 -m hollow --web                    # opens http://127.0.0.1:8765/#token=...
python3 -m hollow --web -c                 # continue the latest session
python3 -m hollow --web --no-browser --port 9000
```

The server listens on 127.0.0.1 only (port 8765 by default, `--port` or `HOLLOW_WEB_PORT`; a free port is picked if it is taken). Because it can run shell commands, every API call needs the random token in the printed URL, and requests with any other Host header are refused, so other web pages open in your browser cannot drive it. The token changes each run: open the URL from the terminal. Ctrl+C in the terminal stops the server.

## Tool execution and reliability

`--confirm` asks before each `bash` command. `--timeout` defaults to 30 seconds per command; on timeout, background processes the command started are killed too. Commands get an empty stdin, and long output keeps its head and tail with the middle cut. `--max-steps` defaults to 20 steps per turn.

Model output is streamed as it arrives. 429, 5xx and network errors are retried with backoff, up to 4 attempts (never once output has started). If a turn is stopped by Ctrl+C, an error or the step limit, the progress so far is saved (tool calls that never ran are marked as interrupted) and you return to the REPL; say "continue" to pick up. A turn in which the model never answered is not saved.

## Tests

```bash
python3 -m unittest discover -s tests -t .
```
