# hollow web UI API

This is the contract between a page and `hollow --web`. The built-in page (`index.html` next to this file)
uses exactly this API. To build your own UI, put it in your profile's `ui/` folder: once `ui/index.html`
exists it is served at `/` instead of the built-in page.

## Files

- Every file in `ui/` is served at its path (`ui/app.js` → `/app.js`), with no token needed.
- `/_safe/` always serves the built-in page, whatever `ui/` holds. If a UI breaks, the user can still
  talk to you there and you can fix it.
- Open pages reload by themselves when any file in `ui/` changes: hollow adds
  `<script src="/_hollow/live.js"></script>` to every HTML page it serves from `ui/`. You don't need to
  do anything for that, but don't rely on page state surviving an edit.
- Pages are served with this Content-Security-Policy:
  `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'`.
  Inline scripts and styles work. Nothing loads from other origins (no CDNs): to use a library,
  save its file in `ui/`.

## Token

The URL hollow prints is `http://127.0.0.1:<port>/#token=<token>`. Every `/api/` request must send the
token in an `X-Hollow-Token` header. The live-reload script copies it from the URL fragment into
`sessionStorage["hollow-token"]`, so a page reads it like this:

```js
const fromHash = new URLSearchParams(location.hash.slice(1)).get("token");
if (fromHash) sessionStorage.setItem("hollow-token", fromHash);
const token = sessionStorage.getItem("hollow-token") || "";
const api = async (path, body) => {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "X-Hollow-Token": token, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || response.statusText);
  return data;
};
```

Errors come back as `{"error": "..."}` with status 400 (bad input), 401 (token), 404, or 409
(busy: a turn is running).

## Endpoints

| Method | Path | Body | Reply |
| --- | --- | --- | --- |
| GET | `/api/state` | | the state object below |
| GET | `/api/options` | | `{models: [{slug, name, efforts?}], efforts: [...], error?}`: what the account offers (may be slow) |
| GET | `/api/events` | | server-sent events (below) |
| POST | `/api/send` | `{text}` | 202 `{ok: true}`: starts a turn |
| POST | `/api/edit` | `{index, text}` | 202 `{ok: true}`: replaces the user message at `index` and everything after it, then runs `text` |
| GET | `/api/profile_diff` | | `{since: {created, label} \| null, files: [{path, status, diff}]}`: what `undo` would revert |
| POST | `/api/stop` | `{}` | `{stopping: bool}`: interrupts the turn (progress is saved) |
| POST | `/api/confirm` | `{id, allow}` | 200 or 409: answers a `confirm` event |
| POST | `/api/command` | `{action, value}` | the new state object (with `message` when the command reports something) |

Commands (`action`, with `value` as a string): `model` (name, empty = default), `effort` (none, low,
medium, high, xhigh, max, default), `profile` (switch), `new_profile` (copy the current profile under a new
name and switch), `confirm` ("1"/"0": ask before each bash command), `new_session`, `resume` (session ID or
prefix, empty = latest), `clear` (empty the conversation), `undo` (put the profile back as it was before the
latest change; `message` says what was reverted). Commands return 409 while a turn runs.

`/api/edit` only takes the index of a message the user wrote (`role: "user"`, not a context note the
assistant left). If the new turn fails before the model answers, the conversation is left as it was.
`status` in `profile_diff` is `added`, `modified` or `deleted`; `diff` is a unified diff of that file.

### State object

```json
{
  "session": {"id": "20261207-101500-a1b2c3d4", "saved": true},
  "model": "gpt-5.6-sol", "effort": "default", "efforts": ["none", "low", "medium", "high", "xhigh", "max"],
  "profile": "default", "profiles": ["default"], "ui": "profile",
  "auth_mode": "oauth", "confirm": false,
  "context_tokens": 1234, "context_warn": 100000,
  "messages": [{"role": "user", "content": "hi", "index": 1},
               {"role": "assistant", "content": null, "tool_calls": [...], "index": 2},
               {"role": "tool", "tool_call_id": "call_1", "content": "...\n[exit_code=0]", "index": 3}],
  "sessions": [{"id": "...", "updated_at": "...", "messages": 4, "preview": "first question"}],
  "busy": false, "pending_confirm": null,
  "participants": [{"name": "hollow", "available": true, "model": null, "command": ""},
                   {"name": "claude", "available": true, "model": null, "command": "claude"},
                   {"name": "agy", "available": false, "model": null, "command": "agy"}],
  "default_agent": "hollow"
}
```

**Group chat.** The conversation can include other agents (`participants`; `available` is false when their
command isn't installed). A message that @mentions agents (`@claude`, `@agy`, `@hollow`, `@all`) goes to them;
otherwise `default_agent` answers (the one the user addressed last). Another agent's reply is an assistant
message with `speaker` (its name) and `activity` (`[{name, detail, result}]`: its tool calls); hollow's own
messages have no `speaker`. A sub-agent's work is kept for display as `subagent` (a list of messages in the
same shape): on the `tool` message of hollow's `task` call, or on an `activity` item of claude's Task call.

`messages` has no system prompt; each message's `index` is its place in the session (the system prompt, when
there is one, is 0), which `/api/edit` takes. An assistant message's `tool_calls` are
`{id, type: "function", function: {name, arguments}}` where `arguments` is a JSON string (for bash:
`{"command": "..."}`); the matching `tool` message carries the output. `ui` is `"profile"` when `ui/` is
served, `"builtin"` otherwise. `pending_confirm` is the id of a confirm waiting for an answer.

## Events

Any event may carry `task`: it then belongs to that sub-agent (see `task_start`), not to the turn itself.

`/api/events` is a stream of `data: <json>` lines, each event followed by a blank line, with
`: keepalive` comments in between. `EventSource` can't send headers, so read it with `fetch` and a
stream reader (see the built-in page's `listen()`). A page that connects mid-turn first gets the turn's
events so far.

| type | fields | meaning |
| --- | --- | --- |
| `turn_start` | `text`, `from`? | a turn began with this user message; with `from`, it replaces the message at that index and everything after |
| `speaker` | `name` | this agent speaks now (`hollow`, `claude`, `agy`); the events that follow are its own, until the next `speaker` or `idle` |
| `text` | `text` | a piece of streamed model output |
| `text_end` | | the streamed output is complete |
| `message` | `text` | model output that was not streamed |
| `tool_call` | `name`, `detail` | a tool is about to run (`detail`: the bash command, a task's prompt, or the raw arguments) |
| `task_start` | `id`, `title` | a sub-agent starts (hollow's `task` tool, or claude's Task tool), run by the latest `tool_call`. Until `task_end`, its own events carry `task: <id>` |
| `task_end` | `task` | that sub-agent is done (the `tool_result` of the call that ran it follows) |
| `confirm` | `id` | waiting for `/api/confirm` before running it |
| `confirmed` | `id` | that question was answered (by any page) or dropped |
| `tool_result` | `name`, `result` | the tool's output |
| `notice` | `text` | a status line from the harness (retries, "progress saved") |
| `profile_changed` | `files` | the turn changed the profile: `[{path, status}]` (see `/api/profile_diff`) |
| `error` | `text` | the turn failed |
| `idle` | | the turn is over: fetch `/api/state` for the saved result |
| `ui_changed` | | the files in `ui/` changed (the live-reload script reloads the page) |
