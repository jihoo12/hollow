# hollow

**English** | [한국어](README.ko.md)

A lightweight AI agent harness on Node.js alone: no dependencies and no build step. The model runs shell commands through a `bash` tool and keeps working with the results. It can also rewrite its own harness: prompt, tools, and the web UI you talk to it through.

## Install

hollow needs Node.js 24 or newer.

```bash
npm install -g @jihoo12/hollow   # gives you the `hollow` command
npx @jihoo12/hollow              # or try it without installing
```

Installed from npm, your profiles live in `~/.hollow/profiles` (the `default` profile is copied there on first run), so the AI's edits to its own harness survive updates. Set `HOLLOW_PROFILES_DIR` or pass `--profiles-dir` to keep them elsewhere.

From a checkout, Node runs the TypeScript sources directly with no build step: run `node src/main.ts` from the repository root, or `npm link` once to get a `hollow` command. Profiles then stay in the repository's `profiles/`. (The npm package ships JavaScript compiled at publish time, because Node will not strip types from files under `node_modules`.) The examples below use `hollow`.

## Layout

```
src/
  main.ts      # entry point (node src/main.ts)
  cli.ts       # command-line arguments
  repl.ts      # interactive REPL and slash commands
  web.ts       # local browser UI (--web): serves the profile's ui/ or the built-in page
  web/         # the built-in page (index.html) and the API it uses (API.md)
  ui.ts        # where a turn's output goes: the terminal or the web UI
  sessions.ts  # per-session model/effort/profile resolution, running a turn
  agent.ts     # agent loop (call the model → run tools, repeat)
  context.ts   # shared context / Working Memory (RAM) tool for both user and AI
  ram.ts       # Live File Slots, Pinned Notes, 0-token mute/dedupe, prompt cache frontier
  checkpoints.ts # profile snapshots before each turn, /diff and /undo
  feedback.ts  # implicit feedback: labels each turn by what the user did next (--feedback, --harvest)
  evals.ts     # --eval: run task files against profiles
  delegates.ts # external CLI delegates (claude, agy) invoked by hollow's task tool
  tools.ts     # bash tool, loading and running profile tools
  profiles.ts  # profiles and the system prompt
  llm.ts       # Chat Completions client, streaming, retries
  oauth.ts     # Sign in with ChatGPT, Responses API
  storage.ts   # JSON storage for sessions and credentials
  abort.ts     # stopping a turn (Ctrl+C, Stop)
profiles/      # harness profiles (the part the AI edits itself)
evals/         # example task files for --eval
test/
```

## Running and authentication

```bash
export OPENAI_API_KEY="sk-..."        # or put it in .env
hollow                                # interactive REPL
hollow --web                          # the same in a browser window
hollow "List the files in the current directory"
git diff | hollow "Review this change"   # piped input is attached to the prompt
hollow --json "How many TODOs are there?" | jq -r 'select(.type == "done").answer'
hollow --base-url http://localhost:11434/v1 -m qwen2.5-coder
```

### Official Sign in with ChatGPT (OAuth)

Instead of an API key you can connect with OpenAI's official **Sign in with ChatGPT** OAuth 2.0 flow (PKCE with dynamic app registration through `dynamic_agent_client`).

```bash
hollow --login             # approve the app connection in the browser
hollow --models            # list the models your plan can use
hollow "Summarize this project"
hollow --logout            # revoke tokens and delete local credentials
```

- `--login` opens the ChatGPT consent screen for connecting the `hollow` app and granting plan usage (`chatgpt.tokens.use.direct`). If the browser can't come back to hollow, press Ctrl+C and paste the callback URL.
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
    prompts/*.md     # everything else the harness says to a model (see below)
    config.json      # optional: {"model": "...", "effort": "...", "context_warn": 100000, "subagent": {"model": "...", "effort": "..."}}
    tools/*.ts       # tools: read, write, edit, search ship with default; the AI adds its own
    ui/              # optional: the AI's own web UI (served by --web instead of the built-in page)
```

- **Every word the harness says to a model is in the profile.** The system prompt is the profile's `PROMPT.md` and nothing else; the harness only fills in `{{placeholders}}` (`profile`, `profile_dir`, `profiles_dir`, `core_dir`, `web_dir`, `node_version`, `evals_readme`, `delegates`, `cwd`, `workspace`, `web_hint`, `profile_errors`). `workspace` is frozen per turn so prompt caching stays intact, and `web_hint` is injected only in `--web` mode. The other texts are in `prompts/`: `subagent.md` (added to a `task` sub-agent's system prompt), `delegate.md` (prepended when delegating a `task` to `claude` or `agy`; `{{name}}`, `{{mode}}`), `recovery.md` (when the context overflows; `{{index}}`), `context-warn.md` (the pruning reminder; `{{tokens}}`) and `max-steps.md` (wrap-up prompt at the step limit; `{{max_steps}}`). A missing file means nothing is said. Tool descriptions (`bash`, `context`, `task`) stay in the code, as part of each tool's definition.
- A tool file exports `SPEC = {name, description, parameters}` and `run(args, ctx)`, which returns a string or a Promise of one. `ctx` is `{signal, cwd, timeout, log}`: `signal` aborts when the user presses Stop or Ctrl+C (the harness stops waiting even if the tool ignores it), and `log(text)` shows progress to the user without sending it to the model. Files are TypeScript with types stripped, so syntax that needs compiling (enums, namespaces) is reported as an error; `.js` and `.mjs` work too. A tool is imported again whenever its file changes, so a tool the AI writes is usable within the same turn. Files starting with `_` are ignored.
- The bundled `default` profile comes with `read` (line-numbered, offset/limit, default 400 lines), `write`, `edit` (single or atomic multi-edit `edits[]`, with closest-match line hints on failure), and `search` (token-budgeted `grep`, `files`, and `outline` symbol maps). They are ordinary profile tools, so the AI can change them, and a profile created from scratch doesn't have them. A missing `default` profile starts as a copy of the bundled one. Consecutive read-only independent calls (`read`, `search`, and `task` with `readonly: true`) within one step run in parallel (when `--confirm` is off).
- If a tool or `config.json` has an error, it is shown in the system prompt so the AI can fix it. The harness keeps running.
- Model/effort precedence: `-m`/`--effort` > profile `config.json` > environment variables > saved session > defaults.
- **Checkpoints:** the profile's files are saved before every turn (in `<profiles>/.snapshots/`, only when something changed). After a turn that changed them, hollow lists what changed, `/diff` shows unified diffs, and `/undo` puts the profile back to the newest saved state that differs from now (repeat it to go further back). Profiles also live in git, so `git diff` works too.

```bash
hollow --profile research "..."   # or HOLLOW_PROFILE=research
```

In the REPL, `/profile` lists profiles, `/profile <name>` switches, and `/profile new <name> [source]` copies the current (or given) profile into a new one and switches to it. Sessions remember their profile. Change the profiles location with `--profiles-dir` or `HOLLOW_PROFILES_DIR`; `default` is created automatically if missing.

`--prompt-file` (`HOLLOW_PROMPT_FILE`) uses another file instead of the profile's `PROMPT.md`, and `--system` (`HOLLOW_SYSTEM_PROMPT`) replaces the whole system prompt. `--system ""` omits the system message.

### Measuring profiles (`--eval`)

Whether a change to a profile made it better is a question to measure. `--eval DIR` runs every task file in `DIR` and prints how each profile did:

```bash
hollow --eval evals                                  # the active profile
hollow --eval evals --profile default,research --repeat 3 --concurrency 4
```

A task file is a Markdown file with a `setup` (optional) and a `check` command, then the prompt (see [`evals/README.md`](evals/README.md)). Each run starts in a fresh temporary folder: `setup` prepares it, the agent works in it, and `check` decides (exit 0 = passed). Use `--concurrency` (`-j`, `HOLLOW_EVAL_CONCURRENCY`) to run jobs in parallel. The summary shows passes, average steps, tool calls, input tokens, cache hit rate (`cache%`), output tokens and seconds per profile, and a task-by-profile table; full results (including detailed token usage and per-step tool traces) are saved under `.hollow/evals/`. The exit status is 0 only if every run passed. The system prompt tells the AI about `--eval`, so it can check its own changes.

### Evolving profiles against evals (`--evolve`)

```bash
node src/main.ts --evolve evals/evo-bench --evolve-mode prompt-only --generations 3 --branches 2 --repeat 3
```

`--evolve` evaluates a baseline profile, generates candidates, and compares their training pass rates, token costs, and prompt sizes. When revisiting the same parent, the proposer gets the last four attempts' hypotheses, rejection reasons, and training scores. Holdout tasks and results are recorded separately and are not part of that feedback ([split rules](evals/README.md#train-and-holdout-for-evolve)).

Runs are saved under `.hollow/evolve/` without replacing the active profile. Review candidate diffs and scores in the web UI's Evolution Lab and promote a candidate explicitly. Start with the prompt-only example: other modes can run generated tool or hook code locally.

### Learning from how turns were received (`--feedback`, `--harvest`)

Evals are the bottleneck of `--evolve`, and writing them by hand is slow. hollow collects them from use instead: after every turn (REPL, `--web` or a one-shot prompt) it watches what you do next and labels the turn, with no extra step from you.

| What you did after the turn | Signal | Weight |
|---|---|---|
| changed or deleted a file the turn had just written | `edited_after` (your diff is kept) | −3 |
| edited the message and ran it again (web UI) | `rerun` | −3 |
| asked the same thing again in other words | `rephrased` | −2 |
| opened the next message with a correction ("no", "wrong", "still", "아니", "다시"…) | `negative_reply` | −2 |
| pressed Stop / Ctrl+C | `interrupted` | −2 |
| ran `/undo` on the profile changes the turn made | `profile_undo` | −2 |
| committed the turn's files unchanged | `committed` | +3 |
| said thanks or approved | `positive_reply` | +2 |
| moved on with no sign of trouble | `moved_on` | +1 |

The turn's label is the strongest signal: `retried`, `corrected`, `interrupted`, then the score decides between `rejected`, `neutral` and `accepted`. Files are matched by the paths that write/edit tools name, plus, in a git repository, files whose state changed during the turn, so commands run through `bash` count too. Each record keeps the prompt, the end of the reply, the tool trace and what the turn left in each file. It still makes sense after a re-run drops the turn's messages. The records stay in the session file (`feedback`), on your machine.

```bash
hollow --feedback        # labels across saved sessions, and the turns worth harvesting
hollow --harvest 5       # distill up to 5 badly received turns into evals/distilled/
hollow --evolve evals/distilled --holdout evals/evo-bench
```

`/feedback` (REPL) or the `feedback` command (web API) shows the current session's turns. `--harvest` takes corrected and retried turns, plus interrupted and rejected ones that scored −2 or lower. Each one goes to the distiller with its evidence, and your own correction diff counts as ground truth for the expected result. The usual validity gate keeps an eval only if `setup` runs and `check` fails on the untouched fixture. A turn is harvested once, whether its eval is kept or rejected.

### The AI's own UI

Ask the AI to change the web UI ("add a dark/light switch", "show token use per turn", "make it a split view") and it edits its profile's `ui/` folder:

- When `profiles/<name>/ui/index.html` exists, `--web` serves that folder instead of the built-in page. The AI starts from a copy of `src/web/` and follows the contract in [`src/web/API.md`](src/web/API.md) (endpoints, events, token).
- Open pages reload by themselves when a file in `ui/` changes, so you watch the AI's edits land.
- **`/_safe/` always serves the built-in page.** If the AI breaks its UI, open `http://127.0.0.1:<port>/_safe/` (printed at startup), tell it what's wrong, and it fixes `ui/` while you watch.
- Each profile has its own UI, so `/profile` switches the page too. Remove `ui/` to go back to the built-in page.
- Pages may not load anything from other origins (a Content-Security-Policy blocks CDNs), so libraries have to be saved into `ui/`. The built-in page bundles [marked](https://github.com/markedjs/marked) (MIT), [D3.js](https://d3js.org/) (ISC, `src/web/d3.min.js`), and [KaTeX](https://katex.org/) (MIT, `src/web/katex.min.js`, `katex.min.css`, `fonts/*.woff2`). Raw inline HTML in Markdown is escaped, while fenced `widget`, `d3`, `html`, and `svg` blocks render live inside opaque-origin `sandbox="allow-scripts"` iframes (no `allow-same-origin`, `default-src 'none'`) with D3.js and theme variables injected — so the AI can build interactive visualizations and mini-apps directly in replies without ever touching the page's command token. KaTeX renders `$...$`, `$$...$$`, `\(...\)`, and `\[...\]` math.

## Delegating to claude and agy

hollow always owns the conversation end-to-end. If the `claude` (Claude Code) or `agy` CLI is installed, hollow can delegate self-contained sub-tasks to them autonomously through its `task` tool (`agent: "claude" | "agy"`, optional `readonly: true` for plan/sandbox reviews and research):

- External delegates run through their own command-line tools (`claude -p` and `agy -p` with stream-json output), using your own sign-in for those services. Their streamed text and tool calls appear live inside the `task` sub-agent panel, and Stop kills their process group cleanly.
- Only the delegate's final report comes back as the `task` tool result, so hollow inspects, verifies, and integrates the work itself instead of handing off control of the conversation.
- `agy` runs commands in a sandbox that sees only the workspace, so hollow passes `--add-dir` with the folder of the Node.js running hollow when that is under your home folder (nvm, fnm, volta and the like). Give it other folders with `"args": ["--add-dir", "..."]`.
- Configure delegate CLIs in the profile's `config.json`: `"agents": {"claude": {"command": "claude", "model": "...", "args": [...]}, "agy": {...}}`. When `readonly: true` is requested, hollow passes `--permission-mode plan` (for `claude`) or `--mode plan --sandbox` (for `agy`).
- `/agents` lists which delegate agents are available and configured.

## Context & Working Memory (RAM) — WYSIWYG Direct Manipulation

The harness never silently trims or summarizes the conversation. Instead, **you and the model share direct, transparent control over Working Memory (RAM)**:

- **Live File Slots:** Mount workspace files into RAM so they are read fresh from disk before each model call (with optional line ranges). Instead of accumulating stale `read` copies, unmount a file in one click to free its tokens at 0 LLM cost (`Ctrl/⌘J` RAM dock in `--web`, `/mount <path> [start-end]` in REPL, or `context(action="mount", path="...")` by the model).
- **Pinned Notes:** Editable working-memory cards (goals, invariants, constraints) kept in the prompt-cached prefix (`/pin`, `context(action="pin", ...)`).
- **0-Token Controls & Prompt Cache Frontier:**
  - The top **RAM Flamebar** visualizes every block in the model's context proportionally alongside the live **Prompt Cache Frontier** (`⚡`, tracked via exact hash-prefix matching).
  - Every block supports **Mute / Restore** (0-token reversible exclusion with strict `tool_call`/`tool_call_id` pairing), **Edit RAM** (in-place WYSIWYG editing without re-running), **`read` → Live File promotion**, **Dedupe stale reads**, **Keep code, drop detour** (mute a detour while keeping disk changes + pinning a `git diff --stat` checkpoint), and **X-Ray** (inspect the exact API payload sent to the model).
- **`context` tool:** In addition to `list`, `show`, `set`, `replace`, and `batch`, the model can invoke `ram`, `mount`, `unmount`, `pin`, `unpin`, `mute`, `unmute`, and `dedupe`.
- **REPL commands:** `/ram`, `/mount`, `/unmount`, `/pin`, `/mute`, `/unmute`, `/dedupe`, `/context`.

There is also a `task` tool: the model hands a self-contained job (a broad search, a question about the code, a well-specified change) to a sub-agent that starts with an empty context and has the same tools except `task`. Multiple `readonly: true` `task` calls in one step run in parallel (write-capable tasks run sequentially to prevent workspace races), and `hollow` sub-agents support per-call `effort` and `config.json` `"subagent": {"model", "effort"}` routing. Only the sub-agent's final report comes back into the conversation, but you watch the sub-agent work: in the web UI its text and tool calls stream inside the `task` call (open while it runs), and its work is saved with the session so it is there after a reload; the terminal shows it between `┌─ task:` and `└─ task done`. Sub-agents claude starts with its own Task tool are shown the same way. `--confirm` and Stop apply to them too.

The system message and the current step's messages are frozen, and a tool call and its output must be kept or removed together, so no edit can produce a history the API would reject. When the context exceeds `--context-warn` (`HOLLOW_CONTEXT_WARN`, or `"context_warn"` in the profile's `config.json`; default 100000 tokens, `0` turns it off), a one-line reminder to prune is appended to tool output. The system prompt is left untouched, so prompt caching keeps working. `/context` in the REPL shows you the same listing.

If a request still fails because the conversation no longer fits the model's context window, the harness doesn't give up: it shows the model only the index of its conversation (as `context list` prints it) and lets it prune with the `context` tool, with every message but the system prompt editable at that point. Then the step is retried. If nothing got smaller, the turn stops with an error.

## Sessions

Each completed turn is saved as JSON under `.hollow/sessions/`. Change the location with `--sessions-dir` or `HOLLOW_SESSIONS_DIR`. The session ID is printed to stderr at start and exit. Sessions saved by the earlier Python version load unchanged.

```bash
hollow --sessions                         # ID, last update, message count, first question
hollow --resume                           # latest session (or --continue / -c)
hollow --resume 20261206-123000-a1b2       # ID or unique prefix
hollow -c "Go on"
```

In the REPL, `/model [name]` shows or changes the model, `/effort [level]` the reasoning effort, `/profile` manages profiles, `/diff` and `/undo` review and revert the profile's changes, `/feedback` shows how this session's turns were received, `/sessions` lists sessions and `/resume [id]` continues one. `/new` starts a new ID and `/clear` empties the current one's history. `/quit` exits.

There are three ways to enter multiple lines in the REPL:

- Start with `"""` and everything up to a line ending with `"""` is one message (indentation kept). Ctrl+C cancels it.
- End a line with `\` to continue on the next line.
- Pasting several lines sends them as one message (on a terminal).

### Scripting

Input piped into hollow is added to the prompt inside `<stdin>` tags, or is the prompt when none is given (so `cat task.md | hollow` runs one turn instead of reading REPL lines). `--json` prints the turn as one JSON object per line: `turn_start`, `text`, `text_end`, `message`, `tool_call`, `tool_result`, `notice`, `task_start` and `task_end` as in the web UI's events (a sub-agent's events carry its `task` id), then `done` with `answer` and `stats` (`steps`, `toolCalls`, `inputTokens`), or `error`. `--json` needs a prompt and can't be combined with `--confirm`.

## Web UI

`hollow --web` runs the same agent behind a page in your browser instead of the terminal: streamed answers rendered as Markdown, each `bash` command as a collapsible block with its output and exit status, a session list, profile/model/effort settings, and a light/dark switch (it follows the system theme until you pick one). **Stop** interrupts a turn the way Ctrl+C does (the running command is killed and the progress is saved), and with "Ask before running commands" on, each command waits for **Run** or **Deny**. Replies are rendered with [marked](https://github.com/markedjs/marked) (MIT, saved as `src/web/marked.js`, since the page loads nothing from other origins). Raw HTML in a reply is shown as text and only http(s)/mailto links are kept: a model quoting a file or a web page must not be able to run script in a page that holds the token for running commands. Hover over a message you wrote to **edit** it or **run it again**: that message and everything after it are replaced by the new turn. When a turn changes the profile, a card says which files changed; **Changes** in the header opens a diff of them with an **Undo** button. The REPL's slash commands (`/new`, `/clear`, `/model`, `/effort`, `/profile`, `/resume`, `/diff`, `/undo`, `/feedback`) also work in the message box. Enter sends; Shift+Enter adds a line. The AI can replace all of this with its own page: see [The AI's own UI](#the-ais-own-ui).

```bash
hollow --web                    # opens http://127.0.0.1:8765/#token=...
hollow --web -c                 # continue the latest session
hollow --web --no-browser --port 9000
```

The server listens on 127.0.0.1 only (port 8765 by default, `--port` or `HOLLOW_WEB_PORT`; a free port is picked if it is taken). Because it can run shell commands, every API call needs the random token in the printed URL, and requests with any other Host header are refused, so other web pages open in your browser cannot drive it. The token changes each run: open the URL from the terminal. Ctrl+C in the terminal stops the server (a running turn is stopped and saved first).

## Tool execution and reliability

`--confirm` asks before each `bash` command. `--timeout` defaults to 30 seconds per command; on timeout, background processes the command started are killed too. Commands get an empty stdin, stderr is merged into stdout in order, ANSI escape codes are stripped, and oversized output keeps its head and tail while offloading the full text to a private (`0600`) temp file so the model can inspect the omitted middle with `read`/`search`. `--max-steps` defaults to `0` (unlimited) for normal turns, and `50` for unattended `--eval` runs (set `--max-steps N` or `"max_steps"` in `config.json` to cap a turn; hitting the cap saves a wrap-up summary and can be resumed with `/continue`).

Model output is streamed as it arrives. 429, 5xx and network errors are retried with backoff, up to 4 attempts (never once output has started), and a server that stays silent for 2 minutes counts as a network error. If a turn is stopped by Ctrl+C, an error or the step limit, the progress so far is saved (tool calls that never ran are marked as interrupted) and you return to the REPL; say "continue" to pick up. A turn in which the model never answered is not saved.

## Development

```bash
npm test          # node --test, no install needed
npm install       # only for the type checker
npm run check     # tsc --noEmit
```
