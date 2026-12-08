/**
 * Online Trace-to-Eval Failure Distiller (`src/distill.ts`).
 *
 * Closes the loop between real interactive usage and harness evolution:
 * 1. Extracts failure & inefficiency signals from a Session's execution trace.
 * 2. Synthesizes a minimal, self-contained, sandboxed regression Eval (*.md) with deterministic setup & check.
 * 3. Runs a strict Validity Gate:
 *    - `setup` MUST succeed (exit 0) in an isolated temp folder.
 *    - `check` MUST fail (exit != 0) on the untouched setup state (blocks vacuous checks).
 *    - Optionally verifies how the current profile performs on the distilled task (reproduces failure / cost).
 * 4. Writes verified evals into `evals/distilled/<slug>.md` ready for `hollow --evolve`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { throwIfAborted } from "./abort.ts";
import * as agent from "./agent.ts";
import * as evals from "./evals.ts";
import * as feedback from "./feedback.ts";
import * as llm from "./llm.ts";
import type * as oauth from "./oauth.ts";
import { DEFAULT_PROFILE } from "./profiles.ts";
import { authModeOf, sessionEffort, sessionModel } from "./sessions.ts";
import { utcNow } from "./storage.ts";
import { runBash } from "./tools.ts";
import type { Args, Session } from "./types.ts";
import { errorText, isRecord } from "./types.ts";

export const DEFAULT_DISTILLED_DIR = "evals/distilled";

export interface SessionFailureSignals {
  sessionId: string;
  userPrompts: string[];
  totalToolCalls: number;
  failedToolCalls: number;
  repeatedCalls: number;
  interrupted: boolean;
  trace: evals.TraceStep[];
  errorSamples: string[];
  /** What the user did after the turn (implicit feedback), including their own corrections as diffs. */
  feedback: string[];
}

export interface DistilledDraft {
  slug: string;
  failureMode: string;
  rationale: string;
  split: "train" | "holdout";
  setup: string;
  check: string;
  prompt: string;
}

export interface ValidityReport {
  valid: boolean;
  setupOk: boolean;
  checkFailsOnBase: boolean;
  baselineTested: boolean;
  baselinePassed: boolean | null;
  baselineSteps?: number;
  reason?: string;
  setupOutput?: string;
  checkOutput?: string;
}

export interface DistillResult {
  saved: boolean;
  file?: string;
  draft: DistilledDraft;
  signals: SessionFailureSignals;
  validity: ValidityReport;
  markdown: string;
}

export interface DistillOptions {
  note?: string;
  /** Distill this recorded turn (from session.feedback) instead of the whole session. */
  turn?: feedback.FeedbackTurn;
  outputDir?: string;
  split?: "train" | "holdout";
  verifyBaseline?: boolean;
  requireBaselineFailure?: boolean;
  signal?: AbortSignal;
  synthesizer?: (signals: SessionFailureSignals, note: string, signal: AbortSignal) => Promise<DistilledDraft>;
}

const exitCode = (output: string) => Number(/\[exit_code=(-?\d+)\]$/.exec(output)?.[1] ?? NaN);

/** Analyze a session transcript for concrete failure, retry-loop, and interruption signals. */
export function extractSessionSignals(session: Session, turn?: feedback.FeedbackTurn): SessionFailureSignals {
  const userPrompts: string[] = [];
  const errorSamples: string[] = [];
  let interrupted = false;

  for (const msg of session.messages) {
    if (msg.role === "user" && typeof msg.content === "string" && msg.content.trim()) {
      userPrompts.push(msg.content.trim().slice(0, 400));
    } else if (msg.role === "assistant" && typeof msg.content === "string") {
      if (msg.content.includes("[hollow: turn stopped early:")) interrupted = true;
    } else if (msg.role === "tool" && typeof msg.content === "string") {
      if (msg.content.startsWith("[error]") || /\[exit_code=(?!0\])/.test(msg.content)) {
        errorSamples.push(msg.content.slice(0, 320));
      }
    }
  }

  const trace = evals.buildTrace(session.messages);
  let totalToolCalls = 0;
  let failedToolCalls = 0;
  let repeatedCalls = 0;
  const seen = new Set<string>();

  for (const step of trace) {
    for (const call of step.tools) {
      totalToolCalls++;
      if (call.error) failedToolCalls++;
      const sig = `${call.name}:${call.preview}`;
      if (seen.has(sig)) repeatedCalls++;
      else seen.add(sig);
    }
  }

  const negative = turn ? [turn] : feedback.feedbackOf(session).filter(feedback.isNegative).slice(-2);
  const prompts = userPrompts.slice(-4);
  if (turn?.prompt && !prompts.includes(turn.prompt.slice(0, 400))) prompts.push(turn.prompt.slice(0, 400)); // a re-run dropped it

  return {
    sessionId: session.id,
    userPrompts: prompts.slice(-4),
    totalToolCalls,
    failedToolCalls,
    repeatedCalls,
    interrupted,
    trace: trace.slice(-24),
    errorSamples: errorSamples.slice(-6),
    feedback: negative.map(feedback.evidenceText),
  };
}

function sanitizeSlug(raw: string): string {
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return clean || `distilled-${Date.now().toString(36)}`;
}

/** Format a DistilledDraft as a standard hollow eval Markdown file. */
export function formatEvalMarkdown(draft: DistilledDraft): string {
  const indent = (block: string) =>
    block
      .replace(/\r\n/g, "\n")
      .trim()
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n");

  const lines = ["---", `split: ${draft.split}`];
  if (draft.setup.trim()) {
    lines.push("setup: |", indent(draft.setup));
  }
  lines.push("check: |", indent(draft.check), "---", "", draft.prompt.trim(), "");
  return lines.join("\n");
}

export function parseDistilledDraft(rawText: string, defaultSplit: "train" | "holdout" = "train"): DistilledDraft {
  const candidates: string[] = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(rawText)) !== null) candidates.push(m[1].trim());
  const first = rawText.indexOf("{");
  const last = rawText.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(rawText.slice(first, last + 1));
  candidates.push(rawText.trim());

  let parsed: Record<string, unknown> | null = null;
  for (const text of candidates) {
    try {
      const obj: unknown = JSON.parse(text);
      if (isRecord(obj) && typeof obj.check === "string" && typeof obj.prompt === "string") {
        parsed = obj;
        break;
      }
    } catch {
      // try next
    }
  }
  if (!parsed) throw new Error(`Distiller returned unparseable eval draft: ${rawText.slice(0, 220)}`);

  const splitRaw = typeof parsed.split === "string" ? parsed.split.toLowerCase() : defaultSplit;
  const split: "train" | "holdout" = splitRaw === "holdout" ? "holdout" : "train";

  return {
    slug: sanitizeSlug(String(parsed.slug ?? parsed.name ?? "regression-case")),
    failureMode: String(parsed.failure_mode ?? parsed.failureMode ?? "tool/reasoning failure").trim().slice(0, 200),
    rationale: String(parsed.rationale ?? "Distilled from live session trace").trim().slice(0, 400),
    split,
    setup: String(parsed.setup ?? "").trim(),
    check: String(parsed.check ?? "").trim(),
    prompt: String(parsed.prompt ?? "").trim(),
  };
}

async function defaultSynthesizeDraft(
  args: Args,
  credentials: oauth.Credentials | null,
  signals: SessionFailureSignals,
  note: string,
  defaultSplit: "train" | "holdout",
  signal: AbortSignal,
): Promise<DistilledDraft> {
  const system =
    "You are a Regression Eval Distiller for an AI coding agent.\n" +
    "Given a failed or inefficient agent session trace (and optional user critique), synthesize ONE minimal, " +
    "self-contained, deterministic sandbox eval task that reproduces the GENERAL failure pattern without " +
    "depending on external repos, network access, or private files.\n" +
    "Requirements:\n" +
    "1. `setup` creates tiny self-contained fixture files in the current empty temp directory (bash, exits 0).\n" +
    "2. `check` verifies the solved state deterministically (bash, exits 0 ONLY when solved, and MUST fail on untouched setup!).\n" +
    "3. `prompt` gives the agent a clear, concise task statement.\n" +
    "When Human Feedback is given, it shows what the user did after the agent's turn. A human correction diff is " +
    "ground truth: build the fixture around the same kind of mistake and make `check` accept only the corrected " +
    "behavior. A re-asked or rejected request shows what the user actually meant.\n" +
    "Output ONLY a JSON object inside ```json ... ``` with keys:\n" +
    '{"slug":"short-kebab-name","failure_mode":"...","rationale":"...","setup":"...","check":"...","prompt":"..."}';

  const compactTrace = signals.trace
    .map((s) => `step ${s.step}: ${s.tools.map((t) => `${t.name}(${t.preview})${t.error ? " [ERR]" : ""}`).join(", ")}`)
    .join("\n");

  const user =
    `## Session Signals (${signals.sessionId})\n` +
    `Tool calls: ${signals.totalToolCalls} (errors: ${signals.failedToolCalls}, repeated: ${signals.repeatedCalls}, interrupted: ${signals.interrupted})\n` +
    (note ? `\n## User Critique / Desired Behavior\n${note}\n` : "") +
    `\n## User Prompts\n${signals.userPrompts.map((p, i) => `${i + 1}. ${p}`).join("\n") || "(none)"}\n` +
    `\n## Tool Trace\n${compactTrace || "(no tool calls)"}\n` +
    (signals.errorSamples.length ? `\n## Error Samples\n${signals.errorSamples.join("\n---\n")}\n` : "") +
    (signals.feedback?.length ? `\n## Human Feedback\n${signals.feedback.join("\n\n---\n\n")}\n` : "") +
    `\nSynthesize the minimal regression eval JSON now.`;

  const authMode = authModeOf(credentials);
  const model = sessionModel(args, authMode);
  const effort = sessionEffort(args);
  const messages = [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
  const reply = credentials
    ? await agent.providers.responses(messages, { credentials, model, tools: [], effort, signal })
    : await agent.providers.chat(messages, {
        baseUrl: args.baseUrl || llm.DEFAULT_BASE_URL,
        apiKey: args.apiKey,
        model,
        tools: [],
        effort,
        signal,
      });

  return parseDistilledDraft(String(reply.content ?? ""), defaultSplit);
}

/**
 * Strict Eval Validity Gate:
 * 1. Verifies `setup` runs cleanly (exit 0) in a fresh sandbox.
 * 2. Verifies `check` FAILS (exit != 0) on the untouched setup state (prevents vacuous evals!).
 * 3. Optionally runs the current profile against the task to confirm reproducibility.
 */
export async function verifyDistilledTask(
  args: Args,
  credentials: oauth.Credentials | null,
  task: evals.Task,
  options: { verifyBaseline?: boolean; requireBaselineFailure?: boolean; signal: AbortSignal },
): Promise<ValidityReport> {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "hollow-distill-gate-"));
  let setupOutput = "";
  let checkOutput = "";
  try {
    throwIfAborted(options.signal);
    if (task.setup.trim()) {
      setupOutput = await runBash(task.setup, 30, options.signal, work);
      if (exitCode(setupOutput) !== 0) {
        return {
          valid: false,
          setupOk: false,
          checkFailsOnBase: false,
          baselineTested: false,
          baselinePassed: null,
          reason: `Validity gate failed: setup exited non-zero`,
          setupOutput: setupOutput.slice(-400),
        };
      }
    }
    checkOutput = await runBash(task.check, 30, options.signal, work);
    const checkFailsOnBase = exitCode(checkOutput) !== 0;
    if (!checkFailsOnBase) {
      return {
        valid: false,
        setupOk: true,
        checkFailsOnBase: false,
        baselineTested: false,
        baselinePassed: null,
        reason: "Validity gate rejected vacuous eval: check already exited 0 on untouched setup state",
        setupOutput: setupOutput.slice(-300),
        checkOutput: checkOutput.slice(-300),
      };
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }

  let baselineTested = false;
  let baselinePassed: boolean | null = null;
  let baselineSteps: number | undefined;
  if (options.verifyBaseline) {
    baselineTested = true;
    const profile = args.profile ?? DEFAULT_PROFILE;
    const res = await evals.runOneTask(args, credentials, profile, task, 1, options.signal);
    baselinePassed = res.passed;
    baselineSteps = res.steps;
    if (options.requireBaselineFailure && res.passed) {
      return {
        valid: false,
        setupOk: true,
        checkFailsOnBase: true,
        baselineTested: true,
        baselinePassed: true,
        baselineSteps,
        reason: `Current profile '${profile}' already passed this distilled task (not a reproducing failure)`,
      };
    }
  }

  return {
    valid: true,
    setupOk: true,
    checkFailsOnBase: true,
    baselineTested,
    baselinePassed,
    baselineSteps,
    setupOutput: setupOutput.slice(-200),
    checkOutput: checkOutput.slice(-200),
  };
}

function uniqueEvalPath(dir: string, slug: string): string {
  fs.mkdirSync(dir, { recursive: true });
  let candidate = path.join(dir, `${slug}.md`);
  let n = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${slug}-${n++}.md`);
  }
  return candidate;
}

/** Distill a Session into a verified regression eval under `evals/distilled/`. */
export async function distillSessionToEval(
  args: Args,
  credentials: oauth.Credentials | null,
  session: Session,
  options: DistillOptions = {},
): Promise<DistillResult> {
  const controller = new AbortController();
  const signal = options.signal ?? controller.signal;
  const signals = extractSessionSignals(session, options.turn);
  const note = (options.note ?? "").trim();
  const split = options.split ?? "train";

  if (!signals.userPrompts.length && !note) {
    throw new Error("Session has no messages to distill (add a critique note or run a turn first).");
  }

  const draft = options.synthesizer
    ? await options.synthesizer(signals, note, signal)
    : await defaultSynthesizeDraft(args, credentials, signals, note, split, signal);

  const markdown = formatEvalMarkdown(draft);
  // Ensure our generated Markdown parses cleanly with the exact evals.ts parser
  const parsedTask = evals.parseTask(draft.slug, markdown);

  const validity = await verifyDistilledTask(args, credentials, parsedTask, {
    verifyBaseline: options.verifyBaseline ?? false,
    requireBaselineFailure: options.requireBaselineFailure ?? false,
    signal,
  });

  if (!validity.valid) {
    return { saved: false, draft, signals, validity, markdown };
  }

  const outDir = path.resolve(options.outputDir ?? DEFAULT_DISTILLED_DIR);
  const file = uniqueEvalPath(outDir, draft.slug);
  fs.writeFileSync(file, markdown, "utf8");

  return {
    saved: true,
    file: path.relative(process.cwd(), file) || file,
    draft,
    signals,
    validity,
    markdown,
  };
}

export interface HarvestOutcome {
  sessionId: string;
  turn: feedback.FeedbackTurn;
  result?: DistillResult;
  error?: string;
}

export interface HarvestOptions {
  limit?: number;
  outputDir?: string;
  verifyBaseline?: boolean;
  signal?: AbortSignal;
  synthesizer?: DistillOptions["synthesizer"];
  onOutcome?: (outcome: HarvestOutcome) => void;
}

/**
 * --harvest: distill the turns users received badly (and that were not harvested yet), newest first, into
 * verified evals. Each turn is marked harvested, kept or rejected, so it is tried once.
 */
export async function harvestFeedback(
  args: Args,
  credentials: oauth.Credentials | null,
  options: HarvestOptions = {},
): Promise<HarvestOutcome[]> {
  const limit = options.limit ?? 3;
  const candidates = feedback
    .collectFeedback(args.sessionsDir)
    .filter((entry) => feedback.isNegative(entry.turn) && !entry.turn.harvested)
    .slice(0, limit);
  const outcomes: HarvestOutcome[] = [];
  for (const { session, turn } of candidates) {
    if (options.signal) throwIfAborted(options.signal);
    const outcome: HarvestOutcome = { sessionId: session.id, turn };
    try {
      outcome.result = await distillSessionToEval(args, credentials, session, {
        turn,
        outputDir: options.outputDir,
        verifyBaseline: options.verifyBaseline ?? false,
        signal: options.signal,
        synthesizer: options.synthesizer,
      });
      turn.harvested = outcome.result.saved
        ? { at: utcNow(), file: outcome.result.file }
        : { at: utcNow(), rejected: outcome.result.validity.reason ?? "failed validity gate" };
    } catch (error) {
      if (options.signal?.aborted) throw error;
      outcome.error = errorText(error);
      turn.harvested = { at: utcNow(), rejected: outcome.error.slice(0, 300) };
    }
    try {
      await feedback.persist(args.sessionsDir, session);
    } catch (error) {
      outcome.error = (outcome.error ? outcome.error + "; " : "") + `could not mark the session: ${errorText(error)}`;
    }
    outcomes.push(outcome);
    options.onOutcome?.(outcome);
  }
  return outcomes;
}
