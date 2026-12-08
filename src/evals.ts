/**
 * hollow --eval DIR: run task files against one or more profiles and compare how they do.
 *
 * A task is DIR/<name>.md: front matter with a shell `check` (exit 0 = passed) and an optional `setup`,
 * then the prompt. Each run gets a fresh temporary folder, which setup, the agent and check all work in.
 * Nothing is saved as a session; results go to .hollow/evals/<time>.json.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { interrupt, isInterrupt } from "./abort.ts";
import * as agent from "./agent.ts";
import * as llm from "./llm.ts";
import type * as oauth from "./oauth.ts";
import { loadSystemPrompt, makePrompts, makeRefresh, PROFILE_NAME, profileConfig, promptsDisabled } from "./profiles.ts";
import { authModeOf, contextWarn, sessionEffort, sessionMaxSteps, sessionModel, sessionSubagentConfig } from "./sessions.ts";
import { newSession, writeJson } from "./storage.ts";
import { runBash } from "./tools.ts";
import type { Args, Message } from "./types.ts";
import { errorText } from "./types.ts";
import * as ui from "./ui.ts";

export const SETUP_TIMEOUT = 120;
export const DEFAULT_EVAL_MAX_STEPS = 50;

export interface Task {
  name: string;
  prompt: string;
  check: string;
  setup: string;
  split?: "train" | "holdout";
}

export interface TraceTool {
  name: string;
  preview: string;
  error?: boolean;
}

export interface TraceStep {
  step: number;
  tools: TraceTool[];
}

export interface Result {
  profile: string;
  task: string;
  run: number;
  passed: boolean;
  steps: number;
  tool_calls: number;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  seconds: number;
  answer: string;
  check_output: string;
  trace: TraceStep[];
  error?: string;
}

/** Extract a compact tool-call trace from a run's messages so failures and token waste can be diagnosed. */
export function buildTrace(messages: Message[]): TraceStep[] {
  const byId = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "tool" && message.tool_call_id) {
      byId.set(message.tool_call_id, String(message.content ?? ""));
    }
  }
  const trace: TraceStep[] = [];
  let step = 0;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    step++;
    if (!message.tool_calls?.length) continue;
    const tools: TraceTool[] = message.tool_calls.map((call) => {
      const name = call.function?.name ?? "";
      const rawArgs = (call.function?.arguments ?? "").replace(/\s+/g, " ").trim();
      const preview = rawArgs.length > 100 ? rawArgs.slice(0, 99) + "…" : rawArgs;
      const output = byId.get(call.id) ?? "";
      const failed = output.startsWith("[error]") || /\[exit_code=(?!0\])/.test(output);
      return failed ? { name, preview, error: true } : { name, preview };
    });
    trace.push({ step, tools });
  }
  return trace;
}

/** Parse "---\nkey: value\n  more of value\n---\nprompt". */
export function parseTask(name: string, text: string): Task {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) throw new Error(`${name}: expected front matter between --- lines, then the prompt`);
  const fields: Record<string, string[]> = {};
  let key: string | null = null;
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([A-Za-z_]+):\s?(.*)$/.exec(line);
    if (field) {
      key = field[1];
      fields[key] = field[2].trim() === "|" ? [] : [field[2]];
    } else if (key && (/^\s/.test(line) || !line.trim())) {
      fields[key].push(line.replace(/^ {2}/, ""));
    } else if (line.trim()) {
      throw new Error(`${name}: can't read front matter line '${line}'`);
    }
  }
  const value = (field: string) => (fields[field] ?? []).join("\n").trim();
  const rawSplit = value("split").toLowerCase();
  const split = rawSplit === "train" || rawSplit === "holdout" ? rawSplit : undefined;
  const task: Task = { name, prompt: match[2].trim(), check: value("check"), setup: value("setup"), ...(split ? { split } : {}) };
  if (!task.check) throw new Error(`${name}: missing 'check' (a shell command that exits 0 when the task is done)`);
  if (!task.prompt) throw new Error(`${name}: the prompt after the front matter is empty`);
  return task;
}

export function loadTasks(dir: string): Task[] {
  const files = fs.readdirSync(dir).filter((file) => file.endsWith(".md") && !file.startsWith("_") && file !== "README.md").sort();
  if (!files.length) throw new Error(`No task files (*.md) in ${dir}.`);
  return files.map((file) => parseTask(file.slice(0, -3), fs.readFileSync(path.join(dir, file), "utf8")));
}

const exitCode = (output: string) => Number(/\[exit_code=(-?\d+)\]$/.exec(output)?.[1] ?? NaN);

/** The turn's output is not shown during an eval; only harness notices print, while tool traces are recorded live. */
class Quiet implements ui.Frontend {
  label: string;
  tools: TraceTool[] = [];
  private open: TraceTool[] = [];
  constructor(label: string) {
    this.label = label;
  }
  text(): void {}
  textEnd(): void {}
  message(): void {}
  toolCall(name: string, detail: string): void {
    const clean = detail.replace(/\s+/g, " ").trim();
    const item: TraceTool = { name, preview: clean.length > 100 ? clean.slice(0, 99) + "…" : clean };
    this.tools.push(item);
    this.open.push(item);
  }
  toolResult(name: string, result: string): void {
    const idx = this.open.findIndex((candidate) => candidate.name === name);
    const item = idx >= 0 ? this.open.splice(idx, 1)[0] : this.open.shift();
    if (item && (result.startsWith("[error]") || /\[exit_code=(?!0\])/.test(result))) item.error = true;
  }
  async confirm(): Promise<boolean> {
    return true;
  }
  notice(text: string): void {
    ui.eprint(`  [${this.label}: ${text}]`);
  }
}

async function runOne(
  args: Args, credentials: oauth.Credentials | null, profile: string, task: Task, run: number, signal: AbortSignal,
): Promise<Result> {
  const profileArgs: Args = { ...args, profile };
  const authMode = authModeOf(credentials);
  const session = newSession(sessionModel(profileArgs, authMode), authMode, []);
  session.profile = profile;
  const stats = agent.newStats();
  const result: Result = {
    profile,
    task: task.name,
    run,
    passed: false,
    steps: 0,
    tool_calls: 0,
    input_tokens: 0,
    cached_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    seconds: 0,
    answer: "",
    check_output: "",
    trace: [],
  };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `hollow-eval-${task.name.replace(/[^\w-]/g, "")}-`));
  const started = performance.now();
  try {
    if (task.setup) {
      const output = await runBash(task.setup, SETUP_TIMEOUT, signal, work);
      if (exitCode(output) !== 0) throw new Error(`setup failed: ${output.slice(-500)}`);
    }
    const subagent = sessionSubagentConfig(profileArgs, session);
    // Keep eval system prompts cache-stable across repeated runs (avoid embedding random mkdtemp paths).
    const evalWorkspace = `eval task: ${task.name}`;
    const messages = agent.buildInitialMessages(await loadSystemPrompt(profileArgs, session, undefined, { cwd: work, workspace: evalWorkspace }));
    const recorder = new Quiet(`${profile}/${task.name}`);
    try {
      await ui.use(recorder, () =>
        agent.runTurn(messages, task.prompt, {
          baseUrl: args.baseUrl || llm.DEFAULT_BASE_URL,
          apiKey: args.apiKey,
          model: sessionModel(profileArgs, authMode, session),
          effort: sessionEffort(profileArgs, session),
          promptCacheKey: `eval-${profile}-${task.name}`,
          subagentModel: subagent.model,
          subagentEffort: subagent.effort,
          maxSteps: sessionMaxSteps(profileArgs, session, DEFAULT_EVAL_MAX_STEPS),
          timeout: args.timeout,
          credentials,
          refresh: makeRefresh(profileArgs, session, work, evalWorkspace),
          prompt: makePrompts(profileArgs, session),
          disablePrompts: promptsDisabled(profileConfig(profileArgs, session)),
          contextWarn: contextWarn(profileArgs, session),
          signal,
          cwd: work,
          stats,
        }),
      );
    } catch (error) {
      if (isInterrupt(error)) throw error;
      result.error = errorText(error); // the check still decides: the work may be done
    }
    const last = messages.at(-1);
    result.answer = last?.role === "assistant" ? String(last.content ?? "") : "";
    const fromHistory = buildTrace(messages);
    // Prefer message trace when intact; fall back to live-recorded tool trace if context compaction removed calls.
    const historyToolCount = fromHistory.reduce((sum, step) => sum + step.tools.length, 0);
    result.trace =
      recorder.tools.length > historyToolCount
        ? [{ step: 1, tools: recorder.tools }]
        : fromHistory;
    const output = await runBash(task.check, SETUP_TIMEOUT, signal, work);
    result.check_output = output.slice(-1000);
    result.passed = exitCode(output) === 0;
  } catch (error) {
    if (isInterrupt(error)) throw error;
    result.error = errorText(error);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  result.seconds = Math.round((performance.now() - started) / 100) / 10;
  result.steps = stats.steps;
  result.tool_calls = stats.toolCalls;
  result.input_tokens = stats.inputTokens;
  result.cached_tokens = stats.cachedTokens;
  result.output_tokens = stats.outputTokens;
  result.reasoning_tokens = stats.reasoningTokens;
  return result;
}

function table(rows: string[][]): string {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows.map((row) => row.map((cell, column) => (column ? cell.padStart(widths[column]) : cell.padEnd(widths[column]))).join("  ")).join("\n");
}

export function summarize(results: Result[], profiles: string[], tasks: Task[]): string {
  const average = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  const header = ["profile", "passed", "avg steps", "avg tools", "avg in", "cache%", "avg out", "avg sec"];
  const rows = profiles.map((profile) => {
    const mine = results.filter((result) => result.profile === profile);
    const totalIn = sum(mine.map((result) => result.input_tokens));
    const totalCached = sum(mine.map((result) => result.cached_tokens));
    const cachePct = totalIn > 0 ? `${Math.round((totalCached / totalIn) * 100)}%` : "-";
    return [
      profile,
      `${mine.filter((result) => result.passed).length}/${mine.length}`,
      average(mine.map((result) => result.steps)).toFixed(1),
      average(mine.map((result) => result.tool_calls)).toFixed(1),
      Math.round(average(mine.map((result) => result.input_tokens))).toLocaleString("en-US"),
      cachePct,
      Math.round(average(mine.map((result) => result.output_tokens))).toLocaleString("en-US"),
      average(mine.map((result) => result.seconds)).toFixed(1),
    ];
  });
  const perTask = tasks.map((task) => [
    task.name,
    ...profiles.map((profile) => {
      const runs = results.filter((result) => result.profile === profile && result.task === task.name);
      return `${runs.filter((result) => result.passed).length}/${runs.length}`;
    }),
  ]);
  return `${table([header, ...rows])}\n\n${table([["task", ...profiles], ...perTask])}`;
}

export async function runOneTask(
  args: Args, credentials: oauth.Credentials | null, profile: string, task: Task, run: number, signal: AbortSignal,
): Promise<Result> {
  return runOne(args, credentials, profile, task, run, signal);
}

/** Evaluate an isolated profile directory (outside profiles/) against a list of tasks with bounded concurrency. */
export async function evaluateGenomeDir(
  args: Args,
  credentials: oauth.Credentials | null,
  genomeDir: string,
  tasks: Task[],
  options: { repeat?: number; concurrency?: number; signal: AbortSignal; onResult?: (result: Result) => void },
): Promise<Result[]> {
  const absDir = path.resolve(genomeDir);
  const profilesDir = path.dirname(absDir);
  const profile = path.basename(absDir);
  const scopedArgs: Args = { ...args, profilesDir, profile };
  const repeat = Math.max(1, options.repeat ?? 1);
  const concurrency = Math.max(1, options.concurrency ?? 1);
  const jobs: { task: Task; run: number }[] = [];
  for (const task of tasks) {
    for (let run = 1; run <= repeat; run++) jobs.push({ task, run });
  }
  const results: (Result | undefined)[] = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    while (!options.signal.aborted) {
      const idx = next++;
      if (idx >= jobs.length) break;
      const { task, run } = jobs[idx];
      const res = await runOne(scopedArgs, credentials, profile, task, run, options.signal);
      results[idx] = res;
      options.onResult?.(res);
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker());
  const outcomes = await Promise.allSettled(workers);
  let fatal: unknown = null;
  for (const outcome of outcomes) {
    if (outcome.status === "rejected" && (fatal === null || isInterrupt(outcome.reason))) fatal = outcome.reason;
  }
  if (fatal !== null) throw fatal;
  return results.filter((item): item is Result => item !== undefined);
}

export async function runEvals(args: Args, credentials: oauth.Credentials | null): Promise<number> {
  const dir = path.resolve(args.eval!);
  const tasks = loadTasks(dir);
  const profiles = (args.profile ?? "default").split(",").map((name) => name.trim()).filter(Boolean);
  for (const name of profiles) {
    if (!PROFILE_NAME.test(name)) throw new Error(`Invalid profile name '${name}'.`);
    if (!fs.existsSync(path.join(args.profilesDir, name)) && name !== "default") throw new Error(`Profile '${name}' not found.`);
  }
  const repeat = Math.max(1, args.repeat);
  const concurrency = Math.max(1, args.concurrency || 1);
  const jobs: { task: Task; profile: string; run: number }[] = [];
  for (const task of tasks) {
    for (const profile of profiles) {
      for (let run = 1; run <= repeat; run++) jobs.push({ task, profile, run });
    }
  }
  const controller = new AbortController();
  const onSigint = () => (controller.signal.aborted ? process.exit(130) : interrupt(controller));
  process.on("SIGINT", onSigint);
  const results: (Result | undefined)[] = new Array(jobs.length);
  let next = 0;
  try {
    const parallel = concurrency > 1 ? `, concurrency=${Math.min(concurrency, jobs.length)}` : "";
    ui.eprint(`eval: ${tasks.length} tasks x ${profiles.length} profiles x ${repeat} runs${parallel} from ${dir}`);
    const worker = async () => {
      while (!controller.signal.aborted) {
        const index = next++;
        if (index >= jobs.length) break;
        const { task, profile, run } = jobs[index];
        const result = await runOne(args, credentials, profile, task, run, controller.signal);
        results[index] = result;
        const verdict = result.passed ? "PASS" : "FAIL";
        const why = result.error ? `: ${result.error.split("\n")[0].slice(0, 120)}` : "";
        ui.eprint(`${verdict}  ${profile}  ${task.name}${repeat > 1 ? ` #${run}` : ""}  (${result.steps} steps, ${result.seconds}s)${why}`);
      }
    };
    const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker());
    const outcomes = await Promise.allSettled(workers);
    let fatal: unknown = null;
    for (const outcome of outcomes) {
      if (outcome.status === "rejected" && (fatal === null || isInterrupt(outcome.reason))) {
        fatal = outcome.reason;
      }
    }
    if (fatal !== null) throw fatal;
  } finally {
    process.off("SIGINT", onSigint);
    const finished = results.filter((result): result is Result => result !== undefined);
    if (finished.length) {
      const file = path.resolve(".hollow", "evals", `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
      writeJson(file, { dir, profiles, repeat, concurrency, results: finished });
      ui.print(`\n${summarize(finished, profiles, tasks)}\n\nresults: ${file}`);
    }
  }
  const finished = results.filter((result): result is Result => result !== undefined);
  return finished.length === jobs.length && finished.every((result) => result.passed) ? 0 : 1;
}
