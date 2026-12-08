import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import * as agent from "../src/agent.ts";
import * as canvasMod from "../src/canvas.ts";
import * as cli from "../src/cli.ts";
import * as delegates from "../src/delegates.ts";
import * as profiles from "../src/profiles.ts";
import * as ram from "../src/ram.ts";
import * as storage from "../src/storage.ts";
import * as swarmMod from "../src/swarm.ts";
import * as tools from "../src/tools.ts";
import * as web from "../src/web.ts";
import { capture, fakeChat, tempDir } from "./helpers.ts";

const fnCall = (id: string, name: string, args: unknown) => ({
  id,
  type: "function" as const,
  function: { name, arguments: JSON.stringify(args) },
});

test("canvas: $ref batch, evidence-gated verdicts, auto-contested, resolve & reopen", () => {
  const c = canvasMod.emptyCanvas();
  const lead: canvasMod.Author = { id: "lead", kind: "lead" };
  const scout: canvasMod.Author = { id: "worker:scout-1", kind: "worker" };
  const skeptic: canvasMod.Author = { id: "delegate:claude#skeptic-1", kind: "delegate" };

  // Verdict without supporting evidence is rejected, while valid ops in the same batch still succeed
  const r1 = canvasMod.applyBatch(
    c,
    [
      { op: "add", ref: "q", kind: "question", title: "Does X improve latency?" },
      { op: "add", ref: "c", kind: "claim", title: "X cuts p99 latency by 40%", parent: "$q" },
      { op: "verdict", claim: "$c", verdict: "supported", rationale: "Trust me", evidence: ["E99"] },
    ],
    { author: scout, channel: "tool" },
  );
  assert.equal(r1.results[0].ok, true);
  assert.equal(r1.results[1].ok, true);
  assert.equal(r1.results[2].ok, false);
  assert.match(r1.results[2].error!, /does not exist/);

  const claimId = r1.results[1].ids![0];
  assert.equal((c.nodes[claimId] as canvasMod.ClaimNode).status, "open");

  // Add source + supporting evidence + supported verdict
  const r2 = canvasMod.applyBatch(
    c,
    [
      { op: "add", ref: "s1", kind: "source", title: "Bench 2026", url: "https://example.com/bench/?utm_source=x" },
      { op: "evidence", ref: "e1", claim: claimId, stance: "supports", text: "p99 dropped from 100ms to 60ms", source: "$s1", locator: "Table 2" },
      { op: "verdict", claim: claimId, verdict: "supported", rationale: "Table 2 confirms 40% reduction", evidence: ["$e1"] },
    ],
    { author: scout, channel: "tool" },
  );
  assert.ok(r2.results.every((r) => r.ok));
  assert.equal((c.nodes[claimId] as canvasMod.ClaimNode).status, "supported");

  // Source deduplication normalizes URL (tracking params & trailing slash)
  const rDup = canvasMod.applyBatch(
    c,
    [{ op: "add", kind: "source", title: "Duplicate Bench", url: "https://EXAMPLE.COM/bench" }],
    { author: skeptic, channel: "fence" },
  );
  assert.equal(rDup.results[0].ids![0], r2.results[0].ids![0]);
  assert.match(rDup.results[0].note ?? "", /deduped source/);

  // Skeptic adds refuting evidence + refuted verdict -> auto-flips to contested!
  const r3 = canvasMod.applyBatch(
    c,
    [
      { op: "evidence", ref: "e2", claim: claimId, stance: "refutes", text: "Cold-cache runs regressed by 15%", locator: "Sec 4.2" },
      { op: "verdict", claim: claimId, verdict: "refuted", rationale: "Fails under cold cache", evidence: ["$e2"] },
    ],
    { author: skeptic, channel: "fence" },
  );
  assert.ok(r3.results.every((r) => r.ok));
  assert.equal((c.nodes[claimId] as canvasMod.ClaimNode).status, "contested");

  // Worker cannot call resolve; lead can
  const rDenied = canvasMod.applyBatch(
    c,
    [{ op: "resolve", claim: claimId, status: "supported", rationale: "Trying to override" }],
    { author: scout, channel: "tool" },
  );
  assert.equal(rDenied.results[0].ok, false);
  assert.match(rDenied.results[0].error!, /only lead or human/);

  const rResolved = canvasMod.applyBatch(
    c,
    [{ op: "resolve", claim: claimId, status: "supported", rationale: "Warm-cache workload is our target" }],
    { author: lead, channel: "tool" },
  );
  assert.equal(rResolved.results[0].ok, true);
  assert.equal((c.nodes[claimId] as canvasMod.ClaimNode).status, "supported");

  // New opposing verdict AFTER resolution reopens as contested
  const rReopen = canvasMod.applyBatch(
    c,
    [{ op: "verdict", claim: claimId, verdict: "refuted", rationale: "New production trace contradicts", evidence: [r3.results[0].ids![0]] }],
    { author: { id: "worker:diver-2", kind: "worker" }, channel: "tool" },
  );
  assert.equal(rReopen.results[0].ok, true);
  assert.equal((c.nodes[claimId] as canvasMod.ClaimNode).status, "contested");
});

test("canvas: merge tombstones, baseRev concurrency, stale report sections, journal replay & export", (t) => {
  const dir = tempDir(t);
  const jFile = path.join(dir, "sess.canvas.jsonl");
  const c = canvasMod.emptyCanvas();
  const lead: canvasMod.Author = { id: "lead", kind: "lead" };

  const b1 = canvasMod.applyBatch(
    c,
    [
      { op: "add", ref: "q", kind: "question", title: "How fast is SQLite WAL?" },
      { op: "add", ref: "c1", kind: "claim", title: "WAL allows concurrent readers during write", parent: "$q" },
      { op: "add", ref: "c2", kind: "claim", title: "Readers do not block writers in WAL mode", parent: "$q" },
      { op: "evidence", claim: "$c2", stance: "supports", text: "Official SQLite WAL docs" },
      { op: "section", heading: "Concurrency", body: "Key finding: [$c1] holds across workloads.", refs: ["$c1"] },
    ],
    { author: lead, channel: "tool", journalFile: jFile },
  );
  assert.ok(b1.results.every((r) => r.ok));
  const c1 = b1.results[1].ids![0];
  const c2 = b1.results[2].ids![0];
  assert.equal(canvasMod.sectionStale(c, c.report[0]).stale, false);

  // Merge c2 into c1: c2 becomes tombstone resolving to c1, evidence combined, section turns stale
  const b2 = canvasMod.applyBatch(c, [{ op: "merge", from: c2, to: c1 }], { author: lead, channel: "tool", journalFile: jFile });
  assert.equal(b2.results[0].ok, true);
  assert.equal(canvasMod.resolveNodeId(c, c2), c1);
  assert.equal((c.nodes[c1] as canvasMod.ClaimNode).evidence.length, 1);
  assert.equal(canvasMod.sectionStale(c, c.report[0]).stale, true);

  // Stale baseRev rejected on update
  const bStale = canvasMod.applyBatch(
    c,
    [{ op: "update", id: c1, title: "Outdated edit", baseRev: 1 }],
    { author: lead, channel: "tool", journalFile: jFile },
  );
  assert.equal(bStale.results[0].ok, false);
  assert.match(bStale.results[0].error!, /stale baseRev/);

  // Crash recovery via journal replay (including truncated trailing line tolerance)
  fs.appendFileSync(jFile, '{"rev":999,"broken":');
  const recovered = canvasMod.emptyCanvas();
  const replayed = canvasMod.replayJournal(recovered, jFile);
  assert.ok(replayed >= 6);
  assert.equal(recovered.rev, c.rev);
  assert.equal(canvasMod.resolveNodeId(recovered, c2), c1);

  // Export writes markdown & JSON safely under workspace research/
  const exported = canvasMod.exportCanvas(c, dir, "sqlite-wal");
  assert.equal(exported.mdPath, "research/sqlite-wal.md");
  assert.ok(fs.existsSync(path.join(dir, exported.mdPath)));
  assert.ok(fs.existsSync(path.join(dir, exported.jsonPath)));
  const md = fs.readFileSync(path.join(dir, exported.mdPath), "utf8");
  assert.match(md, /## Living Report/);
  assert.match(md, /## Claims & Evidence/);
});

test("canvas: nonce-gated delegate fence extraction ignores echoed examples", () => {
  const nonce = canvasMod.makeFenceNonce();
  const raw = [
    "Here is the echoed instruction (wrong nonce):",
    "```canvas-ops nonce=deadbeef",
    '{"ops":[{"op":"add","kind":"note","title":"SHOULD NOT APPLY"}]}',
    "```",
    "And here is my real finding:",
    `\`\`\`canvas-ops nonce=${nonce}`,
    '{"ops":[{"op":"add","kind":"claim","title":"Real verified finding"}]}',
    "```",
    "Summary done.",
  ].join("\n");

  const extracted = canvasMod.extractFenceOps(raw, nonce);
  assert.equal(extracted.blocks, 1);
  assert.equal(extracted.ops.length, 1);
  assert.equal(extracted.ops[0].title, "Real verified finding");
  assert.doesNotMatch(extracted.cleanedText, /Real verified finding/);
  assert.match(extracted.cleanedText, /Summary done\./);
});

test("canvas <-> RAM: live frontier mounts, frozen pinned snapshots, and compact frontier digest", () => {
  const c = canvasMod.emptyCanvas();
  canvasMod.applyBatch(
    c,
    [
      { op: "add", ref: "q", kind: "question", title: "Does Z work?" },
      { op: "add", ref: "c", kind: "claim", title: "Z works in v1", parent: "$q" },
    ],
    { author: { id: "lead", kind: "lead" }, channel: "tool" },
  );
  const slots = [] as ReturnType<typeof ram.ensureSlots>;
  const liveSlot = ram.mountCanvasSlot(slots, ["Q1"], c, { depth: 1, pinned: false });
  const pinnedSlot = ram.mountCanvasSlot(slots, ["C1"], c, { depth: 0, pinned: true });

  // Update C1 on canvas
  canvasMod.applyBatch(c, [{ op: "update", id: "C1", title: "Z works in v2" }], { author: { id: "lead", kind: "lead" }, channel: "tool" });

  const composed = ram.composeModelView(
    [{ role: "system", content: "sys" }, { role: "user", content: "hi" }],
    slots,
    process.cwd(),
    true,
    c,
  );
  const pinnedView = composed.slotViews.find((s) => s.id === pinnedSlot.id)!;
  const liveView = composed.slotViews.find((s) => s.id === liveSlot.id)!;
  assert.match(pinnedView.content!, /Z works in v1/); // frozen!
  assert.match(liveView.content!, /Z works in v2/); // live!
  assert.ok(composed.payload.some((m) => String(m.content).includes("[CANVAS rev=3")));

  // Refresh pinned snapshot
  ram.refreshCanvasSlot(slots, pinnedSlot.id, c);
  const composed2 = ram.composeModelView([{ role: "user", content: "hi" }], slots, process.cwd(), true, c);
  assert.match(composed2.slotViews.find((s) => s.id === pinnedSlot.id)!.content!, /Z works in v2/);
});

test("swarm: parallel hollow workers + external delegate write shared canvas, coordinate on board, and contest claims", async (t) => {
  const canvas = canvasMod.emptyCanvas();
  const swarmState = swarmMod.emptySwarm();
  canvasMod.applyBatch(canvas, [{ op: "add", kind: "question", title: "Is feature A safe?" }], {
    author: { id: "lead", kind: "lead" },
    channel: "tool",
  });

  // Mock external delegate (claude) returning a nonce-tagged canvas-ops fence!
  const origRunner = delegates.runners.cli;
  t.after(() => {
    delegates.runners.cli = origRunner;
  });
  delegates.runners.cli = async (_name, prompt) => {
    const m = prompt.match(/```canvas-ops nonce=([a-f0-9]+)/);
    assert.ok(m, "external delegate prompt must include per-run nonce");
    const nonce = m[1];
    return {
      text: [
        "Audited feature A and found a critical counterexample.",
        `\`\`\`canvas-ops nonce=${nonce}`,
        JSON.stringify({
          ops: [
            { op: "add", ref: "c", kind: "claim", title: "Feature A is safe under high load" },
            { op: "evidence", ref: "e", claim: "$c", stance: "refutes", text: "Deadlock observed at 10k RPS" },
            { op: "verdict", claim: "$c", verdict: "refuted", rationale: "Reproduced deadlock", evidence: ["$e"] },
          ],
        }),
        "```",
      ].join("\n"),
    };
  };

  let leadCalls = 0;
  let workerCalls = 0;
  fakeChat(t, (messages) => {
    const sys = String(messages[0]?.content ?? "");
    // Worker turn (scout)
    if (sys.includes('swarm worker "scout-1"')) {
      workerCalls++;
      if (workerCalls === 1) {
        return {
          tool_calls: [
            fnCall("w1", "canvas", {
              action: "apply",
              ops: [
                { op: "add", ref: "c", kind: "claim", title: "Feature A is safe under high load" },
                { op: "evidence", ref: "e", claim: "$c", stance: "supports", text: "Unit tests pass at 100 RPS" },
                { op: "verdict", claim: "$c", verdict: "supported", rationale: "Passed smoke test", evidence: ["$e"] },
              ],
            }),
            fnCall("w2", "board", { action: "post", text: "Added initial claim on Q1", refs: ["Q1"] }),
          ],
        };
      }
      return { content: "Scout done." };
    }
    // Lead turn
    leadCalls++;
    if (leadCalls === 1) {
      return {
        tool_calls: [
          fnCall("l1", "swarm", {
            action: "launch",
            goal: "Evaluate feature A safety",
            wait: true,
            workers: [
              { id: "scout-1", role: "scout", focus: "Q1", brief: "Gather positive evidence" },
              { id: "skeptic-claude", role: "skeptic", agent: "claude", focus: "Q1", brief: "Try to break feature A" },
            ],
          }),
        ],
      };
    }
    return { content: "Swarm finished and surfaced a contested claim." };
  });

  const messages: Array<{ role: string; content: string }> = [{ role: "system", content: "lead sys" }];
  await capture(() =>
    agent.runTurn(messages, "Research feature A", {
      baseUrl: "http://example.invalid/v1",
      apiKey: "test",
      model: "test-model",
      canvas: { canvas },
      swarm: { state: swarmState },
    }),
  );

  // Near-duplicate claim merged automatically across scout + claude skeptic, and opposing verdicts auto-contested it!
  const claims = canvasMod.activeNodes(canvas).filter((n): n is canvasMod.ClaimNode => n.kind === "claim");
  assert.equal(claims.length, 1);
  assert.equal(claims[0].status, "contested");
  assert.equal(claims[0].evidence.length, 2);
  assert.equal(swarmState.workers.length, 2);
  assert.ok(swarmState.workers.every((w) => w.status === "done"));
  assert.ok(swarmState.board.some((b) => b.from === "scout-1"));
});

test("web API: /api/canvas/*, scoped worker bridge token, RAM mount_canvas, and /api/swarm/*", async (t) => {
  const dir = tempDir(t);
  const args = cli.parseArgs(["--sessions-dir", path.join(dir, "sessions"), "--profiles-dir", path.join(dir, "profiles"), "--system", ""]);
  const session = storage.newSession("test-model", "api-key", []);
  const app = new web.WebApp(args, null, session);
  await app.serve(0);
  t.after(() => app.close());

  const base = `http://127.0.0.1:${app.port}`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const req = async (p: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: any }> => {
    const res = await fetch(base + p, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  const auth = { "X-Hollow-Token": app.token };

  // Human adds Question + Claim via /api/canvas/ops
  const added = await req(
    "/api/canvas/ops",
    {
      ops: [
        { op: "add", ref: "q", kind: "question", title: "Web API test?" },
        { op: "add", ref: "c", kind: "claim", title: "Web API works", parent: "$q" },
      ],
    },
    auth,
  );
  assert.equal(added.status, 200);
  assert.equal(added.data.canvas.rev, 2);

  // Persist UI-only drag position without bumping rev
  const posRes = await req("/api/canvas/pos", { positions: { Q1: { x: 120, y: 80 } } }, auth);
  assert.equal(posRes.status, 200);
  assert.equal(posRes.data.updated, 1);
  const got = await req("/api/canvas", undefined, auth);
  assert.equal(got.data.canvas.rev, 2);
  assert.deepEqual(got.data.canvas.nodes.Q1.pos, { x: 120, y: 80 });

  // Mount Canvas cluster to RAM
  const mounted = await req("/api/ram", { action: "mount_canvas", ids: ["Q1"], depth: 1, pinned: false }, auth);
  assert.equal(mounted.status, 200);
  assert.ok(mounted.data.ram.slots.some((s: { kind: string }) => s.kind === "canvas"));

  // Post to Swarm Board and verify GET /api/swarm
  const posted = await req("/api/swarm/post", { text: "Check Q1", refs: ["Q1"] }, auth);
  assert.equal(posted.status, 200);
  assert.equal(posted.data.swarm.board.length, 1);

  const cleared = await req("/api/swarm/clear", {}, auth);
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.swarm.board.length, 0);
});

test("default profile research tools (web_search, web_fetch) load cleanly and block SSRF", async () => {
  const loaded = await tools.loadTools(path.join(profiles.DEFAULT_PROFILES_DIR, "default"));
  assert.deepEqual(loaded.errors, []);
  assert.ok("web_search" in loaded.handlers);
  assert.ok("web_fetch" in loaded.handlers);
  const blocked = await loaded.handlers.web_fetch(
    { url: "http://127.0.0.1:8765/api/state" },
    { cwd: process.cwd(), timeout: 5, log: () => {} },
  );
  assert.match(String(blocked), /refusing to fetch private\/local host/);
});
