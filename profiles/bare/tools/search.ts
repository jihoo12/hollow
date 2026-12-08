import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { resolvePath } from "./_paths.ts";

export const SPEC = {
  name: "search",
  description:
    "Fast, token-budgeted codebase search without dumping noisy shell output. " +
    "mode='grep' (default): regex/text search with per-file and total match caps. " +
    "mode='files': list files matching optional glob/pattern. " +
    "mode='outline': extract function/class/interface/type/heading signatures with line numbers so you can " +
    "map large files before reading targeted line ranges.",
  parameters: {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["grep", "files", "outline"], description: "Search mode (default: 'grep')." },
      pattern: { type: "string", description: "Regex (or substring) to search for. Required for mode='grep'; optional filter for 'files'." },
      path: { type: "string", description: "File or directory to search, relative to cwd (default: '.')." },
      glob: { type: "string", description: "Optional filename glob filter, e.g. '*.ts' or 'src/**/*.ts'." },
      ignore_case: { type: "boolean", description: "Case-insensitive matching (default false)." },
      files_only: { type: "boolean", description: "For mode='grep', return matching file paths with hit counts only." },
      max_results: { type: "integer", description: "Maximum results to return (default 50 for grep, 100 for files/outline)." },
      max_per_file: { type: "integer", description: "For mode='grep', max matching lines shown per file (default 5)." },
    },
  },
};

const SKIP_DIRS = new Set([".git", "node_modules", ".hollow", "dist", "build", "__pycache__", ".next", ".venv", "venv"]);
const MAX_LINE_LEN = 240;
const MAX_RG_BYTES = 4 * 1024 * 1024;
const OUTLINE_PATTERNS = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+[A-Za-z_$][\w$]*/,
  /^\s*(?:export\s+)?(?:abstract\s+)?(?:class|interface|type|enum)\s+[A-Za-z_$][\w$]*/,
  /^\s*(?:export\s+)(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)\s*=>|function\b)/,
  /^\s*(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod)\s+[A-Za-z_]\w*/,
  /^\s*func\s+(?:\([^)]*\)\s*)?[A-Za-z_]\w*\s*\(/,
  /^#{1,3}\s+\S/,
];

/** Single-pass glob-to-RegExp translator supporting **, *, and ? without double-rewriting. */
function globToRegex(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, "/");
  const body = normalized.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (token) => {
    if (token === "**/") return "(?:.*/)?";
    if (token === "**") return ".*";
    if (token === "*") return "[^/]*";
    if (token === "?") return "[^/]";
    return "\\" + token;
  });
  return new RegExp(`(^|/)${body}$`);
}

function walkFiles(target: string, out: string[], signal?: AbortSignal, limit = 10_000): void {
  if (out.length >= limit || signal?.aborted) return;
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isFile()) {
    out.push(target);
    return;
  }
  if (!stat.isDirectory()) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= limit || signal?.aborted) break;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(path.join(target, entry.name), out, signal, limit);
    } else if (entry.isFile()) {
      out.push(path.join(target, entry.name));
    }
  }
}

function rel(file: string, cwd: string): string {
  const r = path.relative(cwd, file);
  return r && !r.startsWith("..") ? r : file;
}

function clipLine(line: string): string {
  const clean = line.replace(/\r$/, "");
  return clean.length > MAX_LINE_LEN ? clean.slice(0, MAX_LINE_LEN) + "…" : clean;
}

function compileMatcher(pattern: string, ignoreCase: boolean): (line: string) => boolean {
  // Guard fallback against overly long or nested-quantifier regexes that could backtrack.
  const risky = pattern.length > 200 || /(\([^)]*[+*][^)]*\))[+*?]/.test(pattern);
  if (!risky) {
    try {
      const re = new RegExp(pattern, ignoreCase ? "i" : "");
      return (line) => re.test(line);
    } catch {
      // fall through to literal match
    }
  }
  const needle = ignoreCase ? pattern.toLowerCase() : pattern;
  return (line) => (ignoreCase ? line.toLowerCase() : line).includes(needle);
}

/** Run rg asynchronously with --with-filename --null so filenames with ':' and single-file counts parse unambiguously. */
function tryRipgrep(
  pattern: string,
  target: string,
  cwd: string,
  glob: string | undefined,
  ignoreCase: boolean,
  filesOnly: boolean,
  timeoutSec: number,
  signal?: AbortSignal,
): Promise<string[] | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(null);
    const args = ["--with-filename", "--null", "--no-heading", "--color=never", "--line-number", "--max-filesize=2M"];
    if (ignoreCase) args.push("-i");
    if (glob) args.push("-g", glob);
    if (filesOnly) args.push("-c");
    for (const dir of SKIP_DIRS) args.push("-g", `!${dir}/**`);
    args.push("-e", pattern, "--", target);

    let settled = false;
    const done = (value: string[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };

    const child = spawn("rg", args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    const stop = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    };
    const onAbort = () => {
      stop();
      done(null);
    };
    const timer = setTimeout(() => {
      stop();
      done(null);
    }, Math.max(1, timeoutSec) * 1000);

    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      if (bytes >= MAX_RG_BYTES) return;
      bytes += chunk.length;
      chunks.push(chunk);
    });
    child.once("error", () => done(null));
    child.once("close", (code) => {
      if (code !== 0 && code !== 1) return done(null);
      const out = Buffer.concat(chunks).toString("utf8");
      done(out ? out.replace(/\n$/, "").split("\n").filter(Boolean) : []);
    });
  });
}

async function runGrep(
  args: { pattern?: string; glob?: string; ignore_case?: boolean; files_only?: boolean; max_results?: number; max_per_file?: number },
  target: string,
  ctx: { cwd: string; timeout?: number; signal?: AbortSignal },
): Promise<string> {
  const pattern = typeof args.pattern === "string" ? args.pattern : "";
  if (!pattern) return "[error] 'pattern' is required for mode='grep'";
  const ignoreCase = Boolean(args.ignore_case);
  const filesOnly = Boolean(args.files_only);
  const maxResults = Math.max(1, Math.floor(args.max_results ?? 50));
  const maxPerFile = Math.max(1, Math.floor(args.max_per_file ?? 5));

  const rgLines = await tryRipgrep(pattern, target, ctx.cwd, args.glob, ignoreCase, filesOnly, ctx.timeout ?? 15, ctx.signal);
  if (rgLines !== null) {
    if (!rgLines.length) return "(no matches)";
    if (filesOnly) {
      const shown = rgLines.slice(0, maxResults).map((line) => {
        const nul = line.indexOf("\0");
        if (nul < 0) return rel(line, ctx.cwd);
        const filePath = line.slice(0, nul);
        const count = line.slice(nul + 1).replace(/^:/, "");
        return `${rel(filePath, ctx.cwd)} (${count} matches)`;
      });
      const more = rgLines.length > maxResults ? `\n[showing ${maxResults} of ${rgLines.length} matching files]` : "";
      return shown.join("\n") + more;
    }
    const shown: string[] = [];
    const perFile = new Map<string, number>();
    let hiddenInFiles = 0;
    let totalMatches = 0;
    for (const raw of rgLines) {
      totalMatches++;
      const nul = raw.indexOf("\0");
      const filePath = nul >= 0 ? raw.slice(0, nul) : target;
      const rest = nul >= 0 ? raw.slice(nul + 1) : raw;
      const key = rel(filePath, ctx.cwd);
      const count = perFile.get(key) ?? 0;
      if (count >= maxPerFile) {
        hiddenInFiles++;
        continue;
      }
      perFile.set(key, count + 1);
      if (shown.length < maxResults) shown.push(`${key}:${clipLine(rest)}`);
    }
    const notes: string[] = [];
    if (totalMatches > shown.length) notes.push(`showing ${shown.length} of ${totalMatches} matches`);
    if (hiddenInFiles) notes.push(`capped at ${maxPerFile}/file`);
    const suffix = notes.length ? `\n[${notes.join("; ")} — narrow path/glob or raise max_results]` : "";
    return shown.join("\n") + suffix;
  }

  if (ctx.signal?.aborted) return "[aborted]";

  // Pure Node.js fallback when rg is unavailable
  const matches = compileMatcher(pattern, ignoreCase);
  const globRe = args.glob ? globToRegex(args.glob) : null;
  const files: string[] = [];
  walkFiles(target, files, ctx.signal);
  const shown: string[] = [];
  let totalMatches = 0;
  let matchedFiles = 0;
  const deadline = Date.now() + Math.max(1, ctx.timeout ?? 15) * 1000;
  for (const file of files) {
    if (ctx.signal?.aborted || Date.now() > deadline) break;
    const r = rel(file, ctx.cwd);
    if (globRe && !globRe.test(r)) continue;
    let buf: Buffer;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
      buf = fs.readFileSync(file);
    } catch {
      continue;
    }
    if (buf.subarray(0, 4000).includes(0)) continue;
    const lines = buf.toString("utf8").split("\n");
    let fileHits = 0;
    for (let i = 0; i < lines.length; i++) {
      if (!matches(lines[i])) continue;
      fileHits++;
      totalMatches++;
      if (!filesOnly && fileHits <= maxPerFile && shown.length < maxResults) {
        shown.push(`${r}:${i + 1}:${clipLine(lines[i])}`);
      }
    }
    if (fileHits) {
      matchedFiles++;
      if (filesOnly && shown.length < maxResults) shown.push(`${r} (${fileHits} matches)`);
    }
  }
  if (!shown.length) return "(no matches)";
  const more =
    (filesOnly ? matchedFiles : totalMatches) > shown.length
      ? `\n[showing ${shown.length} of ${filesOnly ? `${matchedFiles} files` : `${totalMatches} matches`}]`
      : "";
  return shown.join("\n") + more;
}

function runFiles(
  args: { pattern?: string; glob?: string; ignore_case?: boolean; max_results?: number },
  target: string,
  ctx: { cwd: string; signal?: AbortSignal },
): string {
  const maxResults = Math.max(1, Math.floor(args.max_results ?? 100));
  const globRe = args.glob ? globToRegex(args.glob) : null;
  const patMatch = args.pattern ? compileMatcher(args.pattern, Boolean(args.ignore_case)) : null;
  const files: string[] = [];
  walkFiles(target, files, ctx.signal);
  const matched = files
    .map((file) => rel(file, ctx.cwd))
    .filter((r) => (!globRe || globRe.test(r)) && (!patMatch || patMatch(r)));
  if (!matched.length) return "(no matching files)";
  const shown = matched.slice(0, maxResults);
  const more = matched.length > maxResults ? `\n[showing ${maxResults} of ${matched.length} files]` : "";
  return shown.join("\n") + more;
}

function runOutline(
  args: { glob?: string; max_results?: number },
  target: string,
  ctx: { cwd: string; signal?: AbortSignal },
): string {
  const maxResults = Math.max(1, Math.floor(args.max_results ?? 100));
  const globRe = args.glob ? globToRegex(args.glob) : null;
  const files: string[] = [];
  walkFiles(target, files, ctx.signal);
  const entries: string[] = [];
  let total = 0;
  for (const file of files) {
    if (ctx.signal?.aborted) break;
    const r = rel(file, ctx.cwd);
    if (globRe && !globRe.test(r)) continue;
    let buf: Buffer;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
      buf = fs.readFileSync(file);
    } catch {
      continue;
    }
    if (buf.subarray(0, 4000).includes(0)) continue;
    const lines = buf.toString("utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!OUTLINE_PATTERNS.some((re) => re.test(line))) continue;
      total++;
      if (entries.length < maxResults) {
        const label = files.length === 1 ? `${String(i + 1).padStart(5)}\t${clipLine(line)}` : `${r}:${i + 1}: ${clipLine(line.trim())}`;
        entries.push(label);
      }
    }
  }
  if (!entries.length) return "(no symbols found)";
  const more = total > entries.length ? `\n[showing ${entries.length} of ${total} symbols]` : "";
  return entries.join("\n") + more;
}

export async function run(
  args: {
    mode?: string;
    pattern?: string;
    path?: string;
    glob?: string;
    ignore_case?: boolean;
    files_only?: boolean;
    max_results?: number;
    max_per_file?: number;
  },
  ctx: { cwd: string; timeout?: number; signal?: AbortSignal },
): Promise<string> {
  const mode = args.mode ?? "grep";
  const target = resolvePath(args.path ?? ".", ctx.cwd);
  if (!fs.existsSync(target)) return `[error] path not found: ${target}`;
  if (mode === "grep") return runGrep(args, target, ctx);
  if (mode === "files") return runFiles(args, target, ctx);
  if (mode === "outline") return runOutline(args, target, ctx);
  return `[error] unknown mode '${mode}' (choose 'grep', 'files', or 'outline')`;
}
