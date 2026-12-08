import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import * as agent from "../src/agent.ts";
import * as graph from "../src/graph.ts";
import * as web from "../src/web.ts";
import * as cli from "../src/cli.ts";
import { activateSession } from "../src/sessions.ts";
import { fakeChat, invoke, tempDir, useEnv } from "./helpers.ts";

test("graph: DAG validation catches cycles, unknown deps, and escaping owns patterns", () => {
  const valid = graph.createGraph("mini-cc", "Toy compiler", [
    { id: "lexer", description: "Tokenize", owns: ["src/lexer/**"], contract: "tokenize(src) -> Token[]" },
    { id: "parser", description: "Parse", deps: ["lexer"], owns: ["src/parser/**"], contract: "parse(tokens) -> AST" },
    { id: "codegen", description: "Emit x86", deps: ["parser"], owns: ["src/codegen/**"], contract: "emit(ast) -> asm" },
  ]);
  const levels = graph.topoLevels(valid);
  assert.deepEqual(
    levels.map((w) => w.map((n) => n.id)),
    [["lexer"], ["parser"], ["codegen"]],
  );
  assert.deepEqual([...graph.ancestorsOf(valid, "codegen")].sort(), ["lexer", "parser"]);
  assert.deepEqual([...graph.descendantsOf(valid, "lexer")].sort(), ["codegen", "parser"]);

  assert.throws(
    () =>
      graph.createGraph("cyclic", "", [
        { id: "a", description: "a", deps: ["b"], owns: ["a/**"], contract: "" },
        { id: "b", description: "b", deps: ["a"], owns: ["b/**"], contract: "" },
      ]),
    /cycle/i,
  );
  assert.throws(
    () =>
      graph.createGraph("unknown-dep", "", [
        { id: "a", description: "a", deps: ["ghost"], owns: ["a/**"], contract: "" },
      ]),
    /unknown node 'ghost'/i,
  );
  assert.throws(
    () =>
      graph.createGraph("escape", "", [
        { id: "a", description: "a", owns: ["../outside/**"], contract: "" },
      ]),
    /must stay inside/i,
  );
});

test("graph: ownership guard enforces owns globs and blocks symlink escape", (t) => {
  const root = tempDir(t);
  const outside = tempDir(t);
  fs.mkdirSync(path.join(root, "src", "regalloc"), { recursive: true });
  fs.mkdirSync(path.join(root, "src", "ir"), { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "nope");
  fs.symlinkSync(outside, path.join(root, "src", "regalloc", "escape"));

  assert.equal(graph.pathOwnedBy("src/regalloc/alloc.ts", ["src/regalloc/**"], root), true);
  assert.equal(graph.pathOwnedBy("src/ir/types.ts", ["src/regalloc/**"], root), false);
  assert.equal(graph.pathOwnedBy("../secret.txt", ["src/regalloc/**"], root), false);
  assert.equal(graph.pathOwnedBy("src/regalloc/escape/secret.txt", ["src/regalloc/**"], root), false);

  assert.equal(graph.ownsOverlap(["src/opt_cf/**"], ["src/opt_dce/**"]), false);
  assert.equal(graph.ownsOverlap(["src/ir/**"], ["src/ir/types.ts"]), true);

  const g = graph.createGraph("cc", "", [
    { id: "ir", description: "IR", owns: ["src/ir/**"], contract: "IRNode" },
    { id: "regalloc", description: "RegAlloc", deps: ["ir"], owns: ["src/regalloc/**"], contract: "alloc()" },
  ]);
  let wrote: string[] = [];
  const scoped = graph.makeScopedTools(
    {
      write: (args) => {
        wrote.push(String(args.path));
        return "ok";
      },
      edit: (args) => {
        wrote.push(String(args.path));
        return "ok";
      },
    },
    g,
    g.nodes[1],
    root,
  );
  const ctx = { cwd: root, timeout: 5, log: () => {} };
  assert.equal(scoped.handlers.write({ path: "src/regalloc/graph.ts", content: "x" }, ctx), "ok");
  assert.deepEqual(wrote, ["src/regalloc/graph.ts"]);

  const blocked = String(scoped.handlers.edit({ path: "src/ir/types.ts" }, ctx));
  assert.match(blocked, /outside node 'regalloc' ownership/);
  assert.match(blocked, /escalate\(to="ir"/);

  const badEsc = String(scoped.handlers.escalate({ to: "regalloc", reason: "self" }, ctx));
  assert.match(badEsc, /not an upstream dependency/);

  const okEsc = String(scoped.handlers.escalate({ to: "ir", reason: "need live_out field" }, ctx));
  assert.match(okEsc, /Escalation recorded: regalloc -> ir/);
  assert.deepEqual(scoped.getEscalation(), { to: "ir", reason: "need live_out field" });
});

test("graph: incremental build caches green nodes at 0 tokens and cascades downstream when a contract changes", async (t) => {
  const root = tempDir(t);
  const g = graph.createGraph("mini-cc", "3-stage compiler", [
    {
      id: "lexer",
      description: "Lexer",
      owns: ["src/lexer/**"],
      interface_files: ["src/lexer/tokens.txt"],
      contract: "tokens: IDENT, NUM",
      verify: "test -f src/lexer/tokens.txt",
    },
    {
      id: "parser",
      description: "Parser",
      deps: ["lexer"],
      owns: ["src/parser/**"],
      interface_files: ["src/parser/ast.txt"],
      contract: "ast: Expr v1",
      verify: "test -f src/parser/ast.txt",
    },
    {
      id: "codegen",
      description: "Codegen",
      deps: ["parser"],
      owns: ["src/codegen/**"],
      contract: "emit x86",
      verify: "grep -q v2 src/parser/ast.txt && grep -q v2 src/codegen/out.s || (grep -q v1 src/parser/ast.txt && grep -q v1 src/codegen/out.s)",
    },
  ]);
  await graph.saveGraph(g, root);

  const builtOrder: string[] = [];
  const executor: graph.NodeExecutor = async ({ node }) => {
    builtOrder.push(node.id);
    if (node.id === "lexer") {
      fs.mkdirSync(path.join(root, "src/lexer"), { recursive: true });
      fs.writeFileSync(path.join(root, "src/lexer/tokens.txt"), "IDENT NUM\n");
    } else if (node.id === "parser") {
      fs.mkdirSync(path.join(root, "src/parser"), { recursive: true });
      const ver = node.contract.includes("v2") ? "v2" : "v1";
      fs.writeFileSync(path.join(root, "src/parser/ast.txt"), `Expr ${ver}\n`);
    } else if (node.id === "codegen") {
      fs.mkdirSync(path.join(root, "src/codegen"), { recursive: true });
      const ast = fs.readFileSync(path.join(root, "src/parser/ast.txt"), "utf8");
      const ver = ast.includes("v2") ? "v2" : "v1";
      fs.writeFileSync(path.join(root, "src/codegen/out.s"), `; codegen ${ver}\n`);
    }
    return { summary: `built ${node.id}` };
  };

  // 1) Initial full build: all 3 build in topological order
  const first = await graph.buildGraph(g, root, executor);
  assert.deepEqual(first.built, ["lexer", "parser", "codegen"]);
  assert.deepEqual(first.cached, []);
  assert.deepEqual(builtOrder, ["lexer", "parser", "codegen"]);

  // 2) Second build with no changes: 100% cache hit (0 tokens!)
  builtOrder.length = 0;
  const second = await graph.buildGraph(g, root, executor);
  assert.deepEqual(second.built, []);
  assert.deepEqual(second.cached.sort(), ["codegen", "lexer", "parser"]);
  assert.deepEqual(builtOrder, []);

  // 3) Mutate parser's contract -> parser & codegen become stale, lexer stays green!
  g.nodes.find((n) => n.id === "parser")!.contract = "ast: Expr v2 (SIMD)";
  graph.refreshGraphState(g, root);
  assert.equal(g.nodes.find((n) => n.id === "lexer")!.status, "green");
  assert.equal(g.nodes.find((n) => n.id === "parser")!.status, "stale");
  assert.equal(g.nodes.find((n) => n.id === "codegen")!.status, "stale");

  const third = await graph.buildGraph(g, root, executor);
  assert.deepEqual(third.cached, ["lexer"]);
  assert.deepEqual(third.built, ["parser", "codegen"]);
  assert.match(fs.readFileSync(path.join(root, "src/codegen/out.s"), "utf8"), /v2/);
});

test("graph: upward contract escalation automatically rebuilds upstream and retries downstream", async (t) => {
  const root = tempDir(t);
  const g = graph.createGraph("cc-esc", "Escalation test", [
    {
      id: "ir",
      description: "SSA IR",
      owns: ["src/ir/**"],
      interface_files: ["src/ir/ir.txt"],
      contract: "IR v1",
      verify: "test -f src/ir/ir.txt",
    },
    {
      id: "regalloc",
      description: "Register Allocator",
      deps: ["ir"],
      owns: ["src/regalloc/**"],
      contract: "uses live_out from IR",
      verify: "grep -q live_out src/ir/ir.txt && test -f src/regalloc/ra.txt",
    },
  ]);
  await graph.saveGraph(g, root);

  const promptsSeen: Record<string, string[]> = { ir: [], regalloc: [] };
  let irHasLiveOut = false;

  const executor: graph.NodeExecutor = async ({ node, prompt }) => {
    promptsSeen[node.id].push(prompt);
    if (node.id === "ir") {
      fs.mkdirSync(path.join(root, "src/ir"), { recursive: true });
      if (prompt.includes("live_out")) {
        irHasLiveOut = true;
        fs.writeFileSync(path.join(root, "src/ir/ir.txt"), "IR v2 live_out\n");
        return { summary: "added live_out to IR", updatedContract: "IR v2 with live_out" };
      }
      fs.writeFileSync(path.join(root, "src/ir/ir.txt"), "IR v1\n");
      return { summary: "built IR v1" };
    }
    if (node.id === "regalloc") {
      if (!irHasLiveOut) {
        return {
          summary: "blocked: IR lacks live_out",
          escalated: { to: "ir", reason: "IRNode needs live_out set for register liveness" },
        };
      }
      fs.mkdirSync(path.join(root, "src/regalloc"), { recursive: true });
      fs.writeFileSync(path.join(root, "src/regalloc/ra.txt"), "allocated\n");
      return { summary: "built regalloc using live_out" };
    }
    return { summary: "ok" };
  };

  const report = await graph.buildGraph(g, root, executor);
  assert.equal(report.resolvedEscalations, 1);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.escalated, []);
  assert.equal(promptsSeen.ir.length, 2);
  assert.match(promptsSeen.ir[1], /Open Downstream Contract Escalations/);
  assert.match(promptsSeen.ir[1], /live_out/);
  assert.equal(g.nodes.every((n) => n.status === "green"), true);
  assert.equal(g.escalations.length, 1);
  assert.equal(g.escalations[0].status, "resolved");
});

test("graph: disjoint sibling nodes run in parallel waves while overlapping owns run sequentially", async (t) => {
  const root = tempDir(t);
  const g = graph.createGraph("parallel-opt", "", [
    { id: "ir", description: "IR", owns: ["src/ir/**"], contract: "IR", verify: "true" },
    { id: "opt-cf", description: "ConstFold", deps: ["ir"], owns: ["src/opt_cf/**"], contract: "CF", verify: "true" },
    { id: "opt-dce", description: "DCE", deps: ["ir"], owns: ["src/opt_dce/**"], contract: "DCE", verify: "true" },
  ]);
  await graph.saveGraph(g, root);

  let activeSiblings = 0;
  let peakSiblings = 0;
  const executor: graph.NodeExecutor = async ({ node }) => {
    if (node.id === "opt-cf" || node.id === "opt-dce") {
      activeSiblings++;
      peakSiblings = Math.max(peakSiblings, activeSiblings);
      await new Promise((r) => setTimeout(r, 40));
      activeSiblings--;
    }
    return { summary: `built ${node.id}` };
  };

  const report = await graph.buildGraph(g, root, executor, { concurrency: 2 });
  assert.equal(peakSiblings, 2);
  assert.equal(report.built.length, 3);
});

test("graph: agent loop exposes graph tool and executes isolated node builds end-to-end", async (t) => {
  const root = tempDir(t);
  fakeChat(
    t,
    // 1) Main agent calls graph(action="init")
    {
      content: null,
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: {
            name: "graph",
            arguments: JSON.stringify({
              action: "init",
              name: "toy-vm",
              goal: "Minimal bytecode VM",
              nodes: [
                { id: "vm", title: "Bytecode VM", description: "Execute ops", owns: ["src/vm/**"], contract: "run()", verify: "test -f src/vm/vm.txt" },
              ],
            }),
          },
        },
      ],
    },
    // 2) Main agent calls graph(action="build")
    {
      content: null,
      tool_calls: [
        {
          id: "c2",
          type: "function",
          function: { name: "graph", arguments: JSON.stringify({ action: "build" }) },
        },
      ],
    },
    // 3) Isolated node agent for "vm" runs bash to create src/vm/vm.txt
    {
      content: null,
      tool_calls: [
        {
          id: "n1",
          type: "function",
          function: { name: "bash", arguments: JSON.stringify({ command: "mkdir -p src/vm && echo vm > src/vm/vm.txt" }) },
        },
      ],
    },
    // 4) Isolated node agent finishes
    { content: "Implemented vm.txt and verified." },
    // 5) Main agent summarizes
    { content: "All nodes green!" },
  );

  const events: graph.GraphEvent[] = [];
  const messages = agent.buildInitialMessages("You are hollow.");
  await agent.runTurn(messages, "Create and build a toy-vm graph", {
    baseUrl: "http://unused",
    apiKey: "k",
    model: "m",
    cwd: root,
    onGraphChange: (_g, ev) => {
      if (ev) events.push(ev);
    },
  });

  assert.equal(messages.at(-1)?.content, "All nodes green!");
  const saved = graph.loadGraph(root);
  assert.ok(saved);
  assert.equal(saved.nodes[0].status, "green");
  assert.ok(events.some((e) => e.kind === "node_done" && e.node === "vm" && e.status === "green"));
});

test("graph: CLI --graph and --verify (0 tokens) plus Web UI /api/graph endpoints", async (t) => {
  const root = tempDir(t);
  useEnv(t, root);
  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));

  fs.mkdirSync(path.join(root, "src/core"), { recursive: true });
  fs.writeFileSync(path.join(root, "src/core/mod.txt"), "ok\n");
  const g = graph.createGraph("kernel", "Mini kernel", [
    { id: "boot", title: "Boot", description: "Boot", owns: ["src/core/**"], contract: "boot v1", verify: "test -f src/core/mod.txt" },
    { id: "mm", title: "Memory", description: "MM", deps: ["boot"], owns: ["src/mm/**"], contract: "mm v1", verify: "true" },
  ]);
  await graph.saveGraph(g, root);

  const statusRes = await invoke("--graph");
  assert.equal(statusRes.code, 0);
  assert.match(statusRes.out, /Graph: kernel/);
  assert.match(statusRes.out, /boot/);

  const verifyRes = await invoke("--verify");
  assert.equal(verifyRes.code, 0);
  assert.match(verifyRes.out, /PASS\s+boot/);
  assert.match(verifyRes.out, /PASS\s+mm/);

  // Web UI API endpoints & static graph.js
  const args = cli.parseArgs(["--sessions-dir", path.join(root, "sessions"), "--profiles-dir", path.join(root, "profiles"), "--api-key", "k"]);
  const session = await activateSession(args, "api-key", null);
  const app = new web.WebApp(args, null, session);
  await app.serve(0);
  t.after(() => app.close());

  const base = `http://127.0.0.1:${app.port}`;
  const headers = { "X-Hollow-Token": app.token, "Content-Type": "application/json" };

  const jsRes = await fetch(`${base}/graph.js`);
  assert.equal(jsRes.status, 200);
  assert.match(await jsRes.text(), /window\.GraphBoard/);

  const stateRes = await fetch(`${base}/api/state`, { headers });
  const stateJson = (await stateRes.json()) as { graph: graph.Graph };
  assert.equal(stateJson.graph.name, "kernel");
  assert.equal(stateJson.graph.nodes[0].status, "green");

  // Updating boot's contract via /api/graph/node marks boot & downstream mm stale
  const bootNode = stateJson.graph.nodes[0];
  const nodeRes = await fetch(`${base}/api/graph/node`, {
    method: "POST",
    headers,
    body: JSON.stringify({ node: { ...bootNode, contract: "boot v2 (multiboot2)" } }),
  });
  assert.equal(nodeRes.status, 200);
  const updated = (await nodeRes.json()) as { graph: graph.Graph };
  assert.equal(updated.graph.nodes.find((n) => n.id === "boot")!.status, "stale");
  assert.equal(updated.graph.nodes.find((n) => n.id === "mm")!.status, "stale");
});

test("graph: escalation preserves target instruction, keeps open target stale across refreshes, and tracks explicit build/ owns", async (t) => {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, "build"), { recursive: true });
  fs.writeFileSync(path.join(root, "build", "linker.ld"), "v1\n");

  const g = graph.createGraph("os", "", [
    { id: "linker", description: "Linker script", owns: ["build/linker.ld"], contract: "base=0x100000", verify: "test -f build/linker.ld" },
    { id: "kernel", description: "Kernel", deps: ["linker"], owns: ["src/kernel/**"], contract: "entry", verify: "true" },
  ]);
  await graph.verifyGraph(g, root);
  assert.equal(g.nodes[0].status, "green");

  // Editing an explicitly owned file inside build/ must mark the node stale (not skipped by SKIP_DIRS)
  fs.writeFileSync(path.join(root, "build", "linker.ld"), "v2\n");
  graph.refreshGraphState(g, root);
  assert.equal(g.nodes[0].status, "stale");

  // Re-verify green, then test open escalation target stays stale across repeated refreshes (no oscillation)
  await graph.verifyGraph(g, root);
  g.escalations.push({
    id: "esc-1",
    from: "kernel",
    to: "linker",
    reason: "need higher-half section",
    created_at: new Date().toISOString(),
    status: "open",
  });
  graph.refreshGraphState(g, root);
  assert.equal(g.nodes[0].status, "stale");
  graph.refreshGraphState(g, root);
  assert.equal(g.nodes[0].status, "stale");

  // Reset escalations and verify target instruction survives an escalation round-trip
  g.escalations = [];
  await graph.verifyGraph(g, root);
  const kernelPrompts: string[] = [];
  let escalatedOnce = false;
  const report = await graph.buildGraph(
    g,
    root,
    async ({ node, prompt }) => {
      if (node.id === "kernel") {
        kernelPrompts.push(prompt);
        if (!escalatedOnce) {
          escalatedOnce = true;
          return { summary: "need linker symbol", escalated: { to: "linker", reason: "export _kernel_end" } };
        }
      }
      return { summary: `built ${node.id}` };
    },
    { target: "kernel", instruction: "switch allocator to higher-half" },
  );
  assert.equal(report.resolvedEscalations, 1);
  assert.equal(kernelPrompts.length, 2);
  assert.match(kernelPrompts[1], /switch allocator to higher-half/);
});
