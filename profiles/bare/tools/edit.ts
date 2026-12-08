import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { resolvePath } from "./_paths.ts";

export const SPEC = {
  name: "edit",
  description:
    "Replace exact text in a file. For one change, pass old_text and new_text. For multiple non-overlapping " +
    "changes in the same file, pass edits: [{old_text, new_text, replace_all?}] to apply them atomically in " +
    "one call. Each old_text must match the file exactly (whitespace included) and occur once unless replace_all is true.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File, absolute or relative to the working folder." },
      old_text: { type: "string", description: "Single edit: the exact text to replace." },
      new_text: { type: "string", description: "Single edit: the replacement text (empty deletes it)." },
      replace_all: { type: "boolean", description: "Single edit: replace every occurrence (default false)." },
      edits: {
        type: "array",
        description: "Multi-edit: non-overlapping replacements located against the file before the call and applied atomically.",
        items: {
          type: "object",
          properties: {
            old_text: { type: "string" },
            new_text: { type: "string" },
            replace_all: { type: "boolean" },
          },
          required: ["old_text", "new_text"],
        },
      },
    },
    required: ["path"],
  },
};

interface SingleEdit {
  old_text: string;
  new_text: string;
  replace_all?: boolean;
}

interface MatchSpan {
  start: number;
  end: number;
  replacement: string;
}

function occurrences(text: string, part: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + part.length)) found.push(at);
  return found;
}

/** The changed region with two lines around it, numbered, so the model can check the result. */
function snippet(text: string, at: number, length: number): string {
  const lines = text.split("\n");
  const first = text.slice(0, at).split("\n").length;
  const last = first + text.slice(at, at + length).split("\n").length - 1;
  const from = Math.max(1, first - 2);
  const to = Math.min(lines.length, last + 2);
  return lines.slice(from - 1, to).map((line, index) => `${String(from + index).padStart(6)}\t${line}`).join("\n");
}

/** Find the closest matching line in the file so a failed edit can self-correct without re-reading everything. */
function closestHint(text: string, oldText: string): string {
  const needle = oldText.split("\n").map((line) => line.trim()).find((line) => line.length >= 4);
  if (!needle) return "";
  const tokens = needle.toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length >= 2);
  const lines = text.split("\n");
  let bestLine = -1;
  let bestScore = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let score = 0;
    if (trimmed === needle) score = 100;
    else if (trimmed.includes(needle) || needle.includes(trimmed)) score = 50;
    else if (tokens.length) {
      const lower = trimmed.toLowerCase();
      let hits = 0;
      for (const token of tokens) if (lower.includes(token)) hits++;
      score = (hits / tokens.length) * 40;
    }
    if (score > bestScore) {
      bestScore = score;
      bestLine = i;
    }
  }
  if (bestLine < 0 || bestScore < 20) return "";
  const from = Math.max(0, bestLine - 2);
  const to = Math.min(lines.length, bestLine + 3);
  const preview = lines.slice(from, to).map((line, idx) => `${String(from + idx + 1).padStart(6)}\t${line}`).join("\n");
  return `\nClosest match near line ${bestLine + 1}:\n${preview}`;
}

export function run(
  args: { path: string; old_text?: string; new_text?: string; replace_all?: boolean; edits?: SingleEdit[] },
  ctx: { cwd: string },
): string {
  const file = resolvePath(args.path, ctx.cwd);
  const list: SingleEdit[] = Array.isArray(args.edits)
    ? args.edits
    : [{ old_text: args.old_text as string, new_text: args.new_text as string, replace_all: args.replace_all }];
  if (!list.length) throw new Error("'edits' must be a non-empty array");

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== "object") throw new Error(`edit #${i + 1} must be an object`);
    if (typeof item.old_text !== "string" || !item.old_text) {
      throw new Error("'old_text' must be a non-empty string (use write for new files)");
    }
    if (typeof item.new_text !== "string") throw new Error("'new_text' must be a string");
    if (item.old_text === item.new_text) throw new Error("old_text and new_text are the same");
  }

  const text = fs.readFileSync(file, "utf8");
  const spans: MatchSpan[] = [];
  const errors: string[] = [];

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const tag = list.length > 1 ? `edit #${i + 1}: ` : "";
    const hits = occurrences(text, item.old_text);
    if (!hits.length) {
      const trimmed = item.old_text.trim();
      const wsHint =
        trimmed && trimmed !== item.old_text && text.includes(trimmed)
          ? " (it matches without the leading/trailing whitespace)"
          : "";
      const near = wsHint ? "" : closestHint(text, item.old_text);
      errors.push(`[error] ${tag}old_text not found in ${file}${wsHint}. Read the file again and copy the text exactly.${near}`);
      continue;
    }
    if (hits.length > 1 && !item.replace_all) {
      errors.push(`[error] ${tag}old_text occurs ${hits.length} times in ${file}. Add surrounding lines to make it unique, or set replace_all.`);
      continue;
    }
    for (const at of item.replace_all ? hits : [hits[0]]) {
      spans.push({ start: at, end: at + item.old_text.length, replacement: item.new_text });
    }
  }
  if (errors.length) return errors.join("\n");

  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i].start < spans[i - 1].end) {
      return `[error] edits overlap in ${file}; combine neighboring changes into a single edit.`;
    }
  }

  // Assemble output in a single O(n) forward pass, then commit via same-directory atomic rename preserving mode.
  const parts: string[] = [];
  const applied: { at: number; length: number }[] = [];
  let cursor = 0;
  let outOffset = 0;
  for (const span of spans) {
    const unchanged = text.slice(cursor, span.start);
    parts.push(unchanged, span.replacement);
    outOffset += unchanged.length;
    applied.push({ at: outOffset, length: span.replacement.length });
    outOffset += span.replacement.length;
    cursor = span.end;
  }
  parts.push(text.slice(cursor));
  const updated = parts.join("");

  const mode = fs.statSync(file).mode & 0o777;
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.hollow-edit-${crypto.randomBytes(6).toString("hex")}`);
  try {
    fs.writeFileSync(tmp, updated, { mode });
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw error;
  }

  const count = spans.length;
  const done = `edited ${file}: replaced ${count} occurrence${count > 1 ? "s" : ""}`;
  const previews = applied.slice(0, 5).map(({ at, length }) => snippet(updated, at, length));
  const extra = applied.length > 5 ? `\n[...${applied.length - 5} more edited regions]` : "";
  return `${done}\n${previews.join("\n---\n")}${extra}`;
}
