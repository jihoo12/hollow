import fs from "node:fs";

import { resolvePath } from "./_paths.ts";

export const SPEC = {
  name: "read",
  description:
    "Read a text file with line numbers (or list a directory). Defaults to 400 lines so large files don't " +
    "bloat context; use offset/limit or search(mode='outline') first on long files. Read a file before you edit it.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File or directory, absolute or relative to the working folder." },
      offset: { type: "integer", description: "First line to show, counted from 1 (default 1)." },
      limit: { type: "integer", description: "Most lines to show (default 400)." },
    },
    required: ["path"],
  },
};

const MAX_LINE = 2000;
const DEFAULT_LIMIT = 400;

export function run(args: { path: string; offset?: number; limit?: number }, ctx: { cwd: string }): string {
  const file = resolvePath(args.path, ctx.cwd);
  const stat = fs.statSync(file);
  if (stat.isDirectory()) {
    const entries = fs.readdirSync(file, { withFileTypes: true }).map((entry) => entry.name + (entry.isDirectory() ? "/" : ""));
    return entries.sort().join("\n") || "(empty directory)";
  }
  const data = fs.readFileSync(file);
  if (data.subarray(0, 8000).includes(0)) return `[binary file, ${data.length} bytes]`;
  const text = data.toString("utf8");
  if (!text) return "(empty file)";
  const lines = text.replace(/\n$/, "").split("\n");
  const start = Math.max(1, Math.floor(args.offset ?? 1));
  const limit = Math.max(1, Math.floor(args.limit ?? DEFAULT_LIMIT));
  if (start > lines.length) return `[the file has ${lines.length} lines; offset ${start} is past the end]`;
  const shown = lines.slice(start - 1, start - 1 + limit).map((line, index) => {
    const body = line.length > MAX_LINE ? line.slice(0, MAX_LINE) + "…[line cut]" : line;
    return `${String(start + index).padStart(6)}\t${body}`;
  });
  const end = start - 1 + shown.length;
  const more = end < lines.length ? `\n[lines ${start}-${end} of ${lines.length}; read on with offset=${end + 1}]` : "";
  return shown.join("\n") + more;
}
