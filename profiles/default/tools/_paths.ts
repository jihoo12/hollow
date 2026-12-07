/** Shared by the file tools (files starting with _ are not loaded as tools). */

import os from "node:os";
import path from "node:path";

/** A path from the model, relative to the turn's folder, with ~ expanded. */
export function resolvePath(value: unknown, cwd: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("'path' must be a non-empty string");
  const file = value === "~" || value.startsWith("~/") ? path.join(os.homedir(), value.slice(1)) : value;
  return path.resolve(cwd, file);
}
