/** Local JSON storage for sessions and OAuth credentials. */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { sleep } from "./abort.ts";
import type { Message, Session } from "./types.ts";
import { isRecord } from "./types.ts";

const LOCK_STALE_MS = 60_000;

export function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** Current UTC time with microseconds, in the "+00:00" form saved sessions have always used. */
export function utcNow(): string {
  const now = performance.timeOrigin + performance.now();
  const seconds = Math.floor(now / 1000);
  const micros = String(Math.floor((now - seconds * 1000) * 1000)).padStart(6, "0");
  return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, `.${micros}+00:00`);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Remove a lock left by a process that died, or one held far longer than any save takes. */
function clearStaleLock(lock: string): void {
  try {
    const pid = Number.parseInt(fs.readFileSync(lock, "utf8"), 10);
    const age = Date.now() - fs.statSync(lock).mtimeMs;
    if ((pid > 0 && !processAlive(pid)) || age > LOCK_STALE_MS) fs.rmSync(lock, { force: true });
  } catch {
    // gone already, or unreadable: try again
  }
}

/** Run fn while holding <file>.lock, so two hollow processes never write the same JSON at once. */
export async function withFileLock<T>(file: string, fn: () => Promise<T> | T): Promise<T> {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = file + ".lock";
  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx", 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      clearStaleLock(lock);
      await sleep(25);
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

export function readJson(file: string): Record<string, unknown> {
  const text = fs.readFileSync(file, "utf8"); // ENOENT propagates: callers treat it as "missing"
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON in ${file}`);
  }
  if (!isRecord(data)) throw new Error(`Expected a JSON object in ${file}`);
  return data;
}

/** Write JSON atomically (temp file, fsync, rename) and readable only by the user. */
export function writeJson(file: string, data: unknown): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, `.${path.basename(file)}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    const fd = fs.openSync(temp, "w", 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(data, null, 2) + "\n");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function newSession(model: string, authMode: string, messages: Message[]): Session {
  const now = utcNow();
  const stamp = now.slice(0, 19).replace(/-/g, "").replace(/:/g, "").replace("T", "-");
  return {
    id: `${stamp}-${crypto.randomBytes(4).toString("hex")}`,
    model,
    auth_mode: authMode,
    created_at: now,
    updated_at: null,
    messages,
  };
}

/**
 * Save the session, refusing if the file changed since this copy was loaded (another process saved a
 * turn), so a stale copy never overwrites newer work. Updates session in place.
 */
export async function saveSession(
  directory: string,
  session: Session,
  model: string,
  authMode: string,
  messages: Message[],
  effort: string | null = null,
  profile: string | null = null,
  extra?: Partial<Pick<Session, "slots" | "cache_state" | "canvas" | "swarm" | "feedback" | "tree">>,
): Promise<void> {
  const file = path.join(directory, `${session.id}.json`);
  await withFileLock(file, () => {
    let current: unknown = null;
    try {
      current = readJson(file).updated_at;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    if (current !== session.updated_at) {
      throw new Error(`Session ${session.id} changed on disk. Resume it again before saving.`);
    }
    const updated: Session = { ...session, ...(extra ?? {}), model, auth_mode: authMode, updated_at: utcNow(), messages };
    if (effort === null) delete updated.effort;
    else updated.effort = effort;
    if (profile !== null) updated.profile = profile;
    writeJson(file, updated);
    for (const key of Object.keys(session)) delete session[key];
    Object.assign(session, updated);
  });
}

export function readSession(file: string): Session {
  const data = readJson(file);
  const fields = ["id", "model", "auth_mode", "created_at", "updated_at"];
  const messages = data.messages;
  if (
    fields.some((field) => typeof data[field] !== "string") ||
    data.id !== path.basename(file, ".json") ||
    !Array.isArray(messages) ||
    messages.some((message) => !isRecord(message) || !("role" in message))
  ) {
    throw new Error(`Invalid session in ${file}`);
  }
  return data as Session;
}

function sessionFiles(directory: string): string[] {
  try {
    return fs
      .readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .map((name) => path.join(directory, name));
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

export function listSessions(directory: string): Session[] {
  const sessions: Session[] = [];
  for (const file of sessionFiles(directory)) {
    try {
      sessions.push(readSession(file));
    } catch {
      continue; // unreadable or not a session
    }
  }
  const key = (session: Session) => `${session.updated_at}\u0000${session.id}`;
  return sessions.sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0));
}

/** Load a session by exact ID, unique ID prefix, or (empty ID) the latest one. */
export function loadSession(directory: string, sessionId = ""): Session {
  if (!sessionId) {
    const sessions = listSessions(directory);
    if (!sessions.length) throw new Error("No saved sessions.");
    return sessions[0];
  }
  const matches = sessionFiles(directory).filter((file) => path.basename(file, ".json").startsWith(sessionId));
  const exact = matches.find((file) => path.basename(file, ".json") === sessionId);
  if (exact) return readSession(exact);
  if (matches.length === 1) return readSession(matches[0]);
  if (matches.length) throw new Error(`Ambiguous session prefix '${sessionId}'.`);
  throw new Error(`Session '${sessionId}' not found.`);
}
