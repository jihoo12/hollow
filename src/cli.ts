/** Command line entry point. */

import fs from "node:fs";

import { interrupt, isInterrupt } from "./abort.ts";
import * as agent from "./agent.ts";
import * as oauth from "./oauth.ts";
import { DEFAULT_PROFILES_DIR, expandHome } from "./profiles.ts";
import { Repl } from "./repl.ts";
import {
  activateSession, authModeOf, EFFORT_LEVELS, normalizeEffort, printSessions, runSessionTurn, showSessionId,
} from "./sessions.ts";
import type { Args, Session } from "./types.ts";
import { errorText } from "./types.ts";
import * as ui from "./ui.ts";
import { eprint, print } from "./ui.ts";
import { WebApp } from "./web.ts";
import { distillSessionToEval, harvestFeedback } from "./distill.ts";
import * as feedback from "./feedback.ts";
import { runEvals } from "./evals.ts";
import { CRITIC_KINDS, EVOLVE_MODES, runEvolveCli } from "./evolve.ts";

export function loadDotenv(file = ".env"): void {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const at = line.indexOf("=");
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim().replace(/^["']+|["']+$/g, "");
    if (!(key in process.env)) process.env[key] = value;
  }
}

export class UsageError extends Error {}

/** Input piped or redirected into hollow (not a terminal, not /dev/null), or null. Tests replace it. */
export const io = { readStdin: readPipedStdin };

async function readPipedStdin(): Promise<string | null> {
  let stat: fs.Stats;
  try {
    stat = fs.fstatSync(0);
  } catch {
    return null;
  }
  if (!stat.isFIFO() && !stat.isFile()) return null;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** The one-shot prompt: the words given, with piped input attached (or piped input alone). */
export function combinePrompt(words: string[], piped: string | null): string {
  const prompt = words.join(" ");
  const input = piped?.replace(/\s+$/, "") ?? "";
  if (!input.trim()) return prompt;
  if (!prompt.trim()) return input;
  return `${prompt}\n\n<stdin>\n${input}\n</stdin>`;
}

type Kind = "string" | "int" | "flag" | "choice" | "optional";
interface Option {
  flags: string[];
  key: keyof Args;
  kind: Kind;
  help: string;
  choices?: string[];
  value?: unknown; // for "flag": the value set (default true)
  exclusive?: boolean; // in the group of actions that can't be combined
  metavar?: string; // for "optional": what the value is called in --help (default ID)
}

const OPTIONS: Option[] = [
  { flags: ["-m", "--model"], key: "model", kind: "string", help: "Model name (HOLLOW_MODEL)" },
  { flags: ["--effort"], key: "effort", kind: "string", help: `Reasoning effort (${EFFORT_LEVELS.join(", ")}, default)` },
  { flags: ["--base-url"], key: "baseUrl", kind: "string", help: "Chat Completions API URL (OPENAI_BASE_URL)" },
  { flags: ["--api-key"], key: "apiKey", kind: "string", help: "API key (OPENAI_API_KEY)" },
  { flags: ["--auth"], key: "auth", kind: "choice", choices: ["auto", "api-key", "oauth"], help: "Authentication mode (default: auto)" },
  { flags: ["--client-id"], key: "clientId", kind: "string", help: "Pre-registered OpenAI OAuth client ID (default: dynamic registration)" },
  { flags: ["--oauth-port"], key: "oauthPort", kind: "int", help: "Localhost callback port for --login (default: 0 for auto)" },
  { flags: ["--system"], key: "system", kind: "string", help: "Override the system prompt" },
  { flags: ["--prompt-file"], key: "promptFile", kind: "string", help: "Use this file instead of the profile's PROMPT.md" },
  { flags: ["--profile"], key: "profile", kind: "string", help: "Harness profile name" },
  { flags: ["--profiles-dir"], key: "profilesDir", kind: "string", help: "Where profiles live" },
  { flags: ["--sessions-dir"], key: "sessionsDir", kind: "string", help: "Where sessions are saved" },
  { flags: ["--max-steps"], key: "maxSteps", kind: "int", help: "Steps per turn (default 0 = unlimited; 50 for --eval)" },
  { flags: ["--timeout"], key: "timeout", kind: "int", help: "Seconds per bash command (default 30)" },
  {
    flags: ["--context-warn"], key: "contextWarn", kind: "int",
    help: `Remind the model to prune its context above this many tokens (default ${agent.DEFAULT_CONTEXT_WARN}, 0 = never)`,
  },
  { flags: ["--confirm"], key: "confirm", kind: "flag", help: "Ask before running each bash command" },
  { flags: ["--json"], key: "json", kind: "flag", help: "Print the turn as JSON lines on stdout (needs a prompt or piped input)" },
  { flags: ["--web"], key: "web", kind: "flag", help: "Open the browser UI instead of the terminal REPL" },
  { flags: ["--port"], key: "port", kind: "int", help: "Port for --web (default 8765, falling back to a free one; 0 = any free port)" },
  { flags: ["--no-browser"], key: "noBrowser", kind: "flag", help: "With --web, print the URL without opening a browser" },
  { flags: ["--resume"], key: "resume", kind: "optional", exclusive: true, help: "Resume by ID, unique prefix, or latest" },
  { flags: ["--continue", "-c"], key: "resume", kind: "flag", value: "", exclusive: true, help: "Resume the latest session" },
  { flags: ["--sessions"], key: "sessions", kind: "flag", exclusive: true, help: "List saved sessions and exit" },
  {
    flags: ["--eval"], key: "eval", kind: "string", exclusive: true,
    help: "Run the task files in this folder and report how the profile does (--profile a,b compares several)",
  },
  {
    flags: ["--evolve"], key: "evolve", kind: "string", exclusive: true,
    help: "Run closed-loop autopoietic harness evolution on this eval folder",
  },
  { flags: ["--holdout"], key: "holdout", kind: "string", help: "With --evolve, add holdout tasks from a separate eval folder" },
  { flags: ["--generations"], key: "generations", kind: "int", help: "With --evolve, number of evolution generations (default 3)" },
  { flags: ["--branches"], key: "branches", kind: "int", help: "With --evolve, candidate mutations per generation (default 2)" },
  {
    flags: ["--evolve-mode"], key: "evolveMode", kind: "choice", choices: [...EVOLVE_MODES],
    help: `With --evolve, ablation mode (${EVOLVE_MODES.join(", ")}; default: full)`,
  },
  {
    flags: ["--critic"], key: "critic", kind: "choice", choices: [...CRITIC_KINDS],
    help: `With --evolve, diagnosis/mutation critic (${CRITIC_KINDS.join(", ")}; default: hollow)`,
  },
  {
    flags: ["--distill"], key: "distill", kind: "optional", exclusive: true,
    help: "Distill a session's failure trace (ID, prefix, or latest) into a verified regression eval",
  },
  {
    flags: ["--feedback"], key: "feedback", kind: "flag", exclusive: true,
    help: "Show how your turns were received (edits, re-asks, Stop, commits) across saved sessions",
  },
  {
    flags: ["--harvest"], key: "harvest", kind: "optional", exclusive: true, metavar: "N",
    help: "Distill up to N (default 3) badly received turns into verified evals under evals/distilled",
  },
  { flags: ["--repeat"], key: "repeat", kind: "int", help: "With --eval/--evolve, runs per task and profile (default 1)" },
  { flags: ["--concurrency", "-j"], key: "concurrency", kind: "int", help: "With --eval/--evolve, parallel runs (default 1, HOLLOW_EVAL_CONCURRENCY)" },
  { flags: ["--login"], key: "login", kind: "flag", exclusive: true, help: "Sign in with ChatGPT (official OAuth) and exit" },
  { flags: ["--logout"], key: "logout", kind: "flag", exclusive: true, help: "Revoke and remove saved ChatGPT OAuth credentials" },
  { flags: ["--models"], key: "models", kind: "flag", exclusive: true, help: "List available ChatGPT OAuth models and exit" },
  { flags: ["-h", "--help"], key: "help", kind: "flag", help: "Show this help and exit" },
];

export function helpText(): string {
  const lines = [
    "usage: hollow [options] [prompt ...]",
    "",
    "hollow - minimal AI agent harness",
    "",
    "  prompt                One-shot prompt (omit for the interactive REPL). Piped input is",
    "                        added to it, or is the prompt when none is given.",
    "",
  ];
  for (const option of OPTIONS) {
    const takes = option.kind === "flag" ? "" : option.kind === "optional" ? ` [${option.metavar ?? "ID"}]` : option.kind === "choice" ? ` {${option.choices!.join(",")}}` : " VALUE";
    const left = `  ${option.flags.join(", ")}${takes}`;
    lines.push(left.length < 22 ? left.padEnd(22) + option.help : `${left}\n${" ".repeat(22)}${option.help}`);
  }
  return lines.join("\n");
}

function envInt(name: string): number | null {
  const value = process.env[name];
  if (!value) return null;
  const number = Number(value);
  if (!Number.isInteger(number)) throw new UsageError(`${name} must be an integer, not '${value}'`);
  return number;
}

export function defaultArgs(): Args {
  const env = process.env;
  return {
    prompt: [],
    model: env.HOLLOW_MODEL || null,
    effort: env.HOLLOW_EFFORT ?? null,
    baseUrl: env.OPENAI_BASE_URL || null,
    apiKey: env.OPENAI_API_KEY ?? "",
    auth: "auto",
    clientId: env.OPENAI_OAUTH_CLIENT_ID || null,
    oauthPort: envInt("HOLLOW_OAUTH_PORT") ?? 0,
    system: env.HOLLOW_SYSTEM_PROMPT ?? null,
    promptFile: env.HOLLOW_PROMPT_FILE || null,
    profile: env.HOLLOW_PROFILE || null,
    profilesDir: env.HOLLOW_PROFILES_DIR || DEFAULT_PROFILES_DIR,
    sessionsDir: env.HOLLOW_SESSIONS_DIR || ".hollow/sessions",
    maxSteps: envInt("HOLLOW_MAX_STEPS"),
    timeout: 30,
    contextWarn: envInt("HOLLOW_CONTEXT_WARN"),
    confirm: false,
    json: false,
    web: false,
    port: envInt("HOLLOW_WEB_PORT"),
    noBrowser: false,
    resume: null,
    sessions: false,
    eval: null,
    evolve: null,
    holdout: null,
    generations: 3,
    branches: 2,
    evolveMode: "full",
    critic: "hollow",
    distill: null,
    feedback: false,
    harvest: null,
    repeat: 1,
    concurrency: envInt("HOLLOW_EVAL_CONCURRENCY") ?? 1,
    login: false,
    logout: false,
    models: false,
    help: false,
  };
}

export function parseArgs(argv: string[]): Args {
  const args = defaultArgs() as unknown as Record<string, unknown>;
  const byFlag = new Map(OPTIONS.flatMap((option) => option.flags.map((flag) => [flag, option] as const)));
  let exclusive: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") {
      (args.prompt as string[]).push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      (args.prompt as string[]).push(token);
      continue;
    }
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const flag = eq > 0 ? token.slice(0, eq) : token;
    const option = byFlag.get(flag);
    if (!option) throw new UsageError(`unrecognized argument: ${token}`);
    if (option.exclusive) {
      if (exclusive !== null && exclusive !== flag) throw new UsageError(`argument ${flag}: not allowed with argument ${exclusive}`);
      exclusive = flag;
    }
    const inline = eq > 0 ? token.slice(eq + 1) : null;
    if (option.kind === "flag") {
      if (inline !== null) throw new UsageError(`argument ${flag}: ignored explicit argument '${inline}'`);
      args[option.key] = option.value ?? true;
      continue;
    }
    if (option.kind === "optional") {
      const next = argv[i + 1];
      if (inline !== null) args[option.key] = inline;
      else if (next !== undefined && !next.startsWith("-")) args[option.key] = argv[++i];
      else args[option.key] = "";
      continue;
    }
    let value = inline;
    if (value === null) {
      if (i + 1 >= argv.length) throw new UsageError(`argument ${flag}: expected one argument`);
      value = argv[++i];
    }
    if (option.kind === "int") {
      const number = Number(value);
      if (!value.trim() || !Number.isInteger(number)) throw new UsageError(`argument ${flag}: invalid int value: '${value}'`);
      args[option.key] = number;
    } else if (option.kind === "choice") {
      if (!option.choices!.includes(value)) {
        throw new UsageError(`argument ${flag}: invalid choice: '${value}' (choose from ${option.choices!.join(", ")})`);
      }
      args[option.key] = value;
    } else {
      args[option.key] = value;
    }
  }
  const parsed = args as unknown as Args;
  parsed.sessionsDir = expandHome(parsed.sessionsDir);
  parsed.profilesDir = expandHome(parsed.profilesDir);
  return parsed;
}

export function selectCredentials(args: Args): oauth.Credentials | null {
  if (args.auth === "api-key" || (args.auth === "auto" && (args.apiKey || args.baseUrl))) return null;
  const credentials = oauth.loadCredentials();
  if (credentials === null && args.auth === "oauth") throw new Error("No OAuth credentials found. Run --login to sign in.");
  return credentials;
}

/** One prompt from the command line: Ctrl+C stops the turn (saving progress), a second one quits. */
async function runOnce(args: Args, shell: { session: Session }, credentials: oauth.Credentials | null, prompt: string) {
  const controller = new AbortController();
  const onSigint = () => {
    if (controller.signal.aborted) process.exit(130);
    interrupt(controller);
  };
  process.on("SIGINT", onSigint);
  try {
    if (!args.json) return await runSessionTurn(args, shell.session, credentials, prompt, controller.signal);
    const out = new ui.JsonLines();
    const stats = agent.newStats();
    out.emit("turn_start", { session: shell.session.id, text: prompt });
    try {
      await ui.use(out, () => runSessionTurn(args, shell.session, credentials, prompt, controller.signal, { stats }));
    } catch (error) {
      if (error instanceof agent.MaxStepsReached) {
        out.emit("incomplete", {
          session: shell.session.id,
          reason: "max_steps",
          max_steps: error.maxSteps,
          summary: error.summary,
          stats,
        });
      } else {
        out.emit("error", { text: isInterrupt(error) ? "interrupted" : errorText(error), stats });
      }
      throw error;
    }
    const last = shell.session.messages.at(-1);
    const answer = last?.role === "assistant" ? (last.content ?? "") : "";
    out.emit("done", { session: shell.session.id, answer, stats });
  } finally {
    process.off("SIGINT", onSigint);
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  loadDotenv();
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    eprint("usage: hollow [options] [prompt ...]  (--help for the full list)");
    eprint(`hollow: error: ${error.message}`);
    return 2;
  }
  if (args.help) {
    print(helpText());
    return 0;
  }
  let shell: Repl | WebApp | null = null;
  try {
    if (args.login) {
      const saved = await oauth.login({ clientId: args.clientId, port: args.oauthPort });
      eprint(`[OAuth credentials saved to ${saved}]`);
      return 0;
    }
    if (args.logout) {
      eprint((await oauth.logout()) ? "[logged out]" : "[no saved OAuth credentials]");
      return 0;
    }
    if (args.models) {
      const credentials = oauth.loadCredentials();
      if (credentials === null) throw new Error("No OAuth credentials found. Run --login to sign in.");
      for (const [slug, name] of await oauth.listModels(credentials)) print(name !== slug ? `${slug}\t${name}` : slug);
      return 0;
    }
    if (args.sessions) {
      printSessions(args.sessionsDir);
      return 0;
    }

    normalizeEffort(args.effort);
    if (args.eval !== null) {
      if (args.prompt.length || args.web || args.json) throw new Error("--eval takes no prompt, --web or --json.");
      return await runEvals(args, selectCredentials(args));
    }
    if (args.evolve !== null) {
      if (args.prompt.length || args.web || args.json) throw new Error("--evolve takes no prompt, --web or --json.");
      return await runEvolveCli(args, selectCredentials(args));
    }
    if (args.feedback) {
      print(feedback.report(args.sessionsDir));
      return 0;
    }
    if (args.harvest !== null) {
      if (args.web || args.json) throw new Error("--harvest cannot be combined with --web or --json.");
      const limit = args.harvest === "" ? 3 : Number.parseInt(args.harvest, 10);
      if (!Number.isInteger(limit) || limit < 1) throw new Error(`--harvest takes a positive count, not '${args.harvest}'.`);
      const outcomes = await harvestFeedback(args, selectCredentials(args), {
        limit,
        onOutcome: (o) => {
          const what = feedback.describeTurn(o.turn);
          if (o.result?.saved) print(`[kept] ${o.result.file}  ← ${what}`);
          else eprint(`[rejected] ${o.error ?? o.result?.validity.reason ?? "failed validity gate"}  ← ${what}`);
        },
      });
      if (!outcomes.length) print("Nothing to harvest: no badly received turns that were not harvested yet (see --feedback).");
      return 0;
    }
    if (args.distill !== null) {
      if (args.web || args.json) throw new Error("--distill cannot be combined with --web or --json.");
      const credentials = selectCredentials(args);
      const session = await activateSession(args, authModeOf(credentials), args.distill);
      const note = args.prompt.join(" ").trim();
      const res = await distillSessionToEval(args, credentials, session, { note, verifyBaseline: true });
      if (!res.saved) {
        eprint(`[distill rejected] ${res.validity.reason ?? "failed validity gate"}`);
        return 1;
      }
      print(
        `Distilled regression eval: ${res.file}\n` +
        `Failure mode: ${res.draft.failureMode}\n` +
        `Validity: setup=OK, checkFailsOnBase=OK, baselinePassed=${res.validity.baselinePassed}`,
      );
      return 0;
    }
    if (args.web && args.prompt.length) throw new Error("--web takes no prompt: type it in the browser.");
    if (args.web && args.json) throw new Error("--json is for one-shot prompts, not --web.");
    if (args.json && args.confirm) throw new Error("--confirm needs someone to answer; it can't be used with --json.");
    const prompt = args.web ? "" : combinePrompt(args.prompt, await io.readStdin());
    if (args.json && !prompt.trim()) throw new Error("--json needs a prompt (as arguments or piped in).");
    const credentials = selectCredentials(args);
    const session = await activateSession(args, authModeOf(credentials), args.resume);
    shell = args.web ? new WebApp(args, credentials, session) : new Repl(args, credentials, session);
    showSessionId(shell.session);
    if (prompt.trim()) await runOnce(args, shell, credentials, prompt);
    else await shell.run();
    return 0;
  } catch (error) {
    if (isInterrupt(error)) {
      eprint();
      return 130;
    }
    eprint(`[error] ${errorText(error)}`);
    return 1;
  } finally {
    if (shell !== null) showSessionId(shell.session);
  }
}
