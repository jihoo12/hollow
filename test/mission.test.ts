import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import * as cli from "../src/cli.ts";
import * as graph from "../src/graph.ts";
import * as mission from "../src/mission.ts";
import { activateSession } from "../src/sessions.ts";
import * as web from "../src/web.ts";
import { fakeChat, invoke, tempDir, useEnv } from "./helpers.ts";

test("mission: Plan -> Execute -> Verify Fail -> Repair -> Review REVISE -> Auto-Fix -> Review APPROVE", async (t) => {
  const root = tempDir(t);
  let phaseCalls = 0;

  fakeChat(t, (messages) => {
    phaseCalls++;
    const sys = String(messages[0]?.content ?? "");
    const user = String(messages.find((m) => m.role === "user")?.content ?? "");
    const last = messages.at(-1)!;

    // 1. Planner calls submit_plan
    if (sys.includes("Planner phase")) {
      if (last.role === "tool") return { content: "Plan ready." };
      return {
        content: null,
        tool_calls: [
          {
            id: "p1",
            type: "function",
            function: {
              name: "submit_plan",
              arguments: JSON.stringify({
                summary: "Add fib() implementation and check edge cases",
                steps: [{ id: "impl", title: "Write fib.txt", prompt: "Create fib.txt" }],
                verify_commands: ["grep -q '^ok' fib.txt"],
              }),
            },
          },
        ],
      };
    }

    // 2. Executor intentionally writes buggy file (fails verify)
    if (user.includes("Current step (Write fib.txt)")) {
      fs.writeFileSync(path.join(root, "fib.txt"), "bad\n");
      return { content: "Wrote initial fib.txt" };
    }

    // 3. Repair from verify failure writes "ok" (still missing edge-case marker for reviewer)
    if (user.includes("Deterministic verification FAILED")) {
      fs.writeFileSync(path.join(root, "fib.txt"), "ok\n");
      return { content: "Fixed fib.txt to pass verify" };
    }

    // 4. Independent Reviewer: REVISE on first review, APPROVE after edge-case fix
    if (sys.includes("independent read-only adversarial reviewer")) {
      if (last.role === "tool") return { content: "Review submitted." };
      const content = fs.readFileSync(path.join(root, "fib.txt"), "utf8");
      if (!content.includes("edge-tested")) {
        return {
          content: null,
          tool_calls: [
            {
              id: "r1",
              type: "function",
              function: {
                name: "submit_review",
                arguments: JSON.stringify({
                  verdict: "REVISE",
                  summary: "Missing edge-case coverage",
                  issues: ["Add edge-tested marker to fib.txt"],
                }),
              },
            },
          ],
        };
      }
      return {
        content: null,
        tool_calls: [
          {
            id: "r2",
            type: "function",
            function: {
              name: "submit_review",
              arguments: JSON.stringify({
                verdict: "APPROVE",
                summary: "Solid implementation and verified.",
                issues: [],
              }),
            },
          },
        ],
      };
    }

    // 5. Auto-fix from reviewer issues
    if (user.includes("independent code review")) {
      fs.writeFileSync(path.join(root, "fib.txt"), "ok edge-tested\n");
      return { content: "Added edge-tested to fib.txt" };
    }

    return { content: "done" };
  });

  const seenPhases: mission.MissionPhase[] = [];
  const state = await mission.runMission("Implement fib cleanly", {
    cwd: root,
    system: "You are hollow.",
    reviewer: "hollow",
    maxRounds: 3,
    turnOptions: { baseUrl: "http://unused", apiKey: "k", model: "m", cwd: root },
    onUpdate: (s) => {
      if (seenPhases.at(-1) !== s.phase) seenPhases.push(s.phase);
    },
  });

  assert.equal(state.phase, "done");
  assert.ok(phaseCalls >= 6);
  assert.deepEqual(seenPhases, ["plan", "execute", "verify", "repair", "verify", "review", "repair", "verify", "review", "done"]);
  assert.equal(state.reviews.length, 2);
  assert.equal(state.reviews[0].verdict, "REVISE");
  assert.equal(state.reviews[1].verdict, "APPROVE");
  assert.match(state.final_report, /Mission Complete/);
  assert.match(state.final_report, /PASS `grep -q '\^ok' fib\.txt`/);
  assert.match(state.final_report, /APPROVE/);
});

test("mission: integrates seamlessly with existing .hollow/graph.json nodes", async (t) => {
  const root = tempDir(t);
  const g = graph.createGraph("cc", "Toy compiler", [
    { id: "lexer", title: "Lexer", description: "Tokenize", owns: ["src/lex/**"], contract: "lex()", verify: "test -f src/lex/lex.txt" },
  ]);
  await graph.saveGraph(g, root);

  fakeChat(t, (messages) => {
    const sys = String(messages[0]?.content ?? "");
    const user = String(messages.find((m) => m.role === "user")?.content ?? "");
    const last = messages.at(-1)!;
    if (sys.includes("Planner phase")) {
      if (last.role === "tool") return { content: "Planned." };
      return {
        content: null,
        tool_calls: [
          {
            id: "p1",
            type: "function",
            function: {
              name: "submit_plan",
              arguments: JSON.stringify({
                summary: "Implement lexer node",
                steps: [{ id: "s1", title: "Build lexer", prompt: "Create src/lex/lex.txt", node: "lexer" }],
                verify_commands: ["test -f src/lex/lex.txt"],
              }),
            },
          },
        ],
      };
    }
    if (user.includes("# Node: lexer")) {
      fs.mkdirSync(path.join(root, "src/lex"), { recursive: true });
      fs.writeFileSync(path.join(root, "src/lex/lex.txt"), "tokens\n");
      return { content: "Built lexer node" };
    }
    if (sys.includes("independent read-only adversarial reviewer")) {
      if (last.role === "tool") return { content: "Approved." };
      return {
        content: null,
        tool_calls: [
          {
            id: "r1",
            type: "function",
            function: { name: "submit_review", arguments: JSON.stringify({ verdict: "APPROVE", summary: "Looks good", issues: [] }) },
          },
        ],
      };
    }
    return { content: "ok" };
  });

  const graphEvents: graph.GraphEvent[] = [];
  const state = await mission.runMission("Build the lexer", {
    cwd: root,
    system: "You are hollow.",
    reviewer: "hollow",
    turnOptions: { baseUrl: "http://unused", apiKey: "k", model: "m", cwd: root },
    onGraphChange: (_g, ev) => { if (ev) graphEvents.push(ev); },
  });

  assert.equal(state.phase, "done");
  const saved = graph.loadGraph(root)!;
  assert.equal(saved.nodes[0].status, "green");
  assert.ok(graphEvents.some((e) => e.node === "lexer" && e.status === "green"));
});

test("mission: parseExternalVerdict parses JSON and heuristic REVISE replies", () => {
  const fromJson = mission.parseExternalVerdict('```json\n{"verdict":"REVISE","summary":"Bug in loop","issues":["Off-by-one at line 12"]}\n```');
  assert.equal(fromJson.verdict, "REVISE");
  assert.deepEqual(fromJson.issues, ["Off-by-one at line 12"]);

  const ok = mission.parseExternalVerdict('{"verdict":"APPROVE","summary":"Clean","issues":[]}');
  assert.equal(ok.verdict, "APPROVE");
  assert.deepEqual(ok.issues, []);

  const heuristic = mission.parseExternalVerdict("REVISE\n- Missing null check\n- Unhandled timeout");
  assert.equal(heuristic.verdict, "REVISE");
  assert.deepEqual(heuristic.issues, ["Missing null check", "Unhandled timeout"]);
});

test("mission: CLI --auto and Web UI POST /api/mission stream mission_state and save deliverable", async (t) => {
  const root = tempDir(t);
  useEnv(t, root, { OPENAI_API_KEY: "test" });
  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));

  const reply = (messages: { role: string; content?: string | null }[]) => {
    const sys = String(messages[0]?.content ?? "");
    const last = messages.at(-1)!;
    if (sys.includes("Planner phase")) {
      if (last.role === "tool") return { content: "Planned" };
      return {
        content: null,
        tool_calls: [{ id: "p1", type: "function" as const, function: { name: "submit_plan", arguments: JSON.stringify({ summary: "Create hello.txt", steps: [{ id: "s1", title: "Create hello", prompt: "Create hello.txt" }], verify_commands: ["test -f hello.txt"] }) } }],
      };
    }
    if (sys.includes("independent read-only adversarial reviewer")) {
      if (last.role === "tool") return { content: "Done" };
      return {
        content: null,
        tool_calls: [{ id: "r1", type: "function" as const, function: { name: "submit_review", arguments: JSON.stringify({ verdict: "APPROVE", summary: "All good", issues: [] }) } }],
      };
    }
    fs.writeFileSync(path.join(root, "hello.txt"), "hello\n");
    return { content: "Created hello.txt" };
  };

  fakeChat(t, reply);
  const cliRes = await invoke("--auto", "--reviewer", "hollow", "Create hello.txt");
  assert.equal(cliRes.code, 0, cliRes.err);
  assert.match(cliRes.out, /Mission Complete/);

  // Web UI POST /api/mission
  const args = cli.parseArgs(["--sessions-dir", path.join(root, "sessions"), "--profiles-dir", path.join(root, "profiles"), "--api-key", "k"]);
  const session = await activateSession(args, "api-key", null);
  const app = new web.WebApp(args, null, session);
  await app.serve(0);
  t.after(() => app.close());

  const events: { type: string; mission?: mission.MissionState }[] = [];
  const unsub = app.hub.subscribe((line) => events.push(JSON.parse(line)));
  t.after(unsub);

  const res = await fetch(`http://127.0.0.1:${app.port}/api/mission`, {
    method: "POST",
    headers: { "X-Hollow-Token": app.token, "Content-Type": "application/json" },
    body: JSON.stringify({ goal: "Verify hello.txt", reviewer: "hollow" }),
  });
  assert.equal(res.status, 202);
  await app.running;

  assert.ok(events.some((e) => e.type === "mission_state" && e.mission?.phase === "plan"));
  assert.ok(events.some((e) => e.type === "mission_state" && e.mission?.phase === "done"));
  assert.equal(app.session.messages.at(-1)?.role, "assistant");
  assert.match(String(app.session.messages.at(-1)?.content), /Mission Complete/);
});
