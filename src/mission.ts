/**
 * Autopilot / Autonomous Mission Engine:
 *   Rough 1-line goal -> Plan -> Isolated Execute (using DAG if present) -> Deterministic Verify
 *   -> Independent Adversarial Review (claude/agy or clean hollow) -> Auto-Repair Loop -> Crisp Deliverable.
 *
 * The user never micromanages nodes or prompts. The engine drives the work end-to-end until real
 * checks and an independent reviewer approve, or maxRounds is reached.
 */

import crypto from "node:crypto";

import { isInterrupt, throwIfAborted } from "./abort.ts";
import * as agent from "./agent.ts";
import { isExternalAgent, listDelegatesFrom, runDelegateTask, type ExternalAgent } from "./delegates.ts";
import * as graph from "./graph.ts";
import * as tools from "./tools.ts";
import type { Handlers, Message, ToolArgs, ToolSpec } from "./types.ts";
import { errorText, isRecord } from "./types.ts";
import * as ui from "./ui.ts";

export type MissionPhase = "plan" | "execute" | "verify" | "review" | "repair" | "done" | "failed";

export interface MissionStep {
  id: string;
  title: string;
  prompt: string;
  node?: string | null;
  verify?: string;
}

export interface MissionPlan {
  summary: string;
  steps: MissionStep[];
  verify_commands: string[];
}

export interface CheckResult {
  command: string;
  passed: boolean;
  output: string;
}

export interface ReviewEntry {
  round: number;
  reviewer: string;
  verdict: "APPROVE" | "REVISE";
  summary: string;
  issues: string[];
}

export interface MissionState {
  id: string;
  goal: string;
  phase: MissionPhase;
  round: number;
  max_rounds: number;
  plan: MissionPlan | null;
  active_step: string | null;
  completed_steps: string[];
  checks: CheckResult[];
  reviews: ReviewEntry[];
  final_report: string;
  stats: agent.TurnStats;
  elapsed_sec: number;
  error?: string;
}

export interface MissionOptions {
  turnOptions: agent.TurnOptions;
  system: string;
  cwd?: string;
  maxRounds?: number;
  reviewer?: "auto" | "hollow" | "claude" | "agy";
  profileConfig?: Record<string, unknown>;
  signal?: AbortSignal;
  onUpdate?: (state: MissionState) => void;
  onGraphChange?: (g: graph.Graph, event?: graph.GraphEvent) => void;
}

const SUBMIT_PLAN_SPEC: ToolSpec = {
  type: "function",
  function: {
    name: "submit_plan",
    description:
      "Submit the concise execution plan and deterministic verification commands for this autonomous mission, then stop.",
    parameters: {
      type: "object",
      properties: {
        summary: { type: "string", description: "1-2 sentence concrete summary of what will be built or fixed." },
        steps: {
          type: "array",
          description:
            "Ordered execution steps (1 step for focused tasks; 2-6 steps for multi-module tasks). " +
            "Each step runs in a fresh isolated context so make every prompt complete and self-contained.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Short slug id (e.g. 'step-1', 'borrow-diag')." },
              title: { type: "string", description: "Short imperative step title." },
              prompt: { type: "string", description: "Complete, self-contained instructions (exact files, design, constraints)." },
              node: { type: "string", description: "Optional Architecture DAG node id from .hollow/graph.json if this step maps cleanly to one node." },
              verify: { type: "string", description: "Optional fast shell command to check this step." },
            },
            required: ["id", "title", "prompt"],
          },
        },
        verify_commands: {
          type: "array",
          items: { type: "string" },
          description: "Authoritative shell commands (tests, typecheck, build, lint) that MUST exit 0 before the mission can finish.",
        },
      },
      required: ["summary", "steps", "verify_commands"],
    },
  },
};

const SUBMIT_REVIEW_SPEC: ToolSpec = {
  type: "function",
  function: {
    name: "submit_review",
    description: "Submit your final independent code review verdict (APPROVE or REVISE with concrete issues), then stop.",
    parameters: {
      type: "object",
      properties: {
        verdict: { type: "string", enum: ["APPROVE", "REVISE"] },
        summary: { type: "string", description: "1-2 sentence overall assessment." },
        issues: {
          type: "array",
          items: { type: "string" },
          description: "Concrete bugs, missing requirements, edge cases, or regressions that MUST be fixed (empty when APPROVE).",
        },
      },
      required: ["verdict", "summary", "issues"],
    },
  },
};

const exitCodeOf = (output: string) => Number(/\[exit_code=(-?\d+)\]$/.exec(output)?.[1] ?? NaN);

function lastAssistantText(messages: Message[], from: number): string {
  const said = messages.slice(from).filter((m) => m.role === "assistant" && m.content);
  return said.length ? String(said[said.length - 1].content).trim() : "";
}

async function runShellCheck(command: string, options: { cwd: string; timeout: number; confirm?: boolean; signal?: AbortSignal }): Promise<CheckResult> {
  let output: string;
  if (options.confirm) {
    output = await tools.executeTool("bash", JSON.stringify({ command }), {
      timeout: options.timeout,
      confirm: true,
      signal: options.signal,
      cwd: options.cwd,
    });
    const passed = output !== "[denied by user]" && exitCodeOf(output) === 0;
    return { command, passed, output: output.slice(-3000) };
  }
  output = await tools.runBash(command, options.timeout, options.signal, options.cwd);
  return { command, passed: exitCodeOf(output) === 0, output: output.slice(-3000) };
}

/** Collect a compact git diff + status snapshot for independent review (0 tokens). */
async function collectDiffSnapshot(cwd: string, signal?: AbortSignal): Promise<{ stat: string; diff: string; status: string }> {
  const statusOut = await tools.runBash("git status --short 2>/dev/null || true", 10, signal, cwd);
  const statOut = await tools.runBash("git diff --stat HEAD 2>/dev/null || git diff --stat 2>/dev/null || true", 10, signal, cwd);
  const diffOut = await tools.runBash("git diff HEAD 2>/dev/null || git diff 2>/dev/null || true", 15, signal, cwd);
  const stripExit = (s: string) => s.replace(/\n?\[exit_code=-?\d+\]$/, "").trim();
  return {
    status: stripExit(statusOut).slice(0, 2000),
    stat: stripExit(statOut).slice(0, 2500),
    diff: stripExit(diffOut).slice(0, 14000),
  };
}

/** Parse a review verdict from an external CLI's freeform/JSON reply. */
export function parseExternalVerdict(text: string): { verdict: "APPROVE" | "REVISE"; summary: string; issues: string[] } {
  const trimmed = text.trim();
  // Try fenced JSON block or raw JSON first
  const jsonMatch = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/i.exec(trimmed) || /(\{[\s\S]*"verdict"[\s\S]*\})/.exec(trimmed);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[1]);
      if (isRecord(parsed)) {
        const rawVerdict = String(parsed.verdict ?? "").toUpperCase();
        const verdict: "APPROVE" | "REVISE" = rawVerdict.includes("REVISE") ? "REVISE" : "APPROVE";
        const summary = typeof parsed.summary === "string" && parsed.summary.trim() ? parsed.summary.trim() : trimmed.slice(0, 300);
        const issues = Array.isArray(parsed.issues) ? parsed.issues.map(String).filter((s) => s.trim()) : [];
        return { verdict: verdict === "REVISE" || issues.length ? "REVISE" : "APPROVE", summary, issues };
      }
    } catch {
      // fall through to heuristic
    }
  }
  const upper = trimmed.toUpperCase();
  if (/\bREVISE\b/.test(upper) && !/\bVERDICT\s*:\s*APPROVE\b/.test(upper)) {
    const bullets = trimmed
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^[-*•\d.]+\s+/.test(l))
      .map((l) => l.replace(/^[-*•\d.]+\s+/, ""))
      .slice(0, 8);
    return { verdict: "REVISE", summary: trimmed.split("\n")[0].slice(0, 240), issues: bullets.length ? bullets : [trimmed.slice(0, 600)] };
  }
  return { verdict: "APPROVE", summary: trimmed.split("\n")[0].slice(0, 240) || "Approved", issues: [] };
}

function pickReviewer(requested: MissionOptions["reviewer"], profileConfig: Record<string, unknown> = {}): "hollow" | ExternalAgent {
  if (requested === "hollow") return "hollow";
  if (requested === "claude" || requested === "agy") {
    const found = listDelegatesFrom(profileConfig).find((d) => d.name === requested && d.available);
    return found ? requested : "hollow";
  }
  // "auto": prefer an installed external model family for genuinely independent review
  const available = listDelegatesFrom(profileConfig).filter((d) => d.available);
  if (available.length) return available[0].name;
  return "hollow";
}

function normalizePlan(raw: ToolArgs, fallbackGoal: string, existingGraph: graph.Graph | null): MissionPlan {
  const validNodes = existingGraph ? graph.nodeMap(existingGraph) : new Map();
  const summary = typeof raw.summary === "string" && raw.summary.trim() ? raw.summary.trim() : fallbackGoal;
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  const steps: MissionStep[] = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const item = rawSteps[i];
    if (!isRecord(item)) continue;
    const prompt = typeof item.prompt === "string" ? item.prompt.trim() : "";
    if (!prompt) continue;
    const node = typeof item.node === "string" && validNodes.has(item.node.trim().toLowerCase())
      ? item.node.trim().toLowerCase()
      : null;
    steps.push({
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `step-${i + 1}`,
      title: typeof item.title === "string" && item.title.trim() ? item.title.trim() : `Step ${i + 1}`,
      prompt,
      ...(node ? { node } : {}),
      ...(typeof item.verify === "string" && item.verify.trim() ? { verify: item.verify.trim() } : {}),
    });
  }
  if (!steps.length) {
    steps.push({ id: "step-1", title: "Implement goal", prompt: fallbackGoal });
  }
  const verifyCommands = Array.isArray(raw.verify_commands)
    ? [...new Set(raw.verify_commands.map((c) => String(c).trim()).filter(Boolean))]
    : [];
  return { summary, steps, verify_commands: verifyCommands };
}

function formatFinalReport(state: MissionState, diffStat: string): string {
  const lines: string[] = [];
  const ok = state.phase === "done";
  lines.push(ok ? `## Mission Complete` : `## Mission Stopped (${state.error || "needs attention"})`);
  if (state.plan?.summary) lines.push("", state.plan.summary);

  if (state.completed_steps.length) {
    lines.push("", "### Completed Work");
    for (const step of state.plan?.steps ?? []) {
      const done = state.completed_steps.includes(step.id);
      lines.push(`- ${done ? "✓" : "○"} **${step.title}**${step.node ? ` (\`${step.node}\`)` : ""}`);
    }
  }

  if (diffStat) {
    lines.push("", "### Changes", "```", diffStat, "```");
  }

  if (state.checks.length) {
    lines.push("", "### Verification");
    for (const c of state.checks) {
      lines.push(`- ${c.passed ? "PASS" : "FAIL"} \`${c.command}\``);
    }
  }

  if (state.reviews.length) {
    lines.push("", "### Independent Review");
    for (const r of state.reviews) {
      lines.push(`- Round ${r.round} (${r.reviewer}): **${r.verdict}** — ${r.summary}`);
      for (const issue of r.issues) lines.push(`  - ${issue}`);
    }
  }

  const s = state.stats;
  const cachePct = s.inputTokens > 0 ? `${Math.round((s.cachedTokens / s.inputTokens) * 100)}%` : "-";
  lines.push(
    "",
    `_Autopilot: ${state.elapsed_sec}s · ${s.steps} steps · ${s.toolCalls} tool calls · ${s.inputTokens.toLocaleString("en-US")} in (${cachePct} cached) · ${s.outputTokens.toLocaleString("en-US")} out_`,
  );
  return lines.join("\n");
}

/**
 * Run a full autonomous mission end-to-end:
 * Plan -> Isolated Execute -> Deterministic Verify -> Adversarial Review -> Auto-Repair -> Deliverable.
 */
export async function runMission(goal: string, options: MissionOptions): Promise<MissionState> {
  const cwd = options.cwd ?? options.turnOptions.cwd ?? process.cwd();
  const maxRounds = Math.max(1, options.maxRounds ?? 3);
  const started = performance.now();
  const stats = options.turnOptions.stats ?? agent.newStats();
  const state: MissionState = {
    id: `m-${crypto.randomBytes(4).toString("hex")}`,
    goal: goal.trim(),
    phase: "plan",
    round: 0,
    max_rounds: maxRounds,
    plan: null,
    active_step: null,
    completed_steps: [],
    checks: [],
    reviews: [],
    final_report: "",
    stats,
    elapsed_sec: 0,
  };

  const emit = () => {
    state.elapsed_sec = Math.round((performance.now() - started) / 100) / 10;
    options.onUpdate?.(structuredClone(state));
  };
  const out = ui.current();

  const existingGraph = (() => {
    try {
      const g = graph.loadGraph(cwd);
      if (g) graph.refreshGraphState(g, cwd);
      return g;
    } catch {
      return null;
    }
  })();

  const baseTurnOpts: agent.TurnOptions = {
    ...options.turnOptions,
    cwd,
    signal: options.signal,
    stats,
  };

  try {
    // ---- Phase 1: Orient & Plan (read-only) ----------------------------------------------------
    throwIfAborted(options.signal);
    state.phase = "plan";
    emit();
    out.notice("autopilot [1/4]: inspecting codebase & planning...");

    let submittedPlan: MissionPlan | null = null;
    const planRefresh: agent.Refresh = async () => {
      const loaded = baseTurnOpts.refresh
        ? await baseTurnOpts.refresh()
        : { system: options.system, specs: tools.TOOLS, handlers: {} };
      const specs = loaded.specs.filter((s) => s.function.name !== "write" && s.function.name !== "edit");
      const handlers: Handlers = Object.fromEntries(
        Object.entries(loaded.handlers).filter(([name]) => name !== "write" && name !== "edit"),
      );
      handlers.submit_plan = (args: ToolArgs) => {
        submittedPlan = normalizePlan(args, goal, existingGraph);
        return `Plan accepted (${submittedPlan.steps.length} step(s), ${submittedPlan.verify_commands.length} verify command(s)). Stop now.`;
      };
      return {
        system: [
          loaded.system,
          "You are the Planner phase of hollow's Autopilot engine. Inspect only what you need (prefer parallel search/read), " +
          "do NOT modify files, and call submit_plan(...) with the smallest crisp plan and real verification commands.",
        ].filter(Boolean).join("\n\n"),
        specs: [...specs, SUBMIT_PLAN_SPEC],
        handlers,
      };
    };

    const graphBlock = existingGraph
      ? `\n\nWorkspace Architecture DAG (.hollow/graph.json) is available:\n${graph.formatGraphStatus(existingGraph, cwd)}\n` +
        `If a step maps cleanly to a single DAG node, set step.node to that node ID so execution uses strict ownership + cached verification.`
      : "";
    const planPrompt =
      `User goal:\n${state.goal}${graphBlock}\n\n` +
      `Quickly orient in the repository, identify the exact files & real build/test commands (check AGENTS.md/CLAUDE.md/package.json if present), ` +
      `and call submit_plan. Keep focused tasks as 1 step; split only when work spans distinct modules.`;

    const planMessages = agent.buildInitialMessages(options.system);
    const planView = ui.subagent(out, "autopilot · plan");
    try {
      await ui.use(planView, () =>
        agent.runTurn(planMessages, planPrompt, {
          ...baseTurnOpts,
          promptCacheKey: baseTurnOpts.promptCacheKey ? `${baseTurnOpts.promptCacheKey}:plan` : null,
          refresh: planRefresh,
          depth: 1,
        }),
      );
    } finally {
      planView.close();
    }

    state.plan = submittedPlan ?? { summary: state.goal, steps: [{ id: "step-1", title: "Implement goal", prompt: state.goal }], verify_commands: [] };
    emit();

    // ---- Phase 2: Execute steps in isolated contexts -------------------------------------------
    throwIfAborted(options.signal);
    state.phase = "execute";
    emit();
    const stepSummaries: string[] = [];

    for (const step of state.plan.steps) {
      throwIfAborted(options.signal);
      state.active_step = step.id;
      emit();
      out.notice(`autopilot [2/4]: executing '${step.title}'${step.node ? ` (node: ${step.node})` : ""}...`);

      const liveGraph = graph.loadGraph(cwd);
      if (step.node && liveGraph && graph.nodeMap(liveGraph).has(step.node)) {
        const executeNode = agent.makeGraphNodeExecutor(options.system, baseTurnOpts);
        const report = await graph.buildGraph(liveGraph, cwd, executeNode, {
          target: step.node,
          instruction: step.prompt,
          cascade: true,
          force: true,
          confirm: baseTurnOpts.confirm,
          signal: options.signal,
          onChange: options.onGraphChange,
        });
        stepSummaries.push(`${step.title} [${step.node}]: ${report.summary}`);
      } else {
        const priorContext = stepSummaries.length ? `\n\nCompleted earlier steps:\n${stepSummaries.map((s) => `- ${s}`).join("\n")}` : "";
        const verifyHint = step.verify ? `\n\nStep verification command:\n\`\`\`bash\n${step.verify}\n\`\`\`` : "";
        const execPrompt =
          `Overall user goal: ${state.goal}\n\n` +
          `Current step (${step.title}):\n${step.prompt}${priorContext}${verifyHint}\n\n` +
          `Implement this cleanly, verify your edits, and return a concise summary of what you changed.`;
        const execMessages = agent.buildInitialMessages(options.system);
        const execStart = execMessages.length;
        const execView = ui.subagent(out, `autopilot · ${step.title}`);
        try {
          await ui.use(execView, () =>
            agent.runTurn(execMessages, execPrompt, {
              ...baseTurnOpts,
              promptCacheKey: baseTurnOpts.promptCacheKey ? `${baseTurnOpts.promptCacheKey}:exec:${step.id}` : null,
              depth: 1,
            }),
          );
        } finally {
          execView.close();
        }
        stepSummaries.push(`${step.title}: ${lastAssistantText(execMessages, execStart).slice(0, 400) || "done"}`);
      }

      state.completed_steps.push(step.id);
      const updatedGraph = graph.loadGraph(cwd);
      if (updatedGraph) {
        graph.refreshGraphState(updatedGraph, cwd);
        await graph.saveGraph(updatedGraph, cwd);
        options.onGraphChange?.(updatedGraph, { kind: "state" });
      }
      emit();
    }
    state.active_step = null;

    // ---- Phase 3: Deterministic Verify + Independent Adversarial Review + Auto-Repair Loop -----
    const reviewerChoice = pickReviewer(options.reviewer ?? "auto", options.profileConfig);
    let approved = false;

    for (let round = 1; round <= maxRounds; round++) {
      throwIfAborted(options.signal);
      state.round = round;
      state.phase = "verify";
      state.checks = [];
      emit();
      out.notice(`autopilot [3/4 · round ${round}/${maxRounds}]: running deterministic verification...`);

      for (const cmd of state.plan.verify_commands) {
        throwIfAborted(options.signal);
        const check = await runShellCheck(cmd, {
          cwd,
          timeout: Math.max(60, baseTurnOpts.timeout ?? 30),
          confirm: baseTurnOpts.confirm,
          signal: options.signal,
        });
        state.checks.push(check);
        emit();
      }

      // Also deterministically verify any graph nodes that became stale/failed (0 tokens)
      const gNow = graph.loadGraph(cwd);
      if (gNow) {
        graph.refreshGraphState(gNow, cwd);
        const dirty = gNow.nodes.filter((n) => n.status === "stale" || n.status === "failed");
        for (const dn of dirty) {
          throwIfAborted(options.signal);
          const vr = await graph.verifyNode(gNow, dn.id, cwd, {
            timeout: Math.max(60, baseTurnOpts.timeout ?? 30),
            confirm: baseTurnOpts.confirm,
            signal: options.signal,
            onChange: options.onGraphChange,
          });
          state.checks.push({ command: `graph:verify ${dn.id}`, passed: vr.passed, output: vr.output.slice(-2000) });
          emit();
        }
        await graph.saveGraph(gNow, cwd);
        options.onGraphChange?.(gNow, { kind: "state" });
      }

      const failedChecks = state.checks.filter((c) => !c.passed);
      if (failedChecks.length) {
        if (round >= maxRounds) {
          state.error = `Verification failed on round ${round}: ${failedChecks.map((c) => c.command).join(", ")}`;
          break;
        }
        // Repair directly from verification failures without spending review tokens
        state.phase = "repair";
        emit();
        out.notice(`autopilot [repair · round ${round}]: fixing ${failedChecks.length} failed verification check(s)...`);
        const failureBlock = failedChecks
          .map((c) => `Command: \`${c.command}\`\n\`\`\`\n${c.output.slice(-2000)}\n\`\`\``)
          .join("\n\n");
        const repairPrompt =
          `User goal:\n${state.goal}\n\n` +
          `Deterministic verification FAILED:\n${failureBlock}\n\n` +
          `Diagnose the root cause, fix the code/tests, and confirm the failing command passes.`;
        const repairMessages = agent.buildInitialMessages(options.system);
        const repairView = ui.subagent(out, `autopilot · repair (round ${round})`);
        try {
          await ui.use(repairView, () =>
            agent.runTurn(repairMessages, repairPrompt, {
              ...baseTurnOpts,
              promptCacheKey: baseTurnOpts.promptCacheKey ? `${baseTurnOpts.promptCacheKey}:repair:${round}` : null,
              depth: 1,
            }),
          );
        } finally {
          repairView.close();
        }
        continue;
      }

      // All deterministic checks passed -> Independent Adversarial Review
      throwIfAborted(options.signal);
      state.phase = "review";
      emit();
      out.notice(`autopilot [3/4 · round ${round}/${maxRounds}]: adversarial review (${reviewerChoice})...`);

      const diffSnap = await collectDiffSnapshot(cwd, options.signal);
      const checksSummary = state.checks.length
        ? state.checks.map((c) => `- PASS \`${c.command}\``).join("\n")
        : "- (no automated verify commands configured)";
      const reviewBrief =
        `You are an independent, skeptical senior code reviewer. You did NOT write this code.\n\n` +
        `## Original User Goal\n${state.goal}\n\n` +
        `## Verification Already Passed\n${checksSummary}\n\n` +
        `## Git Status\n\`\`\`\n${diffSnap.status || "(clean or non-git)"}\n\`\`\`\n\n` +
        `## Diff Summary\n\`\`\`\n${diffSnap.stat || "(none)"}\n\`\`\`\n\n` +
        `## Diff\n\`\`\`diff\n${diffSnap.diff || "(no git diff — inspect modified files directly)"}\n\`\`\`\n\n` +
        `Check strictly for:\n` +
        `1. Any part of the user's goal that was missed or half-done.\n` +
        `2. Concrete bugs, edge cases, race conditions, UB, security issues, or regressions.\n` +
        `3. Missing tests for newly introduced behavior.\n\n` +
        `Ignore nitpicks and style preferences. APPROVE if the implementation is solid and complete; REVISE only for concrete defects.`;

      let verdict: { verdict: "APPROVE" | "REVISE"; summary: string; issues: string[] };

      if (reviewerChoice !== "hollow" && isExternalAgent(reviewerChoice)) {
        const cfg = baseTurnOpts.delegates?.config(reviewerChoice) ?? { command: reviewerChoice, model: null, args: [] };
        const extPrompt =
          `${reviewBrief}\n\nReply with a JSON object:\n` +
          `{"verdict": "APPROVE" | "REVISE", "summary": "...", "issues": ["..."]}`;
        const rawReply = await runDelegateTask(reviewerChoice, extPrompt, {
          config: cfg,
          cwd,
          readonly: true,
          note: "Read-only adversarial review. Do not modify files.",
          signal: options.signal,
          keep: () => {},
        });
        verdict = parseExternalVerdict(rawReply);
      } else {
        let submitted: { verdict: "APPROVE" | "REVISE"; summary: string; issues: string[] } | null = null;
        const reviewRefresh: agent.Refresh = async () => {
          const loaded = baseTurnOpts.refresh
            ? await baseTurnOpts.refresh()
            : { system: options.system, specs: tools.TOOLS, handlers: {} };
          const specs = loaded.specs.filter((s) => s.function.name !== "write" && s.function.name !== "edit");
          const handlers: Handlers = Object.fromEntries(
            Object.entries(loaded.handlers).filter(([name]) => name !== "write" && name !== "edit"),
          );
          handlers.submit_review = (args: ToolArgs) => {
            const v = String(args.verdict ?? "APPROVE").toUpperCase() === "REVISE" ? "REVISE" : "APPROVE";
            const summary = typeof args.summary === "string" ? args.summary.trim() : "";
            const issues = Array.isArray(args.issues) ? args.issues.map(String).filter((s) => s.trim()) : [];
            submitted = { verdict: v === "REVISE" || issues.length ? "REVISE" : "APPROVE", summary: summary || v, issues };
            return `Review recorded: ${submitted.verdict}. Stop now.`;
          };
          return {
            system: [
              loaded.system,
              "You are an independent read-only adversarial reviewer. Inspect files if needed, never edit files, and call submit_review(...).",
            ].filter(Boolean).join("\n\n"),
            specs: [...specs, SUBMIT_REVIEW_SPEC],
            handlers,
          };
        };
        const reviewMessages = agent.buildInitialMessages(options.system);
        const reviewStart = reviewMessages.length;
        const reviewView = ui.subagent(out, `autopilot · review (round ${round})`);
        try {
          await ui.use(reviewView, () =>
            agent.runTurn(reviewMessages, `${reviewBrief}\n\nInspect any relevant files if needed, then call submit_review.`, {
              ...baseTurnOpts,
              effort: baseTurnOpts.effort || "high",
              promptCacheKey: baseTurnOpts.promptCacheKey ? `${baseTurnOpts.promptCacheKey}:review:${round}` : null,
              refresh: reviewRefresh,
              depth: 1,
            }),
          );
        } finally {
          reviewView.close();
        }
        verdict = submitted ?? parseExternalVerdict(lastAssistantText(reviewMessages, reviewStart));
      }

      state.reviews.push({ round, reviewer: reviewerChoice, ...verdict });
      emit();

      if (verdict.verdict === "APPROVE") {
        approved = true;
        break;
      }
      if (round >= maxRounds) {
        state.error = `Reviewer still requested revisions after ${maxRounds} rounds`;
        break;
      }

      // Auto-repair the concrete issues found by the independent reviewer
      state.phase = "repair";
      emit();
      out.notice(`autopilot [repair · round ${round}]: fixing ${verdict.issues.length || 1} review issue(s)...`);
      const issueList = verdict.issues.length
        ? verdict.issues.map((item, idx) => `${idx + 1}. ${item}`).join("\n")
        : verdict.summary;
      const fixPrompt =
        `User goal:\n${state.goal}\n\n` +
        `An independent code review (${reviewerChoice}) flagged these concrete issues:\n${issueList}\n\n` +
        `Fix every confirmed issue cleanly and add/update tests if needed. Report concisely what you fixed.`;
      const fixMessages = agent.buildInitialMessages(options.system);
      const fixView = ui.subagent(out, `autopilot · fix review (round ${round})`);
      try {
        await ui.use(fixView, () =>
          agent.runTurn(fixMessages, fixPrompt, {
            ...baseTurnOpts,
            promptCacheKey: baseTurnOpts.promptCacheKey ? `${baseTurnOpts.promptCacheKey}:fix:${round}` : null,
            depth: 1,
          }),
        );
      } finally {
        fixView.close();
      }
    }

    // ---- Phase 4: Final Deliverable ------------------------------------------------------------
    state.phase = approved ? "done" : "failed";
    const finalDiff = await collectDiffSnapshot(cwd, options.signal);
    state.elapsed_sec = Math.round((performance.now() - started) / 100) / 10;
    state.final_report = formatFinalReport(state, finalDiff.stat);
    emit();
    return state;
  } catch (error) {
    state.phase = "failed";
    state.error = isInterrupt(error) ? "interrupted" : errorText(error);
    state.elapsed_sec = Math.round((performance.now() - started) / 100) / 10;
    state.final_report = formatFinalReport(state, "");
    emit();
    throw error;
  }
}
