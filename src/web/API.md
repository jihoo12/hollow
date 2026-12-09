# hollow web UI API

This is the contract between a page and `hollow --web`. The built-in page (`index.html` next to this file)
uses exactly this API. To customize the UI without forking `index.html`, put `ui/custom.css` and/or
`ui/custom.js` in your profile's `ui/` folder (injected into the built-in page; assets in `ui/` are served
at `/_custom/<path>`). To replace the page completely, put `ui/index.html` in `ui/`: once `ui/index.html`
exists it is served at `/` instead of the built-in page.

## Files

- With `ui/index.html`, every file in `ui/` is served at its path (`ui/app.js` → `/app.js`), with no token needed.
- Without `ui/index.html`, if `ui/custom.css` or `ui/custom.js` exists, the built-in page is served with
  `/_custom/custom.css` and `/_custom/custom.js` injected automatically, and any sibling files in `ui/` are
  served under `/_custom/`.
- `/_safe/` always serves the unmodified built-in page, whatever `ui/` holds. If a UI or custom script breaks,
  the user can still talk to you there and you can fix it.
- Open pages reload by themselves when any file in `ui/` changes: hollow adds
  `<script src="/_hollow/live.js"></script>` to every HTML page it serves at `/`. Edits made during a running
  turn emit `ui_pending` and defer the reload (`ui_changed`) until the turn finishes; if the user is typing a
  draft, a Reload button is shown instead of discarding their text.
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
| POST | `/api/edit` | `{index, text}` | 202 `{ok: true}`: branches at the user message at `index` (it and the turns after it are kept as another branch), then runs `text` |
| GET | `/api/profile_diff` | | `{since: {created, label} \| null, files: [{path, status, diff}]}`: what `undo` would revert |
| POST | `/api/stop` | `{}` | `{stopping: bool}`: interrupts the turn (progress is saved) |
| POST | `/api/confirm` | `{id, allow}` | 200 or 409: answers a `confirm` event |
| POST | `/api/command` | `{action, value}` | the new state object (with `message` when the command reports something) |
| GET | `/api/ram/payload` | | Full WYSIWYG Working Memory snapshot including the exact `payload` array sent to the model |
| GET | `/api/ram/files?q=` | | `{files: [...]}`: workspace-relative file paths for mounting Live File Slots |
| POST | `/api/ram` | `{action, ...}` | Direct Working Memory mutation (`mount_file`, `mount_canvas`, `refresh_canvas`, `unmount`, `toggle_slot_mute`, `toggle_slot_pin`, `upsert_note`, `mute_message`, `mute_range`, `edit_message`, `delete_message`, `promote_read`, `dedupe_reads`, `mute_bulky`, `keep_code_drop_detour`, `unmute_all`); returns updated state |
| POST | `/api/tree/checkout` | `{id}` | the new state object: turn `id` becomes the head (the next message continues from it); other branches are kept |
| POST | `/api/tree/pos` | `{positions}` | `{ok: true}`: UI-only card coordinates for the conversation map (`Record<turnId, {x,y} \| null>`) |
| GET | `/api/canvas` | | `{canvas, lint}`: structured Research Canvas state and active lint issues |
| POST | `/api/canvas/ops` | `{ops}` | Apply ordered batch of `CanvasOp` items (`add`, `update`, `evidence`, `verdict`, `resolve`, `link`, `unlink`, `merge`, `remove`, `section`, `comment`); accepts `X-Hollow-Token` (human) or scoped `X-Hollow-Canvas-Token` (worker) |
| POST | `/api/canvas/pos` | `{positions}` | Persist UI-only card coordinates (`Record<id, {x,y} \| null>`) without bumping model rev |
| POST | `/api/canvas/export` | `{slug?}` | Export Living Report + claims + sources to `research/<slug>.md` and `.json` |
| GET | `/api/swarm` | | `{swarm}`: current Research Swarm workers and coordination board |
| POST | `/api/swarm/steer` | `{id, text}` | Queue a live steering instruction for a running worker (works mid-turn) |
| POST | `/api/swarm/kill` | `{id}` | Abort a running swarm worker (works mid-turn) |
| POST | `/api/swarm/post` | `{text, to?, refs?}` | Post a human coordination message to the swarm board (works mid-turn or idle) |
| POST | `/api/swarm/clear` | `{}` | Reset idle swarm workers and board |

Commands (`action`, with `value` as a string): `model` (name, empty = default), `effort` (none, low,
medium, high, xhigh, max, default), `profile` (switch), `new_profile` (copy the current profile under a new
name and switch), `confirm` ("1"/"0": ask before each bash command), `new_session`, `resume` (session ID or
prefix, empty = latest), `clear` (empty the conversation), `undo` (put the profile back as it was before the
latest change; `message` says what was reverted), `feedback` (`message` lists this session's turns with
the label implicit feedback gave each one). Commands return 409 while a turn runs.

**Conversation tree.** Every turn is a node (`T1`, `T2`, …). `messages` is the active path from the root to
`tree.head`, which is all the model sees. `tree.nodes` lists every turn: `{id, parent, active, prompt, reply,
tools, messages, index, created_at, pos?, tokens, label?, body}` (`index` is the turn's user message in `messages` when `active`;
`tokens` estimates the turn's own messages, so a path's context is the sum along it; `label` is the turn's implicit-feedback label
once it has one other than `pending`; `body` is the turn's messages for display).
`/api/edit` branches: the edited turn and the ones after it stay in the tree as another branch.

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
  "tree": {"head": "T1", "nodes": [{"id": "T1", "parent": null, "active": true, "prompt": "hi", "reply": "", "tools": 1, "messages": 3, "index": 1}]},
  "messages": [{"role": "user", "content": "hi", "turn": "T1", "index": 1},
               {"role": "assistant", "content": null, "tool_calls": [...], "index": 2},
               {"role": "tool", "tool_call_id": "call_1", "content": "...\n[exit_code=0]", "index": 3}],
  "sessions": [{"id": "...", "updated_at": "...", "messages": 4, "preview": "first question"}],
  "busy": false, "pending_confirm": null,
  "delegates": [{"name": "claude", "available": true, "model": null, "command": "claude"},
                {"name": "agy", "available": false, "model": null, "command": "agy"}]
}
```

**Delegation (`task`).** hollow is always the primary agent answering the user. When external coding CLIs
(`claude`, `agy`) are installed (`delegates`; `available` is false when their command isn't found), hollow
can delegate self-contained jobs to them on its own via the `task` tool (`agent: "claude" | "agy"`, optional
`readonly: true`). A sub-agent's work is kept for display as `subagent` (a list of messages, with `activity`
items `[{name, detail, result, subagent?}]` for external CLI tool calls) on the `tool` message of hollow's
`task` call.

`messages` has no system prompt; each message's `index` is its place in the session (the system prompt, when
there is one, is 0), which `/api/edit` takes. An assistant message's `tool_calls` are
`{id, type: "function", function: {name, arguments}}` where `arguments` is a JSON string (for bash:
`{"command": "..."}`); the matching `tool` message carries the output. `ui` is `"profile"` when `ui/index.html`
is served, `"layered"` when `ui/custom.css`/`ui/custom.js` is injected onto the built-in page, and `"builtin"`
otherwise. `pending_confirm` is the id of a confirm waiting for an answer.

## Events

Any event may carry `task`: it then belongs to that sub-agent (see `task_start`), not to the turn itself.

`/api/events` is a stream of `data: <json>` lines, each event followed by a blank line, with
`: keepalive` comments in between. `EventSource` can't send headers, so read it with `fetch` and a
stream reader (see the built-in page's `listen()`). A page that connects mid-turn first gets the turn's
events so far.

| type | fields | meaning |
| --- | --- | --- |
| `turn_start` | `text`, `from`? | a turn began with this user message; with `from`, it replaces the message at that index and everything after |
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
| `incomplete` | `reason`, `max_steps`, `summary` | the turn hit its step limit (`max_steps`); progress and any wrap-up summary are saved |
| `error` | `text` | the turn failed |
| `idle` | | the turn is over: fetch `/api/state` for the saved result |
| `ram_state` | `ram` | Working Memory (RAM) snapshot updated |
| `canvas_op` | `rev`, `author`, `channel`, `touched`, `summary`, `canvas`, `lint` | Research Canvas updated by lead, swarm worker, delegate, or human |
| `swarm_state` | `swarm` | Research Swarm worker status or message board updated |
| `ui_pending` | | files in `ui/` changed while a turn is running; reload is deferred until `idle` |
| `ui_changed` | | the files in `ui/` changed and the turn is idle (the live-reload script reloads the page) |

## Interactive widgets

In the built-in page, sandboxed `widget` / `d3` / `html` iframes receive theme updates (`hollow-theme`) and
can prefill the composer (without auto-sending) via `window.hollow.compose(text, { append })` or
`parent.postMessage({ type: "hollow-compose", text, append }, "*")`.
