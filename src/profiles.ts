/** Harness profiles: the prompt, config, tools and web UI the agent can edit itself. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildInitialMessages, type Refresh } from "./agent.ts";
import { listDelegatesFrom } from "./delegates.ts";
import { loadHooks } from "./hooks.ts";
import { loadTools } from "./tools.ts";
import type { Args, Session } from "./types.ts";
import { errorText, isRecord } from "./types.ts";

export const CORE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WEB_DIR = path.join(CORE_DIR, "web");
/** The profiles shipped with hollow: the starting point for a new "default" profile. */
export const BUNDLED_PROFILES_DIR = path.join(path.dirname(CORE_DIR), "profiles");
/**
 * Installed from npm, the package sits under node_modules: read-only for many users, replaced on every
 * update, and Node will not run the profile's .ts tools from there. Profiles then live in ~/.hollow/profiles.
 * Run from a checkout, they stay in the repository's profiles/.
 */
export const INSTALLED = CORE_DIR.split(path.sep).includes("node_modules");
export const DEFAULT_PROFILES_DIR = INSTALLED ? path.join(os.homedir(), ".hollow", "profiles") : BUNDLED_PROFILES_DIR;
export const DEFAULT_PROFILE = "default";
export const FALLBACK_PROMPT = "You are a helpful assistant with a bash tool. Use it when needed.";
export const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const SKIP_COPY = new Set(["node_modules", "__pycache__", ".snapshots"]);

/**
 * What a missing "default" profile starts as: a copy of the bundled default profile (prompt and file tools).
 * Tests set dir to null to start from the one-line fallback prompt.
 */
export const starter: { dir: string | null } = { dir: path.join(BUNDLED_PROFILES_DIR, DEFAULT_PROFILE) };

/** Fill {{name}} placeholders; unknown names are left as they are. */
export function renderTemplate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{\s*([A-Za-z_]+)\s*\}\}/g, (match, name: string) => (Object.hasOwn(vars, name) ? vars[name] : match));
}

/**
 * Everything the harness says to a model comes from the profile: PROMPT.md is the system prompt, and
 * prompts/<name>.md are the situational texts (subagent, delegate, recovery, context-warn, max-steps).
 * A missing file means nothing is said.
 */
export type PromptFn = (name: string, vars?: Record<string, string>) => string;

export function profilePrompt(profile: string, name: string, vars: Record<string, string> = {}): string {
  const file = path.join(profile, "prompts", `${name}.md`);
  return isFile(file) ? renderTemplate(fs.readFileSync(file, "utf8"), vars).trim() : "";
}

/** True if config.json explicitly disables all system/situational/injected prompts ("prompts": false). */
export function promptsDisabled(config: Record<string, unknown>): boolean {
  return config.prompts === false;
}

/** True if config.json explicitly disables guard hooks ("hooks": false). */
export function hooksDisabled(config: Record<string, unknown>): boolean {
  return config.hooks === false;
}

/** The profile's prompts/*.md, for the agent loop and delegated tasks. */
export function makePrompts(args: ProfileArgs, session?: Session | null): PromptFn {
  return (name, vars) => {
    const dir = profileDir(args, session);
    if (promptsDisabled(readConfig(dir).config)) return "";
    return profilePrompt(dir, name, vars);
  };
}

const WORKSPACE_GUIDES = ["AGENTS.md", "HOLLOW.md", "CLAUDE.md", "README.md", "README.ko.md"];
const WORKSPACE_MANIFESTS = ["package.json", "pyproject.toml", "Cargo.toml", "go.mod", "Makefile"];
const MAX_MANIFEST_BYTES = 65_536;

/** Strip control characters/newlines and bound untrusted names before embedding in metadata. */
function cleanLabel(value: string, max = 48): string {
  const safe = value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return safe.length > max ? safe.slice(0, max - 1) + "…" : safe;
}

/** Read a small regular file safely without following symlinks or blocking on FIFOs. */
function readSmallRegularFile(file: string, maxBytes = MAX_MANIFEST_BYTES): string | null {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Compact, sanitized workspace snapshot for zero-turn grounding (frozen per turn to preserve prompt cache). */
export function workspaceHint(cwd: string = process.cwd()): string {
  const parts: string[] = [`cwd: ${cleanLabel(cwd, 160)}`];
  try {
    const entries = fs.readdirSync(cwd, { withFileTypes: true });
    const names = new Set(entries.map((entry) => entry.name));
    const guides = WORKSPACE_GUIDES.filter((file) => names.has(file));
    if (guides.length) parts.push(`docs: ${guides.join(", ")}`);
    const manifests = WORKSPACE_MANIFESTS.filter((file) => names.has(file));
    if (manifests.length) parts.push(`manifests: ${manifests.join(", ")}`);
    if (names.has("package.json")) {
      const raw = readSmallRegularFile(path.join(cwd, "package.json"));
      if (raw) {
        try {
          const pkg = JSON.parse(raw);
          if (isRecord(pkg) && isRecord(pkg.scripts)) {
            const scripts = Object.keys(pkg.scripts).slice(0, 10).map((key) => cleanLabel(key, 32)).filter(Boolean);
            if (scripts.length) parts.push(`npm scripts: ${scripts.join(", ")}`);
          }
        } catch {
          // ignore malformed package.json
        }
      }
    }
    const top = entries
      .filter((entry) => !entry.name.startsWith(".") && entry.name !== "node_modules")
      .map((entry) => cleanLabel(entry.name) + (entry.isDirectory() ? "/" : ""))
      .filter(Boolean)
      .sort()
      .slice(0, 20);
    if (top.length) parts.push(`top-level: ${top.join(", ")}`);
  } catch {
    // ignore inaccessible cwd
  }
  return parts.join(" | ");
}

const WEB_VISUALS_HINT =
  "- **Reply with live visuals & math when they beat prose.** In `hollow --web`, fenced `widget`, `d3`, `html`, and `svg` " +
  "blocks render live inside sandboxed frames with **D3.js v7** (`d3`) preloaded, hollow's theme CSS vars (`--bg`, `--panel`, " +
  "`--text`, `--muted`, `--border`, `--accent`, `--accent-2`, `--ok`, `--bad`) synced to light/dark mode, and " +
  "`hollow.compose(text)` to prefill the user's input box on click without auto-sending (`d3` blocks take pure JS using " +
  "`root`/`#app` or full HTML). KaTeX renders `$...$` / `$$...$$` math.";

export interface PromptVarOptions {
  web?: boolean;
  cwd?: string;
  workspace?: string;
}

/** The values PROMPT.md can use. */
export function promptVars(
  profile: string, profilesDir: string, errors: string[], options: PromptVarOptions = {},
): Record<string, string> {
  const available = listDelegatesFrom(readConfig(profile).config)
    .filter((item) => item.available)
    .map((item) => (item.model ? `${item.name} (${item.model})` : item.name));
  const cwd = options.cwd ?? process.cwd();
  return {
    profile: path.basename(profile),
    profile_dir: profile,
    profiles_dir: profilesDir,
    core_dir: CORE_DIR,
    web_dir: WEB_DIR,
    evals_readme: path.join(path.dirname(CORE_DIR), "evals", "README.md"),
    node_version: process.versions.node,
    delegates: available.length ? available.join(", ") : "none installed",
    cwd,
    workspace: options.workspace ?? workspaceHint(cwd),
    web_hint: options.web ? WEB_VISUALS_HINT : "",
    profile_errors: errors.length ? "Fix these profile errors:\n" + errors.map((error) => `- ${error}`).join("\n") : "",
  };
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
    const source =
      name === DEFAULT_PROFILE
        ? starter.dir
        : starter.dir
          ? path.join(BUNDLED_PROFILES_DIR, name)
          : null;
    if (source && isFile(path.join(source, "PROMPT.md"))) {
      fs.cpSync(source, dir, { recursive: true, filter: (file) => !SKIP_COPY.has(path.basename(file)) });
    } else if (name === DEFAULT_PROFILE) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "PROMPT.md"), FALLBACK_PROMPT + "\n");
    } else {
      throw new Error(`Profile '${name}' not found. Create it with /profile new ${name}.`);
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

export interface ProfileUiLayer {
  dir: string;
  css: boolean;
  js: boolean;
}

/** Optional ui/custom.css and/or ui/custom.js layered onto the built-in page (when ui/index.html is absent). */
export function profileUiLayer(profile: string): ProfileUiLayer | null {
  const dir = path.join(profile, "ui");
  if (isFile(path.join(dir, "index.html"))) return null;
  const css = isFile(path.join(dir, "custom.css"));
  const js = isFile(path.join(dir, "custom.js"));
  return css || js ? { dir, css, js } : null;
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

/** Problems the agent should fix in its profile: tools/hooks that fail to load, a broken config.json. */
async function profileErrors(profile: string): Promise<string[]> {
  const { config, error: configError } = readConfig(profile);
  const { errors } = await loadTools(profile);
  const hookErrors = hooksDisabled(config) ? [] : (await loadHooks(profile)).errors;
  return [...errors, ...hookErrors, ...(configError ? [configError] : [])];
}

export async function loadSystemPrompt(
  args: Args, session?: Session | null, errors?: string[], options: { cwd?: string; workspace?: string } = {},
): Promise<string> {
  if (args.system !== null) return args.system;
  const profile = profileDir(args, session);
  const { config } = readConfig(profile);
  if (promptsDisabled(config) && !args.promptFile) return "";
  const promptFile = args.promptFile ? expandHome(args.promptFile) : path.join(profile, "PROMPT.md");
  const template = args.promptFile || isFile(promptFile) ? fs.readFileSync(promptFile, "utf8") : "";
  const problems = errors ?? (await profileErrors(profile));
  const vars = promptVars(profile, path.resolve(args.profilesDir), problems, {
    web: args.web, cwd: options.cwd, workspace: options.workspace,
  });
  let prompt = renderTemplate(template, vars).replace(/\n{3,}/g, "\n\n");
  // errors must reach the model even when PROMPT.md has no place for them
  if (problems.length && !/\{\{\s*profile_errors\s*\}\}/.test(template)) prompt += "\n\n" + vars.profile_errors;
  return prompt.trim();
}

/** Reload the system prompt, tools, and guard hooks before each step, so the agent's own edits apply right away. */
export function makeRefresh(args: Args, session: Session, cwd?: string, frozenWorkspace?: string): Refresh {
  const profile = profileDir(args, session);
  // Freeze the workspace snapshot for the turn so file edits don't churn the system prompt and break prompt caching.
  const workspace = frozenWorkspace ?? workspaceHint(cwd);
  return async () => {
    const { config, error: configError } = readConfig(profile);
    const { specs, handlers, errors } = await loadTools(profile);
    const loadedHooks = hooksDisabled(config) ? { hooks: [], errors: [] } : await loadHooks(profile);
    errors.push(...loadedHooks.errors);
    if (configError) errors.push(configError);
    return { system: await loadSystemPrompt(args, session, errors, { cwd, workspace }), specs, handlers, hooks: loadedHooks.hooks };
  };
}

export async function applySystemPrompt(args: Args, session: Session): Promise<void> {
  const initial = buildInitialMessages(await loadSystemPrompt(args, session));
  session.messages = [...initial, ...session.messages.filter((message) => message.role !== "system")];
}
