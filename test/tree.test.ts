import assert from "node:assert/strict";
import path from "node:path";
import { test, type TestContext } from "node:test";

import * as cli from "../src/cli.ts";
import * as feedback from "../src/feedback.ts";
import * as sessions from "../src/sessions.ts";
import * as storage from "../src/storage.ts";
import * as tree from "../src/tree.ts";
import type { Message } from "../src/types.ts";
import { capture, fakeChat, tempDir, useEnv } from "./helpers.ts";

function setup(t: TestContext) {
  const root = tempDir(t);
  useEnv(t, root, { OPENAI_API_KEY: "test" });
  const directory = path.join(root, "sessions");
  return { directory, args: cli.parseArgs(["--sessions-dir", directory]) };
}

const prompts = (messages: Message[]) => messages.filter((m) => m.role === "user").map((m) => m.content);

test("checkout swaps branches without losing either, and the model sees only the active path", async (t) => {
  const { directory, args } = setup(t);
  const session = await sessions.activateSession(args, "api-key", null);
  fakeChat(t, { content: "ok" });
  await capture(() => sessions.runSessionTurn(args, session, null, "one"));
  await capture(() => sessions.runSessionTurn(args, session, null, "two"));
  assert.deepEqual(prompts(session.messages), ["one", "two"]);

  await sessions.checkoutTurn(args, session, "api-key", "T1");
  assert.deepEqual(prompts(session.messages), ["one"]);
  const calls = fakeChat(t, { content: "ok" });
  await capture(() => sessions.runSessionTurn(args, session, null, "three"));
  assert.deepEqual(prompts(calls[0].messages), ["one", "three"]); // "two" costs nothing

  const saved = storage.loadSession(directory);
  const view = tree.view(saved.tree as tree.ConvTree, saved.messages);
  assert.equal(view.head, "T3");
  assert.deepEqual(
    view.nodes.map((n) => [n.id, n.parent, n.active]),
    [["T1", null, true], ["T2", "T1", false], ["T3", "T1", true]],
  );

  await sessions.checkoutTurn(args, saved, "api-key", "T2");
  assert.deepEqual(prompts(saved.messages), ["one", "two"]);
  assert.deepEqual(Object.keys((saved.tree as tree.ConvTree).stash), ["T3"]);
});

test("editing a message branches off instead of deleting the old turns", async (t) => {
  const { directory, args } = setup(t);
  const session = await sessions.activateSession(args, "api-key", null);
  fakeChat(t, { content: "ok" });
  await capture(() => sessions.runSessionTurn(args, session, null, "one"));
  await capture(() => sessions.runSessionTurn(args, session, null, "two"));
  const index = session.messages.findIndex((m) => m.content === "two");
  await capture(() => sessions.runSessionTurn(args, session, null, "two, better", undefined, { from: index }));

  const saved = storage.loadSession(directory);
  assert.deepEqual(prompts(saved.messages), ["one", "two, better"]);
  const view = tree.view(saved.tree as tree.ConvTree, saved.messages);
  assert.deepEqual(view.nodes.map((n) => [n.id, n.parent]), [["T1", null], ["T2", "T1"], ["T3", "T1"]]);
  assert.equal(view.nodes.find((n) => n.id === "T2")?.prompt, "two");
});

test("a session saved before trees gets one turn per user message", () => {
  const messages: Message[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "a" },
    { role: "assistant", content: "A" },
    { role: "user", content: "b" },
    { role: "assistant", content: "B" },
  ];
  const session = { ...storage.newSession("m", "api-key", messages) };
  const t = sessions.sessionTree(session);
  assert.deepEqual(Object.values(t.nodes).map((n) => [n.id, n.parent]), [["T1", null], ["T2", "T1"]]);
  assert.deepEqual(tree.segments(session.messages), [
    { id: "T1", start: 1, end: 3 },
    { id: "T2", start: 3, end: 5 },
  ]);
  const back = tree.checkout(t, session.messages, "T1");
  assert.deepEqual(back.map((m) => m.content), ["sys", "a", "A"]);
  assert.throws(() => tree.checkout(t, back, "T9"), /not found/);
});

test("the turn tag never reaches the model payload", async (t) => {
  const { args } = setup(t);
  const session = await sessions.activateSession(args, "api-key", null);
  fakeChat(t, { content: "ok" });
  await capture(() => sessions.runSessionTurn(args, session, null, "one"));
  assert.equal(session.messages.find((m) => m.role === "user")?.turn, "T1");
  const calls = fakeChat(t, { content: "ok" });
  await capture(() => sessions.runSessionTurn(args, session, null, "two"));
  assert.ok(calls[0].messages.every((m) => !("turn" in m)));
});

test("checking out no turn starts a new root next to the old conversation", async (t) => {
  const { directory, args } = setup(t);
  const session = await sessions.activateSession(args, "api-key", null);
  fakeChat(t, { content: "ok" });
  await capture(() => sessions.runSessionTurn(args, session, null, "one"));
  await sessions.checkoutTurn(args, session, "api-key", null);
  assert.deepEqual(prompts(session.messages), []);
  await capture(() => sessions.runSessionTurn(args, session, null, "other topic"));
  const saved = storage.loadSession(directory);
  const view = tree.view(saved.tree as tree.ConvTree, saved.messages);
  assert.deepEqual(view.nodes.map((n) => [n.id, n.parent, n.active]), [["T1", null, false], ["T2", null, true]]);
});

test("the tree view carries each turn's feedback label and tokens, also on a branch left behind", async (t) => {
  const { args } = setup(t);
  const session = await sessions.activateSession(args, "api-key", null);
  fakeChat(t, { content: "Answer one." });
  await capture(() => sessions.runSessionTurn(args, session, null, "summarize the log"));
  const index = session.messages.findIndex((m) => m.role === "user");
  fakeChat(t, { content: "Answer two." });
  await capture(() => sessions.runSessionTurn(args, session, null, "summarize only the errors", undefined, { from: index }));

  const turns = feedback.feedbackOf(session);
  assert.deepEqual(turns.map((turn) => turn.node), ["T1", "T2"]);
  const view = sessions.sessionTreeView(session);
  const byId = Object.fromEntries(view.nodes.map((n) => [n.id, n]));
  assert.equal(byId.T1.active, false);
  assert.equal(byId.T1.label, "retried");
  assert.equal(byId.T2.label, undefined); // still pending
  assert.ok((byId.T1.tokens ?? 0) > 0 && (byId.T2.tokens ?? 0) > 0);
  assert.equal(byId.T1.body, undefined);
});
