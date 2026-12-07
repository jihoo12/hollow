/**
 * Profile checkpoints: the profile's files are saved before every turn, so the user can see what the agent
 * changed in its own harness (/diff) and put it back (/undo).
 *
 * Snapshots live next to the profiles, in <profiles>/.snapshots/<name>/: an index.json listing each
 * snapshot's files by content hash, and the contents under objects/. A snapshot is only added when the
 * profile differs from the newest one.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { readJson, writeJson } from "./storage.ts";
import { isRecord } from "./types.ts";

export const KEEP = 50; // snapshots kept per profile
export const MAX_FILE = 1 << 20; // larger files are not tracked
const SKIP = new Set(["node_modules", "__pycache__"]);

export type Files = Record<string, string>; // relative path -> sha1 of the content

export interface Snapshot {
  id: string;
  created: string;
  label: string;
  files: Files;
}

interface Index {
  snapshots: Snapshot[];
  undone: Snapshot[]; // states /undo replaced, kept in case they're wanted back
}

export interface Change {
  path: string;
  status: "added" | "modified" | "deleted";
}

export function snapshotsDir(profilesDir: string, name: string): string {
  return path.join(profilesDir, ".snapshots", name);
}

/** Every tracked file of a profile: relative path -> content. Hidden files, node_modules and big files are skipped. */
export function scan(dir: string): Map<string, Buffer> {
  const found = new Map<string, Buffer>();
  const walk = (current: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || SKIP.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        try {
          if (fs.statSync(full).size > MAX_FILE) continue;
          found.set(path.relative(dir, full).split(path.sep).join("/"), fs.readFileSync(full));
        } catch {
          // removed while walking
        }
      }
    }
  };
  walk(dir);
  return found;
}

const sha1 = (data: Buffer) => crypto.createHash("sha1").update(data).digest("hex");

function hashes(files: Map<string, Buffer>): Files {
  const result: Files = {};
  for (const key of [...files.keys()].sort()) result[key] = sha1(files.get(key)!);
  return result;
}

function same(a: Files, b: Files): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function readIndex(store: string): Index {
  try {
    const data = readJson(path.join(store, "index.json"));
    const list = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is Snapshot => isRecord(item) && isRecord(item.files)) : []);
    return { snapshots: list(data.snapshots), undone: list(data.undone) };
  } catch {
    return { snapshots: [], undone: [] };
  }
}

/** Store contents and drop objects no snapshot uses any more. */
function writeIndex(store: string, index: Index, contents: Map<string, Buffer> = new Map()): void {
  const objects = path.join(store, "objects");
  fs.mkdirSync(objects, { recursive: true });
  for (const data of contents.values()) {
    const file = path.join(objects, sha1(data));
    if (!fs.existsSync(file)) fs.writeFileSync(file, data);
  }
  writeJson(path.join(store, "index.json"), index);
  const used = new Set([...index.snapshots, ...index.undone].flatMap((snapshot) => Object.values(snapshot.files)));
  for (const name of fs.readdirSync(objects)) if (!used.has(name)) fs.rmSync(path.join(objects, name), { force: true });
}

function newSnapshot(files: Files, label: string): Snapshot {
  const created = new Date().toISOString();
  return { id: `${created.replace(/\D/g, "").slice(0, 14)}-${crypto.randomBytes(3).toString("hex")}`, created, label, files };
}

/** Save the profile's state if it differs from the newest snapshot. Returns the newest snapshot. */
export function checkpoint(profilesDir: string, name: string, dir: string, label: string): Snapshot {
  const store = snapshotsDir(profilesDir, name);
  const index = readIndex(store);
  const contents = scan(dir);
  const files = hashes(contents);
  const newest = index.snapshots.at(-1);
  if (newest && same(newest.files, files)) return newest;
  const snapshot = newSnapshot(files, label);
  index.snapshots = [...index.snapshots, snapshot].slice(-KEEP);
  writeIndex(store, index, contents);
  return snapshot;
}

export function compare(before: Files, after: Files): Change[] {
  const changes: Change[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!(key in before)) changes.push({ path: key, status: "added" });
    else if (!(key in after)) changes.push({ path: key, status: "deleted" });
    else if (before[key] !== after[key]) changes.push({ path: key, status: "modified" });
  }
  return changes.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** The snapshot /undo would restore: the newest one that differs from the profile now. */
export function undoTarget(profilesDir: string, name: string, dir: string): { snapshot: Snapshot; current: Map<string, Buffer> } | null {
  const current = scan(dir);
  const files = hashes(current);
  const snapshot = readIndex(snapshotsDir(profilesDir, name)).snapshots.findLast((item) => !same(item.files, files));
  return snapshot ? { snapshot, current } : null;
}

/** What changed since the newest snapshot (normally: during the last turn). */
export function changesSince(snapshot: Snapshot, dir: string): Change[] {
  return compare(snapshot.files, hashes(scan(dir)));
}

/** Put the profile back to the snapshot /undo targets. Returns what was reverted, or null if nothing to undo. */
export function undo(profilesDir: string, name: string, dir: string): { snapshot: Snapshot; changes: Change[] } | null {
  const target = undoTarget(profilesDir, name, dir);
  if (!target) return null;
  const store = snapshotsDir(profilesDir, name);
  const { snapshot, current } = target;
  const files = hashes(current);
  const changes = compare(snapshot.files, files);
  for (const change of changes) {
    const file = path.join(dir, ...change.path.split("/"));
    if (change.status === "added") {
      fs.rmSync(file, { force: true });
      for (let parent = path.dirname(file); parent !== dir && parent.startsWith(dir); parent = path.dirname(parent)) {
        try {
          fs.rmdirSync(parent); // only succeeds once empty
        } catch {
          break;
        }
      }
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.copyFileSync(path.join(store, "objects", snapshot.files[change.path]), file);
    }
  }
  const index = readIndex(store);
  index.undone = [...index.undone, newSnapshot(files, `undone (was newer than ${snapshot.id})`)].slice(-10);
  writeIndex(store, index, current);
  return { snapshot, changes };
}

// ---- diffs ----------------------------------------------------------------------------------------

const DIFF_CELLS = 4_000_000; // bigger files are shown as replaced whole

type Op = [" " | "-" | "+", string];

function lineOps(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const ops: Op[] = a.slice(0, start).map((line) => [" ", line]);
  if (midA.length * midB.length > DIFF_CELLS) {
    ops.push(...midA.map((line): Op => ["-", line]), ...midB.map((line): Op => ["+", line]));
  } else {
    // longest common subsequence, filled from the end
    const width = midB.length + 1;
    const table = new Uint32Array((midA.length + 1) * width);
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        table[i * width + j] = midA[i] === midB[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length || j < midB.length) {
      if (i < midA.length && j < midB.length && midA[i] === midB[j]) {
        ops.push([" ", midA[i++]]);
        j++;
      } else if (i < midA.length && (j === midB.length || table[(i + 1) * width + j] >= table[i * width + j + 1])) {
        ops.push(["-", midA[i++]]);
      } else {
        ops.push(["+", midB[j++]]);
      }
    }
  }
  ops.push(...a.slice(endA).map((line): Op => [" ", line]));
  return ops;
}

const textOf = (data: Buffer | null) => (data === null ? null : data.subarray(0, 8000).includes(0) ? undefined : data.toString("utf8"));

/** A unified diff of one file (null: the file doesn't exist on that side). */
export function unifiedDiff(name: string, before: Buffer | null, after: Buffer | null, context = 3): string {
  const a = textOf(before);
  const b = textOf(after);
  const header = `--- ${before === null ? "/dev/null" : "a/" + name}\n+++ ${after === null ? "/dev/null" : "b/" + name}\n`;
  if (a === undefined || b === undefined) return header + "Binary file changed\n";
  const split = (text: string | null) => (text ? text.replace(/\n$/, "").split("\n") : []);
  const ops = lineOps(split(a), split(b));
  const hunks: string[] = [];
  const changed = ops.flatMap(([kind], at) => (kind === " " ? [] : [at]));
  for (let group = 0; group < changed.length; ) {
    let last = group;
    while (last + 1 < changed.length && changed[last + 1] - changed[last] - 1 <= context * 2) last++;
    const from = Math.max(0, changed[group] - context);
    const to = Math.min(ops.length, changed[last] + 1 + context);
    let lineA = 1;
    let lineB = 1;
    for (const [kind] of ops.slice(0, from)) {
      if (kind !== "+") lineA++;
      if (kind !== "-") lineB++;
    }
    const body = ops.slice(from, to);
    const countA = body.filter(([kind]) => kind !== "+").length;
    const countB = body.filter(([kind]) => kind !== "-").length;
    hunks.push(
      `@@ -${countA ? lineA : lineA - 1},${countA} +${countB ? lineB : lineB - 1},${countB} @@\n` +
        body.map(([kind, line]) => kind + line + "\n").join(""),
    );
    group = last + 1;
  }
  return header + hunks.join("");
}

/** The diff between the snapshot /undo would restore and the profile now, file by file. */
export function profileDiff(profilesDir: string, name: string, dir: string): { snapshot: Snapshot | null; files: (Change & { diff: string })[] } {
  const target = undoTarget(profilesDir, name, dir);
  if (!target) return { snapshot: null, files: [] };
  const { snapshot, current } = target;
  const objects = path.join(snapshotsDir(profilesDir, name), "objects");
  const old = (key: string) => (key in snapshot.files ? fs.readFileSync(path.join(objects, snapshot.files[key])) : null);
  const files = compare(snapshot.files, hashes(current)).map((change) => ({
    ...change,
    diff: unifiedDiff(change.path, old(change.path), current.get(change.path) ?? null),
  }));
  return { snapshot, files };
}

export function describeChanges(changes: Change[]): string {
  const mark = { added: "A", modified: "M", deleted: "D" } as const;
  return changes.map((change) => `${mark[change.status]} ${change.path}`).join(", ");
}
