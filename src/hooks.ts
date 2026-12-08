/**
 * Deterministic Guard/Hook Gene runtime (hooks/*.ts) & 4-Layer Typed Harness Genome inspection.
 *
 * Hooks compile brittle prompt rules into 0-token deterministic runtime guards ("Prompt-to-Code"):
 * - beforeTool(ctx): inspect/modify args or deterministically block doomed/looping/unsafe calls
 * - afterTool(ctx): run fast deterministic checks (syntax, lint, invariants) and append feedback
 *
 * Each file in <profile>/hooks/*.ts (or .js/.mjs) exports:
 *   export const HOOK = { name: "...", description: "..." };
 *   export function beforeTool(ctx) { ... }   // optional
 *   export function afterTool(ctx) { ... }    // optional
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Interrupted, throwIfAborted } from "./abort.ts";
import * as context from "./context.ts";
import { TOOL_FILE, TOOL_NAME, untilAborted } from "./tools.ts";
import type { ToolArgs } from "./types.ts";
import { errorText, isRecord } from "./types.ts";

export const HOOK_TIMEOUT_MS = 3_000;

export interface RecentToolCall {
  step: number;
  tool: string;
  argsPreview: string;
  error?: boolean;
}

export interface HookBeforeContext {
  tool: string;
  args: ToolArgs;
  cwd: string;
  step: number;
  recentCalls: RecentToolCall[];
  signal?: AbortSignal;
}

export type HookBeforeDecision =
  | void
  | null
  | undefined
  | { action: "allow"; args?: ToolArgs; note?: string }
  | { action: "block"; reason: string };

export interface HookAfterContext {
  tool: string;
  args: ToolArgs;
  output: string;
  error: boolean;
  cwd: string;
  step: number;
  recentCalls: RecentToolCall[];
  signal?: AbortSignal;
}

export type HookAfterDecision =
  | void
  | null
  | undefined
  | { append?: string; replace?: string };

export interface LoadedHook {
  name: string;
  description: string;
  file: string;
  beforeTool?: (ctx: HookBeforeContext) => HookBeforeDecision | Promise<HookBeforeDecision>;
  afterTool?: (ctx: HookAfterContext) => HookAfterDecision | Promise<HookAfterDecision>;
}

export interface LoadedHooks {
  hooks: LoadedHook[];
  errors: string[];
}

export interface BeforeHooksOutcome {
  blocked: boolean;
  reason?: string;
  hookName?: string;
  args: ToolArgs;
  notes: string[];
}

export interface AfterHooksOutcome {
  output: string;
  triggered: string[];
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string, signal?: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`hook '${label}' timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return untilAborted(Promise.race([promise, timeout]), signal).finally(() => clearTimeout(timer));
}

/** Load profile guard hooks from hooks/*.ts (or .js/.mjs), cache-busted on mtime/size. */
export async function loadHooks(profile: string): Promise<LoadedHooks> {
  const hooks: LoadedHook[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  const dir = path.join(profile, "hooks");
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((file) => TOOL_FILE.test(file)).sort();
  } catch {
    return { hooks, errors };
  }
  for (const file of files) {
    try {
      const full = path.join(dir, file);
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      const url = `${pathToFileURL(full).href}?v=${stat.mtimeMs}-${stat.size}`;
      const mod = await import(url);
      const meta: unknown = mod.HOOK;
      if (!isRecord(meta)) throw new TypeError("missing HOOK export (an object with name, description)");
      const name = meta.name;
      if (typeof name !== "string" || !TOOL_NAME.test(name)) {
        throw new Error(`invalid hook name ${JSON.stringify(name)}`);
      }
      if (seen.has(name)) throw new Error(`duplicate hook name '${name}'`);
      const beforeTool = typeof mod.beforeTool === "function" ? mod.beforeTool : undefined;
      const afterTool = typeof mod.afterTool === "function" ? mod.afterTool : undefined;
      if (!beforeTool && !afterTool) {
        throw new TypeError("hook must export beforeTool(ctx) and/or afterTool(ctx)");
      }
      seen.add(name);
      hooks.push({
        name,
        description: String(meta.description ?? ""),
        file: `hooks/${file}`,
        beforeTool,
        afterTool,
      });
    } catch (error) {
      const kind = error instanceof Error ? error.name : "Error";
      errors.push(`hooks/${file}: ${kind}: ${errorText(error).split("\n")[0]}`);
    }
  }
  return { hooks, errors };
}

/** Run all beforeTool hooks in order. Any hook returning { action: "block" } short-circuits the call. */
export async function runBeforeHooks(
  hooks: LoadedHook[],
  ctx: Omit<HookBeforeContext, "args">,
  initialArgs: ToolArgs,
): Promise<BeforeHooksOutcome> {
  let currentArgs: ToolArgs = { ...initialArgs };
  const notes: string[] = [];
  for (const hook of hooks) {
    if (!hook.beforeTool) continue;
    throwIfAborted(ctx.signal);
    try {
      const decision = await withTimeout(
        Promise.resolve().then(() => hook.beforeTool!({ ...ctx, args: { ...currentArgs } })),
        HOOK_TIMEOUT_MS,
        hook.name,
        ctx.signal,
      );
      if (!isRecord(decision)) continue;
      if (decision.action === "block") {
        const reason = String(decision.reason ?? "blocked by guard hook").trim();
        return { blocked: true, reason, hookName: hook.name, args: currentArgs, notes };
      }
      if (decision.action === "allow") {
        if (isRecord(decision.args)) currentArgs = { ...decision.args };
        if (typeof decision.note === "string" && decision.note.trim()) {
          notes.push(`[hook:${hook.name}] ${decision.note.trim()}`);
        }
      }
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      notes.push(`[hook:${hook.name} error] ${errorText(error).split("\n")[0]}`);
    }
  }
  return { blocked: false, args: currentArgs, notes };
}

/** Run all afterTool hooks in order to attach deterministic feedback or rewrite output. */
export async function runAfterHooks(
  hooks: LoadedHook[],
  ctx: Omit<HookAfterContext, "output">,
  initialOutput: string,
): Promise<AfterHooksOutcome> {
  let output = initialOutput;
  const triggered: string[] = [];
  for (const hook of hooks) {
    if (!hook.afterTool) continue;
    throwIfAborted(ctx.signal);
    try {
      const decision = await withTimeout(
        Promise.resolve().then(() => hook.afterTool!({ ...ctx, output })),
        HOOK_TIMEOUT_MS,
        hook.name,
        ctx.signal,
      );
      if (!isRecord(decision)) continue;
      if (typeof decision.replace === "string") {
        output = decision.replace;
        triggered.push(hook.name);
      }
      if (typeof decision.append === "string" && decision.append.trim()) {
        output = `${output}\n[hook:${hook.name}] ${decision.append.trim()}`;
        triggered.push(hook.name);
      }
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      output = `${output}\n[hook:${hook.name} error] ${errorText(error).split("\n")[0]}`;
      triggered.push(hook.name);
    }
  }
  return { output, triggered };
}

// ---- 4-Layer Typed Harness Genome Inspection ----------------------------------------------------

export type GeneLayer = "prompt" | "tool" | "hook" | "policy" | "other";

export interface GenomeComplexity {
  promptTokens: number;
  promptChars: number;
  toolCount: number;
  toolBytes: number;
  hookCount: number;
  hookBytes: number;
  policyBytes: number;
  totalBytes: number;
  /** Fraction of harness intelligence compiled into deterministic code (tools + hooks) vs prose prompt. */
  codeRatio: number;
}

export interface GenomeSnapshot {
  files: Record<string, string>;
  layers: Record<GeneLayer, string[]>;
  complexity: GenomeComplexity;
}

const SKIP_GENOME_DIRS = new Set(["node_modules", "__pycache__", ".snapshots", "ui"]);

export function classifyGeneFile(relPath: string): GeneLayer {
  const norm = relPath.replace(/\\/g, "/");
  if (norm === "PROMPT.md" || norm.startsWith("prompts/")) return "prompt";
  if (norm.startsWith("tools/")) return "tool";
  if (norm.startsWith("hooks/")) return "hook";
  if (norm === "config.json") return "policy";
  return "other";
}

/** Read the 4-layer typed genome of a profile directory and compute MDL/Prompt-to-Code complexity metrics. */
export function inspectGenome(profileDir: string): GenomeSnapshot {
  const files: Record<string, string> = {};
  const layers: Record<GeneLayer, string[]> = { prompt: [], tool: [], hook: [], policy: [], other: [] };

  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || SKIP_GENOME_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(profileDir, full).split(path.sep).join("/");
        try {
          const stat = fs.statSync(full);
          if (stat.size > 256 * 1024) continue;
          const text = fs.readFileSync(full, "utf8");
          files[rel] = text;
          layers[classifyGeneFile(rel)].push(rel);
        } catch {
          // ignore unreadable files
        }
      }
    }
  };
  walk(profileDir);

  for (const key of Object.keys(layers) as GeneLayer[]) layers[key].sort();

  let promptChars = 0;
  let promptTokens = 0;
  for (const file of layers.prompt) {
    const text = files[file] ?? "";
    promptChars += text.length;
    promptTokens += context.estimateTextTokens(text);
  }
  let toolBytes = 0;
  let toolCount = 0;
  for (const file of layers.tool) {
    const base = path.basename(file);
    toolBytes += Buffer.byteLength(files[file] ?? "", "utf8");
    if (TOOL_FILE.test(base)) toolCount++;
  }
  let hookBytes = 0;
  let hookCount = 0;
  for (const file of layers.hook) {
    const base = path.basename(file);
    hookBytes += Buffer.byteLength(files[file] ?? "", "utf8");
    if (TOOL_FILE.test(base)) hookCount++;
  }
  let policyBytes = 0;
  for (const file of layers.policy) policyBytes += Buffer.byteLength(files[file] ?? "", "utf8");

  const promptBytes = Buffer.byteLength(
    layers.prompt.map((f) => files[f] ?? "").join(""),
    "utf8",
  );
  const codeBytes = toolBytes + hookBytes;
  const totalBytes = promptBytes + codeBytes + policyBytes;
  const denom = promptBytes + codeBytes;
  const codeRatio = denom > 0 ? Math.round((codeBytes / denom) * 1000) / 1000 : 0;

  return {
    files,
    layers,
    complexity: {
      promptTokens,
      promptChars,
      toolCount,
      toolBytes,
      hookCount,
      hookBytes,
      policyBytes,
      totalBytes,
      codeRatio,
    },
  };
}
