/** Harness profiles: the prompt, config, tools and web UI the agent can edit itself. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildInitialMessages, type Refresh } from "./agent.ts";
import { loadTools } from "./tools.ts";
import type { Args, Session } from "./types.ts";
import { errorText, isRecord } from "./types.ts";

export const CORE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WEB_DIR = path.join(CORE_DIR, "web");
export const DEFAULT_PROFILES_DIR = path.join(path.dirname(CORE_DIR), "profiles");
export const DEFAULT_PROFILE = "default";
export const FALLBACK_PROMPT = "You are a helpful assistant with a bash tool. Use it when needed.";
export const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const SKIP_COPY = new Set(["node_modules", "__pycache__", ".snapshots"]);

/**
 * What a missing "default" profile starts as: a copy of the bundled default profile (prompt and file tools).
 * Tests set dir to null to start from the one-line fallback prompt.
 */
export const starter: { dir: string | null } = { dir: path.join(DEFAULT_PROFILES_DIR, DEFAULT_PROFILE) };

export function selfNote(name: string, dir: string, root: string): string {
  const core = CORE_DIR;
  return `[hollow] Profile "${name}" at ${dir} (core: ${core}/).
You can upgrade your own harness by editing this profile. Changes apply on your next step (config.json: next turn).
- PROMPT.md: your instructions. config.json: {"model": "...", "effort": "..."}.
- tools/<name>.ts: a new tool, run by Node.js ${process.versions.node} with types stripped (no enums or namespaces). \
Export SPEC = {name, description, parameters} (JSON schema) and run(args, ctx) returning a string (or a Promise of one). \
ctx = {signal, cwd, timeout, log(text)}: pass ctx.signal to long work so Stop can end it, resolve relative paths \
against ctx.cwd, and call ctx.log to show progress to the user.
- ui/: the web UI (hollow --web). If ui/index.html exists, it is served instead of the built-in page \
(${WEB_DIR}/). To change the UI, start from a copy (cp -r ${WEB_DIR} ${dir}/ui) and edit it: open pages reload \
when you save. The page's API is in ${WEB_DIR}/API.md. /_safe/ always serves the built-in page, so a broken UI \
never locks the user out.
You may share a group chat with other AI agents (claude, agy): their messages reach you as "[name]: text", and \
writing @name in your reply hands them the conversation.
The profile is saved before every turn: the user sees what you changed with /diff and can revert it with /undo.
To measure a change instead of guessing, run task files against profiles: \
node ${core}/main.ts --eval <folder> --profile <old>,<new> (format: ${path.join(path.dirname(core), "evals", "README.md")}).
Your context is yours to manage: nothing trims the conversation for you. With the context tool, list it and \
cut large tool outputs or finished sub-tasks down to what still matters (set), or fold old stretches into a short \
note (replace). Prune before the context grows large; keep facts, decisions and open threads you still need. \
config.json "context_warn" (tokens, 0 = off) sets when the harness reminds you.
Keep a profile general for its purpose. For task-specific setups, make a new profile \
(cp -r ${dir} ${root}/<name>) and ask the user to switch with /profile <name>. Edit the core only for changes every profile needs.`;
}

type ProfileArgs = Pick<Args, "profile" | "profilesDir">;

export function expandHome(file: string): string {
  return file === "~" || file.startsWith("~/") ? path.join(os.homedir(), file.slice(1)) : file;
}

export function profileName(args: ProfileArgs, session?: Session | null): string {
  return args.profile || session?.profile || DEFAULT_PROFILE;
}

/** The active profile directory, creating "default" if it is missing. */
export function profileDir(args: ProfileArgs, session?: Session | null): string {
  const name = profileName(args, session);
  if (!PROFILE_NAME.test(name)) throw new Error(`Invalid profile name '${name}'.`);
  const dir = path.resolve(args.profilesDir, name);
  if (!isDirectory(dir)) {
    if (name !== DEFAULT_PROFILE) throw new Error(`Profile '${name}' not found. Create it with /profile new ${name}.`);
    if (starter.dir && isFile(path.join(starter.dir, "PROMPT.md"))) {
      fs.cpSync(starter.dir, dir, { recursive: true, filter: (file) => !SKIP_COPY.has(path.basename(file)) });
    } else {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "PROMPT.md"), FALLBACK_PROMPT + "\n");
    }
  }
  return dir;
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The profile's own web UI folder, or null if it has none (the built-in page is used). */
export function profileUiDir(profile: string): string | null {
  const dir = path.join(profile, "ui");
  return isFile(path.join(dir, "index.html")) ? dir : null;
}

export function readConfig(profile: string): { config: Record<string, unknown>; error: string | null } {
  const file = path.join(profile, "config.json");
  if (!isFile(file)) return { config: {}, error: null };
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { config: {}, error: `config.json: ${errorText(error)}` };
  }
  if (!isRecord(data)) return { config: {}, error: "config.json: expected a JSON object" };
  return { config: data, error: null };
}

export function profileConfig(args: ProfileArgs, session?: Session | null): Record<string, unknown> {
  const name = profileName(args, session);
  if (!PROFILE_NAME.test(name)) return {};
  return readConfig(path.join(args.profilesDir, name)).config;
}

export function listProfiles(directory: string): string[] {
  if (!isDirectory(directory)) return [];
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && PROFILE_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

export function createProfile(directory: string, name: string, source: string | null): string {
  if (!PROFILE_NAME.test(name) || name === "new") throw new Error(`Invalid profile name '${name}'.`);
  const target = path.join(directory, name);
  if (fs.existsSync(target)) throw new Error(`Profile '${name}' already exists.`);
  if (source !== null) {
    fs.cpSync(source, target, { recursive: true, filter: (file) => !SKIP_COPY.has(path.basename(file)) });
  } else {
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "PROMPT.md"), FALLBACK_PROMPT + "\n");
  }
  return target;
}

/** Problems the agent should fix in its profile: tools that fail to load, a broken config.json. */
async function profileErrors(profile: string): Promise<string[]> {
  const { errors } = await loadTools(profile);
  const configError = readConfig(profile).error;
  return configError ? [...errors, configError] : errors;
}

export async function loadSystemPrompt(args: Args, session?: Session | null, errors?: string[]): Promise<string> {
  if (args.system !== null) return args.system;
  const profile = profileDir(args, session);
  const promptFile = args.promptFile ? expandHome(args.promptFile) : path.join(profile, "PROMPT.md");
  const base = args.promptFile || isFile(promptFile) ? fs.readFileSync(promptFile, "utf8").trim() : "";
  const problems = errors ?? (await profileErrors(profile));
  let note = selfNote(path.basename(profile), profile, path.resolve(args.profilesDir));
  if (problems.length) note += "\nFix these profile errors:\n" + problems.map((error) => `- ${error}`).join("\n");
  return `${base}\n\n${note}`.trim();
}

/** Reload the system prompt and tools before each step, so the agent's own edits apply right away. */
export function makeRefresh(args: Args, session: Session): Refresh {
  const profile = profileDir(args, session);
  return async () => {
    const { specs, handlers, errors } = await loadTools(profile);
    const configError = readConfig(profile).error;
    if (configError) errors.push(configError);
    return { system: await loadSystemPrompt(args, session, errors), specs, handlers };
  };
}

export async function applySystemPrompt(args: Args, session: Session): Promise<void> {
  const initial = buildInitialMessages(await loadSystemPrompt(args, session));
  session.messages = [...initial, ...session.messages.filter((message) => message.role !== "system")];
}
