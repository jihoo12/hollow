import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import * as agent from "../src/agent.ts";
import * as cli from "../src/cli.ts";
import * as context from "../src/context.ts";
import * as ram from "../src/ram.ts";
import { Repl } from "../src/repl.ts";
import { newSession } from "../src/storage.ts";
import type { CacheState, Message, RamSlot, Session, ToolCall } from "../src/types.ts";
import { WebApp } from "../src/web.ts";
import { fakeChat, tempDir } from "./helpers.ts";

function call(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

test("ram: live file slots sync fresh from disk, slice line ranges, and reject workspace escapes", (t) => {
  const cwd = tempDir(t);
  const file = path.join(cwd, "src", "app.ts");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "line1\nline2\nline3\nline4\n");

  const slots: RamSlot[] = [];
  assert.throws(() => ram.mountFileSlot(slots, "../outside.txt", cwd), /stay inside/);

  const slot = ram.mountFileSlot(slots, "src/app.ts", cwd, { startLine: 2, endLine: 3 });
  const msgs: Message[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "fix line 2" },
  ];

  const first = ram.composeModelView(msgs, slots, cwd);
  // Pinned=false -> live file injected right before the final user message so prior history stays cached.
  assert.equal(first.payload.length, 3);
  assert.equal(first.payload[0].role, "system");
  assert.match(String(first.payload[1].content), /2 \| line2\n3 \| line3/);
  assert.doesNotMatch(String(first.payload[1].content), /line1/);
  assert.equal(first.payload[2].content, "fix line 2");

  // Edit on disk -> next composeModelView reads fresh content automatically with zero stale copies.
  fs.writeFileSync(file, "line1\nUPDATED\nline3\nline4\n");
  const second = ram.composeModelView(msgs, slots, cwd);
  assert.match(String(second.payload[1].content), /2 \| UPDATED/);
  assert.notEqual(first.hashes[1], second.hashes[1]);
  assert.equal(slot.path, "src/app.ts");
});

test("ram: pinned notes stay in the cached prefix and cache frontier tracks edits accurately", (t) => {
  const cwd = tempDir(t);
  const slots: RamSlot[] = [];
  ram.upsertNoteSlot(slots, { title: "Invariants", content: "Never break API compatibility", pinned: true });
  const messages: Message[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "turn 1" },
    { role: "assistant", content: "answer 1" },
    { role: "user", content: "turn 2" },
    { role: "assistant", content: "answer 2" },
  ];
  const session: Session = {
    ...newSession("fake", "api-key", messages),
    slots,
  };

  // Simulate an LLM call covering turn 1..2 (payload indices 0..5 including pinned RAM at index 1).
  const before = ram.composeModelView(messages, slots, cwd);
  assert.equal(before.sources[0].source, "system");
  assert.equal(before.sources[1].source, "pinned_ram");
  session.cache_state = ram.recordCacheState(before.hashes, { input_tokens: 1000, cached_tokens: 800 });

  // Append a new user turn below the cache frontier -> entire earlier prefix stays cached!
  messages.push({ role: "user", content: "turn 3" });
  const snap1 = ram.inspectRam(session, cwd, true);
  assert.equal(snap1.summary.matched_prefix_messages, 6);
  assert.equal(snap1.summary.cache_boundary_index, 4);
  assert.equal(snap1.summary.cache_hit_pct, 80);
  assert.equal(snap1.payload?.[1].cached, true); // pinned RAM is cached
  assert.equal(snap1.payload?.[6].cached, false); // new turn 3 is fresh

  // Editing below the frontier (index 5) leaves the cached prefix completely intact.
  ram.editMessageInPlace(messages, 5, "turn 3 edited");
  const snap2 = ram.inspectRam(session, cwd);
  assert.equal(snap2.summary.matched_prefix_messages, 6);

  // Editing above the frontier (index 2) shrinks the matched prefix cleanly to 0..2 (sys, pinned, msg#1).
  ram.editMessageInPlace(messages, 2, "answer 1 rewritten");
  const snap3 = ram.inspectRam(session, cwd);
  assert.equal(snap3.summary.matched_prefix_messages, 3);
  assert.equal(snap3.summary.cache_boundary_index, 1);
});

test("ram: muting and safe deletion preserve strict tool_call/tool_call_id pairing", (t) => {
  const cwd = tempDir(t);
  const messages: Message[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "inspect" },
    {
      role: "assistant",
      content: null,
      tool_calls: [call("c1", "read", { path: "a.ts" }), call("c2", "read", { path: "b.ts" })],
    },
    { role: "tool", tool_call_id: "c1", content: "A".repeat(4000) },
    { role: "tool", tool_call_id: "c2", content: "B".repeat(400) },
    { role: "assistant", content: "done" },
  ];

  // Mute just the bulky first tool output -> sibling tool call c2 stays intact & API valid!
  ram.setMessageMuted(messages, 3, true);
  const view1 = ram.composeModelView(messages, [], cwd).payload;
  assert.equal(view1.length, 6);
  assert.equal(view1[3].tool_call_id, "c1");
  assert.match(String(view1[3].content), /muted read output/);
  assert.equal(view1[4].content, "B".repeat(400));

  // Mute the whole assistant tool step -> assistant + both tool results are omitted cleanly.
  ram.setMessageMuted(messages, 2, true);
  const view2 = ram.composeModelView(messages, [], cwd).payload;
  assert.deepEqual(
    view2.map((m) => m.role),
    ["system", "user", "assistant"],
  );

  // Restore all, then safely delete just c1 tool result -> assistant.tool_calls trims to [c2].
  ram.unmuteAll(messages);
  ram.deleteMessageSafe(messages, 3);
  assert.equal(messages[2].tool_calls?.length, 1);
  assert.equal(messages[2].tool_calls?.[0].id, "c2");
});

test("ram: dedupeStaleReads, promoteReadToSlot, muteBulkyTools, and keepCodeDropDetour", (t) => {
  const cwd = tempDir(t);
  fs.writeFileSync(path.join(cwd, "a.ts"), "export const x = 1;\n");
  const slots: RamSlot[] = [];
  const messages: Message[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "check a.ts" },
    { role: "assistant", content: null, tool_calls: [call("r1", "read", { path: "a.ts" })] },
    { role: "tool", tool_call_id: "r1", content: "1 | export const x = 0;\n".repeat(120) },
    { role: "assistant", content: null, tool_calls: [call("r2", "read", { path: "a.ts" })] },
    { role: "tool", tool_call_id: "r2", content: "1 | export const x = 1;\n".repeat(120) },
    { role: "assistant", content: null, tool_calls: [call("b1", "bash", { command: "npm test" })] },
    { role: "tool", tool_call_id: "b1", content: "log line\n".repeat(900) },
    { role: "assistant", content: "Fixed x = 1 and tests pass." },
  ];

  // Dedupe mutes older read r1 while keeping latest read r2.
  const deduped = ram.dedupeStaleReads(messages, slots, cwd);
  assert.equal(deduped.mutedCount, 1);
  assert.equal(messages[3].muted, true);
  assert.equal(messages[5].muted, undefined);

  // Promoting r2 mounts a.ts live and mutes static r2 too!
  const promoted = ram.promoteReadToSlot(messages, slots, 5, cwd);
  assert.equal(promoted.slot.path, "a.ts");
  assert.equal(messages[5].muted, true);

  // Mute bulky old tool outputs (b1) without touching latest assistant message.
  const bulky = ram.muteBulkyTools(messages, 1000);
  assert.equal(bulky.mutedCount, 1);
  assert.equal(messages[7].muted, true);

  // Keep code, drop detour mutes range 1..8 and pins a checkpoint note.
  ram.unmuteAll(messages);
  const detour = ram.keepCodeDropDetour(messages, slots, 1, 8, cwd, "Detour fix");
  assert.equal(detour.mutedCount, 8);
  assert.equal(detour.note.title, "Detour fix");
  assert.match(detour.note.content ?? "", /Fixed x = 1/);
});

test("context tool: model mounts live files, pins notes, mutes blocks, and updates cache state in runTurn", async (t) => {
  const cwd = tempDir(t);
  fs.writeFileSync(path.join(cwd, "spec.md"), "# Spec\nKeep it minimal.\n");
  const slots: RamSlot[] = [];
  let cacheState: CacheState | undefined;
  let ramChanges = 0;

  let step = 0;
  fakeChat(t, (history) => {
    step++;
    if (step === 1) {
      return {
        content: null,
        tool_calls: [
          call("t1", "context", { action: "mount", path: "spec.md" }),
          call("t2", "context", { action: "pin", title: "Rule", content: "Zero bloat" }),
        ],
        usage: { input_tokens: 500, cached_tokens: 200 },
      };
    }
    // Step 2 must receive BOTH the pinned note and the live mounted spec.md!
    const joined = history.map((m) => String(m.content ?? "")).join("\n");
    assert.match(joined, /Zero bloat/);
    assert.match(joined, /Keep it minimal/);
    return { content: "Mounted and pinned.", usage: { input_tokens: 700, cached_tokens: 450 } };
  });

  const messages: Message[] = [{ role: "system", content: "sys" }];
  await agent.runTurn(messages, "mount spec", {
    baseUrl: "http://fake",
    apiKey: "k",
    model: "fake",
    cwd,
    ram: {
      slots,
      getCacheState: () => cacheState,
      onCacheUpdate: (next) => {
        cacheState = next;
      },
      onRamChange: () => {
        ramChanges++;
      },
    },
  });

  assert.equal(slots.length, 2);
  assert.equal(ramChanges, 2);
  assert.ok(cacheState);
  assert.equal(cacheState.cached_tokens, 450);
  assert.ok(cacheState.hashes.length >= 3);
  assert.match(context.apply(messages, { action: "ram" }, undefined, { slots, cwd, getCacheState: () => cacheState }), /Mounted slots:/);
});

test("web API & REPL: /api/ram, /api/ram/payload, /api/ram/files, and /mount /pin /mute", async (t) => {
  const dir = tempDir(t);
  const prevCwd = process.cwd();
  fs.writeFileSync(path.join(dir, "hello.ts"), "export const hi = 'hello';\n");
  process.chdir(dir);
  t.after(() => process.chdir(prevCwd));

  const args = cli.parseArgs([
    "--sessions-dir", path.join(dir, "sessions"),
    "--profiles-dir", path.join(dir, "profiles"),
    "--system", "sys",
    "-m", "fake",
  ]);
  const session = newSession("fake", "api-key", [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello back" },
  ]);
  const app = new WebApp(args, null, session);
  await app.serve(0);
  t.after(() => app.close());

  const req = async (method: string, urlPath: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${app.port}${urlPath}`, {
      method,
      headers: { "X-Hollow-Token": app.token, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json()) as any };
  };

  // List workspace files
  const filesRes = await req("GET", "/api/ram/files?q=hello");
  assert.equal(filesRes.status, 200);
  assert.deepEqual(filesRes.body.files, ["hello.ts"]);

  // Mount live file + pin note + mute message + edit message via /api/ram
  const m1 = await req("POST", "/api/ram", { action: "mount_file", path: "hello.ts" });
  assert.equal(m1.status, 200);
  assert.equal(m1.body.ram.summary.live_file_count, 1);

  const m2 = await req("POST", "/api/ram", { action: "upsert_note", title: "Goal", content: "Ship RAM workbench" });
  assert.equal(m2.status, 200);
  assert.equal(m2.body.ram.summary.note_count, 1);

  const m3 = await req("POST", "/api/ram", { action: "mute_message", index: 2, muted: true });
  assert.equal(m3.status, 200);
  assert.equal(m3.body.ram.summary.muted_count, 1);

  const m4 = await req("POST", "/api/ram", { action: "edit_message", index: 1, content: "hi edited" });
  assert.equal(m4.status, 200);
  assert.equal(m4.body.messages[0].content, "hi edited");

  // X-Ray payload reflects mounted file, pinned note, edited user msg, and excludes muted assistant msg
  const xray = await req("GET", "/api/ram/payload");
  assert.equal(xray.status, 200);
  const roles = xray.body.payload.map((p: { source: string; role: string }) => `${p.source}:${p.role}`);
  assert.deepEqual(roles, ["system:system", "pinned_ram:user", "live_ram:user", "message:user"]);

  // REPL commands work identically on a session
  const repl = new Repl(args, null, session);
  await repl.handle("/unmute all");
  assert.equal(session.messages[2].muted, undefined);
  await repl.handle("/pin Focus :: Keep core lean");
  assert.ok(ram.ensureSlots(session).some((s) => s.title === "Focus"));
});
