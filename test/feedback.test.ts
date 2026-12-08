import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";

import * as cli from "../src/cli.ts";
import * as distill from "../src/distill.ts";
import * as feedback from "../src/feedback.ts";
import * as sessions from "../src/sessions.ts";
import * as storage from "../src/storage.ts";
import { capture, fakeChat, invoke, scriptLines, tempDir, toolCall, useEnv } from "./helpers.ts";

/** A git repository to work in, with sessions kept outside it. */
function setup(t: TestContext) {
  const root = tempDir(t);
  useEnv(t, root, { OPENAI_API_KEY: "test" });
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: work, encoding: "utf8" });
  git("init", "-q");
  fs.writeFileSync(path.join(work, "README"), "x\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  const saved = process.cwd();
  process.chdir(work);
  t.after(() => process.chdir(saved));
  const directory = path.join(root, "sessions");
  const run = (...args: string[]) => invoke("--sessions-dir", directory, ...args);
  return { root, work, git, directory, run };
}

/** The model writes a file with bash, then says it is done. */
function writesFile(command: string, done = "Done.") {
  return [{ tool_calls: [toolCall("c1", command)] }, { content: done }];
}

test("reading the next message: corrections, thanks and re-asks", () => {
  assert.equal(feedback.replyTone("no, that's wrong"), "negative");
  assert.equal(feedback.replyTone("It still doesn't work"), "negative");
  assert.equal(feedback.replyTone("아니 그게 아니라 숫자로 정렬해야 해"), "negative");
  assert.equal(feedback.replyTone("다시 해줘"), "negative");
  assert.equal(feedback.replyTone("thanks! now add tests"), "positive");
  assert.equal(feedback.replyTone("고마워, 이제 README도 고쳐줘"), "positive");
  assert.equal(feedback.replyTone("now add a --verbose flag"), null);
  assert.equal(feedback.replyTone("Notes are in docs/"), null); // "no" only as a word

  const asked = "sort the version list numerically in versions.txt";
  assert.ok(feedback.similarity(asked, "sort versions.txt numerically, the version list") >= feedback.REPHRASE_THRESHOLD);
  assert.ok(feedback.similarity(asked, "write a haiku about autumn") < 0.2);
  assert.ok(feedback.similarity("버전 목록을 숫자 순서로 정렬해줘", "버전 목록 숫자 순서로 정렬해 줘") >= feedback.REPHRASE_THRESHOLD);
});

test("labels: the strongest signal names the turn", () => {
  const s = (kind: feedback.SignalKind): feedback.FeedbackSignal => ({ kind, weight: feedback.WEIGHTS[kind], phase: "after" });
  assert.deepEqual(feedback.labelFor([], false), { score: 0, label: "pending" });
  assert.deepEqual(feedback.labelFor([], true), { score: 0, label: "neutral" });
  assert.equal(feedback.labelFor([s("moved_on")], true).label, "accepted");
  assert.equal(feedback.labelFor([s("committed")], false).label, "accepted");
  assert.equal(feedback.labelFor([s("negative_reply")], true).label, "rejected");
  assert.equal(feedback.labelFor([s("interrupted"), s("edited_after")], true).label, "corrected");
  assert.equal(feedback.labelFor([s("edited_after"), s("rerun")], true).label, "retried");
});

test("a file the user fixed after the turn labels it corrected, with the user's diff", async (t) => {
  const { work, directory, run } = setup(t);
  fakeChat(t, ...writesFile("printf '1\\n10\\n2\\n' > sorted.txt"), { content: "Fixed." });
  scriptLines(t, [
    "sort the numbers in nums.txt into sorted.txt",
    () => {
      fs.writeFileSync(path.join(work, "sorted.txt"), "1\n2\n10\n"); // the user fixes it by hand
      return "no, sort them numerically";
    },
    "/feedback",
    "/quit",
  ]);
  const result = await run();
  assert.equal(result.code, 0, result.err);

  const session = storage.loadSession(directory);
  const [first, second] = feedback.feedbackOf(session);
  assert.equal(first.label, "corrected");
  assert.equal(first.final, true);
  assert.deepEqual(first.signals.map((s) => s.kind).sort(), ["edited_after", "negative_reply"]);
  const diff = first.signals.find((s) => s.kind === "edited_after")!.diff!;
  assert.match(diff, /^-10$/m);
  assert.match(diff, /^\+10$/m);
  assert.match(first.tools.join("\n"), /sorted\.txt/);
  assert.equal(second.label, "pending");
  assert.match(result.out, /corrected\s+-5\s+sort the numbers/);
});

test("committing the turn's files unchanged, then moving on, labels it accepted", async (t) => {
  const { git, directory, run } = setup(t);
  fakeChat(t, ...writesFile("printf 'hello\\n' > hello.txt"), { content: "Sure." });
  scriptLines(t, [
    "create hello.txt",
    () => {
      git("add", "hello.txt");
      git("commit", "-q", "-m", "add hello");
      return "now explain what a monad is";
    },
    "/quit",
  ]);
  assert.equal((await run()).code, 0);
  const [first] = feedback.feedbackOf(storage.loadSession(directory));
  assert.deepEqual(first.signals.map((s) => s.kind), ["committed", "moved_on"]);
  assert.equal(first.label, "accepted");
  assert.equal(first.score, 4);
});

test("asking the same thing again labels the turn rejected", async (t) => {
  const { directory, run } = setup(t);
  fakeChat(t, { content: "Here you go." });
  scriptLines(t, ["list the largest files in this folder", "list the largest files in the folder please", "/quit"]);
  assert.equal((await run()).code, 0);
  const [first] = feedback.feedbackOf(storage.loadSession(directory));
  assert.equal(first.label, "rejected");
  assert.deepEqual(first.signals.map((s) => s.kind), ["rephrased"]);
});

test("an edited and re-run message marks the dropped turn retried, and keeps its context", async (t) => {
  const { directory } = setup(t);
  const args = cli.parseArgs(["--sessions-dir", directory]);
  const session = await sessions.activateSession(args, "api-key", null);
  fakeChat(t, { content: "Answer one." });
  await capture(() => sessions.runSessionTurn(args, session, null, "summarize the log"));
  const index = session.messages.findIndex((m) => m.role === "user");
  fakeChat(t, { content: "Answer two." });
  await capture(() => sessions.runSessionTurn(args, session, null, "summarize only the errors in the log", undefined, { from: index }));

  const [dropped, rerun] = feedback.feedbackOf(storage.loadSession(directory));
  assert.equal(dropped.label, "retried");
  assert.equal(dropped.index, -1);
  assert.equal(dropped.prompt, "summarize the log");
  assert.equal(dropped.reply, "Answer one.");
  assert.match(dropped.signals[0].detail ?? "", /only the errors/);
  assert.equal(rerun.prompt, "summarize only the errors in the log");
  assert.equal(rerun.label, "pending");
});

test("a failed save leaves the session's feedback as it was", async (t) => {
  const { directory } = setup(t);
  const args = cli.parseArgs(["--sessions-dir", directory]);
  const session = await sessions.activateSession(args, "api-key", null);
  fakeChat(t, { content: "ok" });
  await capture(() => sessions.runSessionTurn(args, session, null, "first"));
  const before = structuredClone(session.feedback);
  t.mock.method(fs, "renameSync", () => {
    throw new Error("disk error");
  });
  await capture(() => assert.rejects(sessions.runSessionTurn(args, session, null, "no, again"), /disk error/));
  t.mock.restoreAll();
  assert.deepEqual(session.feedback, before);
});

test("--feedback reports labels, and --harvest distills negative turns once, with the user's correction", async (t) => {
  const { root, work, directory, run } = setup(t);
  fakeChat(t, ...writesFile("printf 'b\\na\\n' > out.txt"), { content: "ok" });
  scriptLines(t, [
    "sort the lines of in.txt into out.txt",
    () => {
      fs.writeFileSync(path.join(work, "out.txt"), "a\nb\n");
      return "thanks";
    },
    "/quit",
  ]);
  assert.equal((await run()).code, 0);

  const report = await run("--feedback");
  assert.equal(report.code, 0);
  assert.match(report.out, /2 turns: .*corrected 1/);
  assert.match(report.out, /1 negative, 1 not yet harvested/);

  const outputDir = path.join(root, "distilled");
  const seen: distill.SessionFailureSignals[] = [];
  const args = cli.parseArgs(["--sessions-dir", directory]);
  const outcomes = await distill.harvestFeedback(args, null, {
    outputDir,
    synthesizer: async (signals) => {
      seen.push(signals);
      return {
        slug: "sort-lines",
        failureMode: "left lines unsorted",
        rationale: "user re-sorted the output",
        split: "train",
        setup: "printf 'b\\na\\n' > in.txt",
        check: "test \"$(cat out.txt)\" = \"$(printf 'a\\nb')\"",
        prompt: "Sort the lines of in.txt into out.txt.",
      };
    },
  });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].result?.saved, true, outcomes[0].result?.validity.reason);
  assert.ok(fs.existsSync(path.join(outputDir, "sort-lines.md")));
  const evidence = seen[0].feedback.join("\n");
  assert.match(evidence, /Label: corrected/);
  assert.match(evidence, /Human correction/);
  assert.match(evidence, /^\+b$/m);

  const marked = feedback.feedbackOf(storage.loadSession(directory))[0];
  assert.ok(marked.harvested?.file?.endsWith("sort-lines.md"));
  assert.equal((await distill.harvestFeedback(args, null, { outputDir })).length, 0); // only once
  assert.match((await run("--feedback")).out, /\[harvested\]/);
});

test("/undo of the profile marks the turn that changed it, and is saved right away", async (t) => {
  const { directory, run } = setup(t);
  fakeChat(t, ...writesFile(`echo 'Always answer in haiku.' >> "$HOLLOW_PROFILES_DIR/default/PROMPT.md"`));
  scriptLines(t, ["make your answers more poetic", "/undo", "/quit"]);
  const result = await run();
  assert.equal(result.code, 0, result.err);
  assert.match(result.err, /Reverted/);
  const [turn] = feedback.feedbackOf(storage.loadSession(directory));
  assert.equal(turn.profile_changed, true);
  assert.deepEqual(turn.signals.map((s) => s.kind), ["profile_undo"]);
  assert.equal(turn.label, "rejected");
});
