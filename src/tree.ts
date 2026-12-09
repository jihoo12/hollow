/**
 * Conversation tree: every turn is a node, so the user can branch from any earlier turn and come back.
 *
 * `session.messages` stays the active path (root → head) so the agent, Working Memory and feedback keep
 * working on a plain list, and the model sees exactly what a linear chat would send: other branches cost
 * no tokens. A turn begins at the user message tagged with `turn: "<id>"`; its messages run until the next
 * tagged message. Turns off the active path are kept in `tree.stash`. Card positions are UI-only.
 */

import type { Message, Session } from "./types.ts";
import { isRecord } from "./types.ts";

export interface TurnNode {
  id: string; // T1, T2, … never reused
  parent: string | null;
  created_at: string;
}

export interface ConvTree {
  nodes: Record<string, TurnNode>;
  stash: Record<string, Message[]>;
  pos?: Record<string, { x: number; y: number }>;
  next: number;
}

export interface Segment {
  id: string;
  start: number; // index in messages of the turn's user message
  end: number; // exclusive
}

export function emptyTree(): ConvTree {
  return { nodes: {}, stash: {}, next: 1 };
}

function isTree(value: unknown): value is ConvTree {
  return isRecord(value) && isRecord(value.nodes) && isRecord(value.stash) && typeof value.next === "number";
}

/** The turn segments of the active path, in order. Messages before the first turn are the prefix. */
export function segments(messages: Message[]): Segment[] {
  const out: Segment[] = [];
  messages.forEach((message, index) => {
    if (typeof message.turn !== "string") return;
    if (out.length) out[out.length - 1].end = index;
    out.push({ id: message.turn, start: index, end: messages.length });
  });
  return out;
}

function addNode(tree: ConvTree, parent: string | null, now: string): string {
  let id = `T${tree.next++}`;
  while (tree.nodes[id]) id = `T${tree.next++}`;
  tree.nodes[id] = { id, parent, created_at: now };
  return id;
}

/**
 * The session's tree, created on first use. A session saved before trees existed gets one node per
 * message the user wrote (`isTurnStart`), chained in order.
 */
export function ensureTree(session: Session, isTurnStart: (m: Message) => boolean, now = new Date().toISOString()): ConvTree {
  if (!isTree(session.tree)) session.tree = emptyTree();
  const tree = session.tree as ConvTree;
  let parent: string | null = null;
  for (const message of session.messages) {
    if (typeof message.turn === "string" && tree.nodes[message.turn]) {
      parent = message.turn;
      continue;
    }
    if (typeof message.turn === "string") {
      tree.nodes[message.turn] = { id: message.turn, parent, created_at: now }; // tag without a node
      parent = message.turn;
      continue;
    }
    if (!isTurnStart(message)) continue;
    message.turn = addNode(tree, parent, now);
    parent = message.turn;
  }
  return tree;
}

/** The newest turn on the active path, the parent of the next one. */
export function head(messages: Message[]): string | null {
  const segs = segments(messages);
  return segs.length ? segs[segs.length - 1].id : null;
}

/** Tag the user message at index as a new turn under the current head (before that message). */
export function startTurn(tree: ConvTree, messages: Message[], index: number, now = new Date().toISOString()): string {
  const message = messages[index];
  if (!message || message.role !== "user") throw new Error(`No user message at ${index}.`);
  const parent = head(messages.slice(0, index));
  const id = addNode(tree, parent, now);
  message.turn = id;
  return id;
}

/** Move the turns that begin at or after index into the stash (an edit branches off instead of deleting). */
export function stashFrom(tree: ConvTree, messages: Message[], index: number): void {
  for (const seg of segments(messages)) {
    if (seg.start >= index) tree.stash[seg.id] = messages.slice(seg.start, seg.end);
  }
}

/** Root → id. */
export function pathTo(tree: ConvTree, id: string): string[] {
  const path: string[] = [];
  const seen = new Set<string>();
  let current: string | null = id;
  while (current) {
    if (seen.has(current)) throw new Error(`Cycle in conversation tree at ${current}.`);
    seen.add(current);
    const node: TurnNode | undefined = tree.nodes[current];
    if (!node) throw new Error(`Turn '${current}' not found.`);
    path.push(current);
    current = node.parent;
  }
  return path.reverse();
}

/**
 * Make id the head (null: none, so the next message starts a new root): the active path becomes root → id, turns that leave it go to the stash, and the
 * turns it needs come out of it. Returns the new messages; the tree is changed in place.
 */
export function checkout(tree: ConvTree, messages: Message[], id: string | null): Message[] {
  const target = id === null ? [] : pathTo(tree, id);
  const segs = segments(messages);
  const prefix = messages.slice(0, segs.length ? segs[0].start : messages.length);
  const active = new Map(segs.map((seg) => [seg.id, messages.slice(seg.start, seg.end)]));
  for (const turn of target) {
    if (!active.has(turn) && !tree.stash[turn]) throw new Error(`Turn '${turn}' has no saved messages.`);
  }
  const keep = new Set(target);
  for (const [turn, list] of active) if (!keep.has(turn)) tree.stash[turn] = list;
  const out = [...prefix];
  for (const turn of target) {
    out.push(...(active.get(turn) ?? tree.stash[turn]));
    delete tree.stash[turn];
  }
  return out;
}

function clip(text: unknown, max: number): string {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return Array.from(flat).length > max ? Array.from(flat).slice(0, max - 1).join("") + "…" : flat;
}

export interface TreeView {
  head: string | null;
  nodes: Array<{
    id: string;
    parent: string | null;
    active: boolean;
    prompt: string;
    reply: string;
    tools: number;
    messages: number;
    index: number | null; // the user message's index in session.messages, when on the active path
    created_at: string;
    pos?: { x: number; y: number };
    body?: Message[]; // the turn's messages, with withMessages
    tokens?: number; // estimated tokens of the turn's own messages (the UI sums them along a path)
    label?: string; // the implicit-feedback label of the turn, when it has one
  }>;
}

/** What the UI draws: one card per turn with short previews. Never sent to the model. */
export function view(tree: ConvTree, messages: Message[], withMessages = false): TreeView {
  const segs = segments(messages);
  const active = new Map(segs.map((seg) => [seg.id, seg]));
  const nodes: TreeView["nodes"] = [];
  for (const node of Object.values(tree.nodes)) {
    const seg = active.get(node.id);
    const list = seg ? messages.slice(seg.start, seg.end) : tree.stash[node.id];
    if (!list?.length) continue; // dropped (e.g. its message was deleted in Working Memory)
    const reply = [...list].reverse().find((m) => m.role === "assistant" && typeof m.content === "string" && m.content.trim());
    nodes.push({
      id: node.id,
      parent: node.parent,
      active: Boolean(seg),
      prompt: clip(list[0].content, 160),
      reply: clip(reply?.content, 220),
      tools: list.reduce((n, m) => n + (m.tool_calls?.length ?? 0), 0),
      messages: list.length,
      index: seg ? seg.start : null,
      created_at: node.created_at,
      ...(tree.pos?.[node.id] ? { pos: tree.pos[node.id] } : {}),
      ...(withMessages ? { body: list } : {}),
    });
  }
  return { head: head(messages), nodes };
}

/** Save UI card positions (null clears one). */
export function setPositions(tree: ConvTree, positions: Record<string, unknown>): void {
  tree.pos ??= {};
  for (const [id, value] of Object.entries(positions)) {
    if (!tree.nodes[id]) continue;
    if (value === null) delete tree.pos[id];
    else if (isRecord(value) && Number.isFinite(value.x) && Number.isFinite(value.y)) {
      tree.pos[id] = { x: Math.round(Number(value.x)), y: Math.round(Number(value.y)) };
    }
  }
}
