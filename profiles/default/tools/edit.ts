import fs from "node:fs";

import { resolvePath } from "./_paths.ts";

export const SPEC = {
  name: "edit",
  description:
    "Replace exact text in a file. old_text must match the file exactly (whitespace included) and occur once, " +
    "unless replace_all is true; include surrounding lines to make it unique. Read the file first.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File, absolute or relative to the working folder." },
      old_text: { type: "string", description: "The exact text to replace." },
      new_text: { type: "string", description: "The text to put in its place (empty deletes it)." },
      replace_all: { type: "boolean", description: "Replace every occurrence (default false)." },
    },
    required: ["path", "old_text", "new_text"],
  },
};

function count(text: string, part: string): number {
  let found = 0;
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + part.length)) found++;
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

export function run(
  args: { path: string; old_text: string; new_text: string; replace_all?: boolean },
  ctx: { cwd: string },
): string {
  const file = resolvePath(args.path, ctx.cwd);
  if (typeof args.old_text !== "string" || !args.old_text) throw new Error("'old_text' must be a non-empty string (use write for new files)");
  if (typeof args.new_text !== "string") throw new Error("'new_text' must be a string");
  if (args.old_text === args.new_text) throw new Error("old_text and new_text are the same");
  const text = fs.readFileSync(file, "utf8");
  const found = count(text, args.old_text);
  if (!found) {
    const trimmed = args.old_text.trim();
    const hint = trimmed && trimmed !== args.old_text && text.includes(trimmed) ? " (it matches without the leading/trailing whitespace)" : "";
    return `[error] old_text not found in ${file}${hint}. Read the file again and copy the text exactly.`;
  }
  if (found > 1 && !args.replace_all) {
    return `[error] old_text occurs ${found} times in ${file}. Add surrounding lines to make it unique, or set replace_all.`;
  }
  const at = text.indexOf(args.old_text);
  const updated = args.replace_all ? text.split(args.old_text).join(args.new_text) : text.slice(0, at) + args.new_text + text.slice(at + args.old_text.length);
  fs.writeFileSync(file, updated);
  const done = `edited ${file}: replaced ${args.replace_all ? found : 1} occurrence${found > 1 && args.replace_all ? "s" : ""}`;
  return `${done}\n${snippet(updated, at, args.new_text.length)}`;
}
