import fs from "node:fs";
import path from "node:path";

import { resolvePath } from "./_paths.ts";

export const SPEC = {
  name: "write",
  description: "Create a file, or replace a file's whole content. Missing folders are created. To change part of a file, use edit.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File, absolute or relative to the working folder." },
      content: { type: "string", description: "The complete new content." },
    },
    required: ["path", "content"],
  },
};

export function run(args: { path: string; content: string }, ctx: { cwd: string }): string {
  const file = resolvePath(args.path, ctx.cwd);
  if (typeof args.content !== "string") throw new Error("'content' must be a string");
  const existed = fs.existsSync(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, args.content);
  const lines = args.content ? args.content.replace(/\n$/, "").split("\n").length : 0;
  return `${existed ? "overwrote" : "created"} ${file} (${lines} lines, ${Buffer.byteLength(args.content)} bytes)`;
}
