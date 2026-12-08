/**
 * Shared Research Canvas: structured claim–evidence graph, living report sections,
 * evidence-gated status derivation, crash-safe JSONL journal, and RAM/Swarm integration.
 *
 * Designed collaboratively to stay lean, token-efficient, and Node 24 strip-types safe:
 * - Short typed IDs (Q1, C1, S1, N1, E1, R1, X1) — never reused, tombstoned on merge.
 * - Model never manages coordinates; layout is computed client-side with optional human drag overrides.
 * - Claim status is always derived from evidence-backed verdicts + optional lead/human resolution.
 * - One flat op format covers tool calls, delegate fences, HTTP API, and UI mutations.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { resolveWorkspaceFile } from "./ram.ts";
import { isNotFound } from "./storage.ts";
import type { Session, ToolArgs, ToolSpec } from "./types.ts";
import { errorText, isRecord } from "./types.ts";

// ---- types --------------------------------------------------------------------------------------

export type NodeKind = "question" | "claim" | "source" | "note";
export type NodeId = string; // Q1 | C1 | S1 | N1
export type EvidenceId = string; // E1
export type SectionId = string; // R1
export type ClaimStatus = "open" | "supported" | "refuted" | "contested";
export type Verdict = "supported" | "refuted";
export type Stance = "supports" | "refutes" | "context";
export type EdgeRel = "answers" | "supports" | "refutes" | "cites" | "depends_on" | "relates";
export type AuthorKind = "lead" | "human" | "delegate" | "worker";
export type ApplyChannel = "tool" | "fence" | "http" | "ui";

export interface Author {
  id: string; // server-assigned from channel: "lead", "human", "worker:scout-1", "delegate:claude#1"
  kind: AuthorKind;
}

export interface Widget {
  lang: "d3" | "html" | "svg";
  title?: string;
  code: string;
}

export interface Evidence {
  id: EvidenceId;
  stance: Stance;
  text: string;
  source?: NodeId;
  locator?: string;
  author: string;
  rev: number;
}

export interface VerdictEntry {
  author: string;
  verdict: Verdict;
  rationale: string;
  evidence: EvidenceId[];
  rev: number;
}

export interface Resolution {
  status: Verdict;
  rationale: string;
  author: string;
  rev: number;
}

export interface CanvasComment {
  id: string;
  text: string;
  author: string;
  resolved?: boolean;
  rev: number;
}

interface NodeBase {
  id: NodeId;
  kind: NodeKind;
  title: string;
  body?: string;
  tags?: string[];
  author: string;
  createdRev: number;
  updatedRev: number;
  widget?: Widget;
  pos?: { x: number; y: number }; // UI-only; never sent to model
  comments?: CanvasComment[];
  mergedInto?: NodeId;
  removed?: true;
}

export interface QuestionNode extends NodeBase {
  kind: "question";
}

export interface ClaimNode extends NodeBase {
  kind: "claim";
  evidence: Evidence[];
  verdicts: VerdictEntry[];
  resolution?: Resolution;
  status: ClaimStatus; // cache of deriveStatus(claim)
}

export interface SourceNode extends NodeBase {
  kind: "source";
  url?: string;
  path?: string;
  quote?: string;
}

export interface NoteNode extends NodeBase {
  kind: "note";
}

export type CanvasNode = QuestionNode | ClaimNode | SourceNode | NoteNode;

export interface Edge {
  id: string;
  from: NodeId;
  to: NodeId;
  rel: EdgeRel;
  author: string;
  rev: number;
}

export interface ReportSection {
  id: SectionId;
  heading: string;
  body: string;
  refs: NodeId[];
  widget?: Widget;
  author: string;
  updatedRev: number;
}

export interface CanvasSeq {
  Q: number;
  C: number;
  S: number;
  N: number;
  E: number;
  R: number;
  X: number;
  M: number;
}

export interface Canvas {
  version: 1;
  rev: number;
  seq: CanvasSeq;
  nodes: Record<NodeId, CanvasNode>;
  edges: Edge[];
  report: ReportSection[];
}

export type Ref = string;

export interface CanvasOp {
  op:
    | "add"
    | "update"
    | "evidence"
    | "verdict"
    | "resolve"
    | "link"
    | "unlink"
    | "merge"
    | "remove"
    | "section"
    | "comment";
  ref?: string;
  id?: Ref;
  kind?: NodeKind;
  title?: string;
  body?: string;
  tags?: string[];
  url?: string;
  path?: string;
  quote?: string;
  claim?: Ref;
  stance?: Stance;
  text?: string;
  source?: Ref;
  locator?: string;
  verdict?: Verdict;
  status?: Verdict;
  rationale?: string;
  evidence?: Ref[];
  from?: Ref;
  to?: Ref;
  rel?: EdgeRel;
  heading?: string;
  refs?: Ref[];
  after?: SectionId;
  widget?: Widget | null;
  baseRev?: number;
  parent?: Ref; // optional convenience link (claim->answers->parent or node->relates->parent)
  node?: Ref; // comment target node
  resolved?: boolean; // comment resolve toggle
  commentId?: string; // comment to resolve/unresolve
}

export interface OpResult {
  index: number;
  ok: boolean;
  ids?: string[];
  note?: string;
  error?: string;
}

export interface JournalEntry {
  rev: number;
  ts: number;
  author: Author;
  batch: string;
  op: CanvasOp;
  ids: string[];
}

export interface ApplyContext {
  author: Author;
  channel: ApplyChannel;
  defaultParent?: NodeId;
  journalFile?: string;
  seenBatches?: Set<string>;
  onApplied?: (event: CanvasAppliedEvent) => void;
}

export interface CanvasAppliedEvent {
  rev: number;
  author: Author;
  channel: ApplyChannel;
  results: OpResult[];
  touched: NodeId[];
  summary: string;
}

export interface ApplyBatchResult {
  rev: number;
  deduped: boolean;
  results: OpResult[];
  touched: NodeId[];
  summary: string;
}

// ---- constants & validation helpers -------------------------------------------------------------

export const MAX_OPS_PER_BATCH = 50;
export const MAX_BATCH_BYTES = 64 * 1024;
export const MAX_WIDGET_BYTES = 32 * 1024;
export const JOURNAL_COMPACT_LINES = 500;

const NODE_KINDS = new Set<NodeKind>(["question", "claim", "source", "note"]);
const STANCES = new Set<Stance>(["supports", "refutes", "context"]);
const VERDICTS = new Set<Verdict>(["supported", "refuted"]);
const EDGE_RELS = new Set<EdgeRel>(["answers", "supports", "refutes", "cites", "depends_on", "relates"]);
const WIDGET_LANGS = new Set(["d3", "html", "svg"]);
const REF_PATTERN = /^[a-z][a-z0-9_]{0,15}$/;

export function emptyCanvas(): Canvas {
  return {
    version: 1,
    rev: 0,
    seq: { Q: 0, C: 0, S: 0, N: 0, E: 0, R: 0, X: 0, M: 0 },
    nodes: {},
    edges: [],
    report: [],
  };
}

export function isCanvas(value: unknown): value is Canvas {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.rev === "number" &&
    isRecord(value.seq) &&
    isRecord(value.nodes) &&
    Array.isArray(value.edges) &&
    Array.isArray(value.report)
  );
}

/** Ensure session.canvas exists and has normalized sequence counters. */
export function ensureCanvas(session: Session): Canvas {
  if (isCanvas(session.canvas)) {
    const c = session.canvas;
    c.seq = {
      Q: Number(c.seq.Q) || 0,
      C: Number(c.seq.C) || 0,
      S: Number(c.seq.S) || 0,
      N: Number(c.seq.N) || 0,
      E: Number(c.seq.E) || 0,
      R: Number(c.seq.R) || 0,
      X: Number(c.seq.X) || 0,
      M: Number(c.seq.M) || 0,
    };
    return c;
  }
  const fresh = emptyCanvas();
  session.canvas = fresh;
  return fresh;
}

export function activeNodes(canvas: Canvas): CanvasNode[] {
  return Object.values(canvas.nodes).filter((n) => !n.removed && !n.mergedInto);
}

export function resolveNodeId(canvas: Canvas, id: string): NodeId | null {
  let current = id.trim();
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    seen.add(current);
    const node = canvas.nodes[current];
    if (!node) return null;
    if (node.mergedInto) {
      current = node.mergedInto;
      continue;
    }
    return node.removed ? null : node.id;
  }
  return null;
}

export function normalizeUrl(url: string): string {
  const trimmed = url.trim();
  try {
    const u = new URL(trimmed);
    u.hash = "";
    const host = u.hostname.toLowerCase();
    const pathname = u.pathname.replace(/\/+$/, "") || "/";
    // Strip common tracking query params
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_.*|fbclid|gclid|ref|source)$/i.test(key)) u.searchParams.delete(key);
    }
    const qs = u.searchParams.toString();
    return `${u.protocol}//${host}${u.port ? `:${u.port}` : ""}${pathname}${qs ? `?${qs}` : ""}`;
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, "");
  }
}

function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function tokenizeWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]+/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 2),
  );
}

function jaccardSimilarity(a: string, b: string): number {
  const wa = tokenizeWords(a);
  const wb = tokenizeWords(b);
  if (!wa.size || !wb.size) return 0;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter++;
  return inter / (wa.size + wb.size - inter);
}

function sanitizeTags(tags: unknown): string[] | undefined {
  if (!Array.isArray(tags)) return undefined;
  const out = [...new Set(tags.map((t) => String(t).trim().slice(0, 32)).filter(Boolean))].slice(0, 8);
  return out.length ? out : undefined;
}

function validateWidget(widget: unknown): Widget | null | undefined {
  if (widget === undefined) return undefined;
  if (widget === null) return null;
  if (!isRecord(widget)) throw new Error("widget must be an object or null");
  const lang = String(widget.lang ?? "");
  if (!WIDGET_LANGS.has(lang)) throw new Error(`widget.lang must be one of: d3, html, svg`);
  if (typeof widget.code !== "string" || !widget.code.trim()) throw new Error("widget.code must be a non-empty string");
  if (Buffer.byteLength(widget.code, "utf8") > MAX_WIDGET_BYTES) {
    throw new Error(`widget.code exceeds ${MAX_WIDGET_BYTES} bytes`);
  }
  const title = typeof widget.title === "string" && widget.title.trim() ? widget.title.trim().slice(0, 80) : undefined;
  return { lang: lang as Widget["lang"], ...(title ? { title } : {}), code: widget.code };
}

// ---- status derivation --------------------------------------------------------------------------

/**
 * Derive a claim's status purely from its evidence-backed verdicts and any lead/human resolution.
 * - Each author's latest valid verdict counts.
 * - A verdict is valid only if at least one cited evidence ID still exists on the claim with matching stance.
 * - If a resolution exists and no conflicting verdict arrived with rev > resolution.rev, the resolution stands.
 * - If two authors hold opposing verdicts (supported vs refuted), status becomes "contested".
 */
export function deriveStatus(claim: ClaimNode): ClaimStatus {
  const evById = new Map(claim.evidence.map((e) => [e.id, e]));
  const latestByAuthor = new Map<string, VerdictEntry>();
  for (const entry of claim.verdicts) {
    const requiredStance: Stance = entry.verdict === "supported" ? "supports" : "refutes";
    const hasMatching = entry.evidence.some((eid) => evById.get(eid)?.stance === requiredStance);
    if (!hasMatching) continue;
    const prev = latestByAuthor.get(entry.author);
    if (!prev || entry.rev >= prev.rev) latestByAuthor.set(entry.author, entry);
  }

  if (claim.resolution) {
    const res = claim.resolution;
    const requiredStance: Stance = res.status === "supported" ? "supports" : "refutes";
    const stillGrounded = claim.evidence.some((e) => e.stance === requiredStance);
    if (stillGrounded) {
      const challengedAfter = [...latestByAuthor.values()].some(
        (v) => v.rev > res.rev && v.verdict !== res.status,
      );
      return challengedAfter ? "contested" : res.status;
    }
  }

  if (!latestByAuthor.size) return "open";
  const verdicts = new Set([...latestByAuthor.values()].map((v) => v.verdict));
  if (verdicts.size > 1) return "contested";
  return [...verdicts][0];
}

export function sectionStale(canvas: Canvas, section: ReportSection): { stale: boolean; staleRefs: NodeId[] } {
  const staleRefs: NodeId[] = [];
  for (const rawId of section.refs) {
    const id = resolveNodeId(canvas, rawId);
    const node = id ? canvas.nodes[id] : canvas.nodes[rawId];
    if (!node || node.removed || node.updatedRev > section.updatedRev) {
      staleRefs.push(rawId);
    }
  }
  return { stale: staleRefs.length > 0, staleRefs };
}

// ---- single-writer op application ---------------------------------------------------------------

function prefixFor(kind: NodeKind): "Q" | "C" | "S" | "N" {
  if (kind === "question") return "Q";
  if (kind === "claim") return "C";
  if (kind === "source") return "S";
  return "N";
}

function nextId(canvas: Canvas, prefix: keyof CanvasSeq, assigned?: string): string {
  if (assigned) {
    const match = assigned.match(/^([QCSNERXM])(\d+)$/);
    if (match && match[1] === prefix) {
      const n = Number.parseInt(match[2], 10);
      if (n > canvas.seq[prefix]) canvas.seq[prefix] = n;
    }
    return assigned;
  }
  canvas.seq[prefix] += 1;
  return `${prefix}${canvas.seq[prefix]}`;
}

function findMatchingSource(canvas: Canvas, url?: string, filePath?: string): SourceNode | null {
  const normU = url ? normalizeUrl(url) : "";
  const normP = filePath ? normalizePath(filePath) : "";
  if (!normU && !normP) return null;
  for (const node of activeNodes(canvas)) {
    if (node.kind !== "source") continue;
    if (normU && node.url && normalizeUrl(node.url) === normU) return node;
    if (normP && node.path && normalizePath(node.path) === normP) return node;
  }
  return null;
}

function findNearDuplicateClaim(canvas: Canvas, title: string, parentId?: NodeId): ClaimNode | null {
  const parentClaims = new Set<NodeId>();
  if (parentId) {
    for (const edge of canvas.edges) {
      if (edge.to === parentId && (edge.rel === "answers" || edge.rel === "relates")) parentClaims.add(edge.from);
      if (edge.from === parentId) parentClaims.add(edge.to);
    }
  }
  for (const node of activeNodes(canvas)) {
    if (node.kind !== "claim") continue;
    if (parentId && parentClaims.size && !parentClaims.has(node.id)) continue;
    if (jaccardSimilarity(node.title, title) >= 0.86) return node;
  }
  return null;
}

function batchHash(ops: CanvasOp[]): string {
  return crypto.createHash("sha256").update(JSON.stringify(ops)).digest("hex").slice(0, 16);
}

interface InternalApplyOptions {
  revOverride?: number;
  assignedIds?: string[];
  allowDuplicate?: boolean;
}

function applyOneOp(
  canvas: Canvas,
  op: CanvasOp,
  author: Author,
  refs: Map<string, string>,
  defaultParent?: NodeId,
  internal: InternalApplyOptions = {},
): { ids: string[]; touched: NodeId[]; note?: string } {
  const rev = internal.revOverride ?? canvas.rev + 1;
  const resolveRef = (raw: string | undefined, label: string): string => {
    if (!raw || typeof raw !== "string") throw new Error(`${op.op}: missing "${label}"`);
    const trimmed = raw.trim();
    if (trimmed.startsWith("$")) {
      const name = trimmed.slice(1);
      const found = refs.get(name);
      if (!found) throw new Error(`${op.op}: unresolved ref "${trimmed}" (earlier op failed or unknown)`);
      return found;
    }
    return trimmed;
  };
  const resolveExistingNode = (raw: string | undefined, label: string): CanvasNode => {
    const id = resolveRef(raw, label);
    const resolved = resolveNodeId(canvas, id);
    if (!resolved) throw new Error(`${op.op}: node "${id}" not found`);
    return canvas.nodes[resolved];
  };
  const bindRef = (id: string) => {
    if (op.ref) {
      if (!REF_PATTERN.test(op.ref)) throw new Error(`${op.op}: invalid ref "${op.ref}"`);
      refs.set(op.ref, id);
    }
  };
  const ensureEdge = (from: NodeId, to: NodeId, rel: EdgeRel, assignedEdgeId?: string): string | null => {
    if (from === to) return null;
    const dup = canvas.edges.find((e) => e.from === from && e.to === to && e.rel === rel);
    if (dup) return dup.id;
    const eid = nextId(canvas, "X", assignedEdgeId);
    canvas.edges.push({ id: eid, from, to, rel, author: author.id, rev });
    return eid;
  };

  switch (op.op) {
    case "add": {
      const kind = op.kind;
      if (!kind || !NODE_KINDS.has(kind)) throw new Error(`add: invalid kind "${String(kind)}"`);
      const title = typeof op.title === "string" ? op.title.trim().slice(0, 200) : "";
      if (!title) throw new Error("add: missing non-empty \"title\"");
      const body = typeof op.body === "string" && op.body.trim() ? op.body.trim().slice(0, 4000) : undefined;
      const tags = sanitizeTags(op.tags);
      const widget = validateWidget(op.widget);

      // Source deduplication by URL or path
      if (kind === "source" && !internal.allowDuplicate) {
        const existing = findMatchingSource(canvas, op.url, op.path);
        if (existing) {
          if (!existing.quote && typeof op.quote === "string" && op.quote.trim()) {
            existing.quote = op.quote.trim().slice(0, 1000);
            existing.updatedRev = rev;
          }
          if (!existing.body && body) {
            existing.body = body;
            existing.updatedRev = rev;
          }
          if (tags) {
            existing.tags = [...new Set([...(existing.tags ?? []), ...tags])].slice(0, 8);
            existing.updatedRev = rev;
          }
          bindRef(existing.id);
          return { ids: [existing.id], touched: [existing.id], note: `deduped source ${existing.id}` };
        }
      }

      const parentRaw = op.parent ?? (kind === "claim" || kind === "note" ? defaultParent : undefined);
      const parentId = parentRaw ? resolveNodeId(canvas, resolveRef(parentRaw, "parent")) ?? undefined : undefined;

      // Near-duplicate claim detection (merges notes/tags into existing claim rather than spawning clones)
      if (kind === "claim" && !internal.allowDuplicate) {
        const dup = findNearDuplicateClaim(canvas, title, parentId);
        if (dup) {
          if (body && !dup.body) dup.body = body;
          if (tags) dup.tags = [...new Set([...(dup.tags ?? []), ...tags])].slice(0, 8);
          if (widget && !dup.widget) dup.widget = widget;
          dup.updatedRev = rev;
          bindRef(dup.id);
          return { ids: [dup.id], touched: [dup.id], note: `merged near-duplicate into ${dup.id}` };
        }
      }

      const prefix = prefixFor(kind);
      const id = nextId(canvas, prefix, internal.assignedIds?.[0]);
      const base: NodeBase = {
        id,
        kind,
        title,
        ...(body ? { body } : {}),
        ...(tags ? { tags } : {}),
        ...(widget ? { widget } : {}),
        author: author.id,
        createdRev: rev,
        updatedRev: rev,
      };
      let node: CanvasNode;
      if (kind === "claim") {
        node = { ...base, kind: "claim", evidence: [], verdicts: [], status: "open" };
      } else if (kind === "source") {
        node = {
          ...base,
          kind: "source",
          ...(typeof op.url === "string" && op.url.trim() ? { url: op.url.trim() } : {}),
          ...(typeof op.path === "string" && op.path.trim() ? { path: normalizePath(op.path) } : {}),
          ...(typeof op.quote === "string" && op.quote.trim() ? { quote: op.quote.trim().slice(0, 1000) } : {}),
        };
      } else if (kind === "question") {
        node = { ...base, kind: "question" };
      } else {
        node = { ...base, kind: "note" };
      }
      canvas.nodes[id] = node;
      bindRef(id);

      const ids = [id];
      const touched = [id];
      if (parentId && parentId !== id) {
        const parentNode = canvas.nodes[parentId];
        const rel: EdgeRel = kind === "claim" && parentNode?.kind === "question" ? "answers" : "relates";
        const eid = ensureEdge(id, parentId, rel, internal.assignedIds?.[1]);
        if (eid) ids.push(eid);
      }
      return { ids, touched };
    }

    case "update": {
      const node = resolveExistingNode(op.id, "id");
      if (typeof op.baseRev === "number" && node.updatedRev > op.baseRev) {
        throw new Error(
          `update: stale baseRev ${op.baseRev} on ${node.id} (current rev=${node.updatedRev}, title="${node.title}")`,
        );
      }
      let changed = false;
      if (typeof op.title === "string" && op.title.trim()) {
        node.title = op.title.trim().slice(0, 200);
        changed = true;
      }
      if (typeof op.body === "string") {
        node.body = op.body.trim() ? op.body.trim().slice(0, 4000) : undefined;
        changed = true;
      }
      if (op.tags !== undefined) {
        node.tags = sanitizeTags(op.tags);
        changed = true;
      }
      if (op.widget !== undefined) {
        const w = validateWidget(op.widget);
        if (w === null) delete node.widget;
        else if (w) node.widget = w;
        changed = true;
      }
      if (node.kind === "source") {
        if (typeof op.url === "string") {
          node.url = op.url.trim() || undefined;
          changed = true;
        }
        if (typeof op.path === "string") {
          node.path = op.path.trim() ? normalizePath(op.path) : undefined;
          changed = true;
        }
        if (typeof op.quote === "string") {
          node.quote = op.quote.trim() ? op.quote.trim().slice(0, 1000) : undefined;
          changed = true;
        }
      }
      if (!changed) throw new Error(`update: no fields changed on ${node.id}`);
      node.updatedRev = rev;
      return { ids: [node.id], touched: [node.id] };
    }

    case "evidence": {
      const target = resolveExistingNode(op.claim, "claim");
      if (target.kind !== "claim") throw new Error(`evidence: ${target.id} is a ${target.kind}, not a claim`);
      const stance = op.stance;
      if (!stance || !STANCES.has(stance)) throw new Error(`evidence: stance must be supports | refutes | context`);
      const text = typeof op.text === "string" ? op.text.trim().slice(0, 1000) : "";
      if (!text) throw new Error(`evidence: missing non-empty "text"`);

      let sourceId: NodeId | undefined;
      const createdIds: string[] = [];
      if (op.source) {
        const rawSrc = resolveRef(op.source, "source");
        const existingNodeId = resolveNodeId(canvas, rawSrc);
        if (existingNodeId) {
          sourceId = existingNodeId;
        } else if (/^https?:\/\//i.test(rawSrc) || rawSrc.includes("/")) {
          // Convenience: passing a raw URL or path auto-creates or deduplicates a SourceNode
          const isUrl = /^https?:\/\//i.test(rawSrc);
          const match = findMatchingSource(canvas, isUrl ? rawSrc : undefined, isUrl ? undefined : rawSrc);
          if (match) {
            sourceId = match.id;
          } else {
            const sid = nextId(canvas, "S", internal.assignedIds?.[1]);
            canvas.nodes[sid] = {
              id: sid,
              kind: "source",
              title: isUrl ? rawSrc.replace(/^https?:\/\//i, "").slice(0, 80) : path.basename(rawSrc),
              ...(isUrl ? { url: rawSrc } : { path: normalizePath(rawSrc) }),
              author: author.id,
              createdRev: rev,
              updatedRev: rev,
            };
            sourceId = sid;
            createdIds.push(sid);
          }
        } else {
          throw new Error(`evidence: source "${rawSrc}" not found`);
        }
      }

      const eid = nextId(canvas, "E", internal.assignedIds?.[0]);
      const item: Evidence = {
        id: eid,
        stance,
        text,
        ...(sourceId ? { source: sourceId } : {}),
        ...(typeof op.locator === "string" && op.locator.trim() ? { locator: op.locator.trim().slice(0, 120) } : {}),
        author: author.id,
        rev,
      };
      target.evidence.push(item);
      target.updatedRev = rev;
      target.status = deriveStatus(target);
      bindRef(eid);

      if (sourceId) {
        ensureEdge(target.id, sourceId, "cites", internal.assignedIds?.[2]);
      }
      return { ids: [eid, ...createdIds], touched: sourceId ? [target.id, sourceId] : [target.id] };
    }

    case "verdict": {
      const target = resolveExistingNode(op.claim, "claim");
      if (target.kind !== "claim") throw new Error(`verdict: ${target.id} is a ${target.kind}, not a claim`);
      const verdict = op.verdict;
      if (!verdict || !VERDICTS.has(verdict)) throw new Error(`verdict: must be "supported" or "refuted"`);
      const rationale = typeof op.rationale === "string" ? op.rationale.trim().slice(0, 1000) : "";
      if (!rationale) throw new Error(`verdict: missing "rationale"`);
      if (!Array.isArray(op.evidence) || !op.evidence.length) {
        throw new Error(`verdict: must cite at least one evidence ID already on ${target.id}`);
      }
      const evIds = op.evidence.map((raw) => resolveRef(raw, "evidence"));
      const evById = new Map(target.evidence.map((e) => [e.id, e]));
      const requiredStance: Stance = verdict === "supported" ? "supports" : "refutes";
      let hasMatching = false;
      for (const eid of evIds) {
        const found = evById.get(eid);
        if (!found) throw new Error(`verdict: evidence "${eid}" does not exist on ${target.id}`);
        if (found.stance === requiredStance) hasMatching = true;
      }
      if (!hasMatching) {
        throw new Error(
          `verdict: "${verdict}" on ${target.id} requires at least one cited evidence item with stance "${requiredStance}"`,
        );
      }
      target.verdicts.push({ author: author.id, verdict, rationale, evidence: evIds, rev });
      target.updatedRev = rev;
      const before = target.status;
      target.status = deriveStatus(target);
      const note = target.status !== before ? `${target.id} status -> ${target.status}` : undefined;
      return { ids: [target.id], touched: [target.id], note };
    }

    case "resolve": {
      if (author.kind !== "lead" && author.kind !== "human") {
        throw new Error(`resolve: only lead or human may resolve a claim (caller is ${author.kind})`);
      }
      const target = resolveExistingNode(op.claim, "claim");
      if (target.kind !== "claim") throw new Error(`resolve: ${target.id} is a ${target.kind}, not a claim`);
      const status = op.status ?? op.verdict;
      if (!status || !VERDICTS.has(status)) throw new Error(`resolve: status must be "supported" or "refuted"`);
      const rationale = typeof op.rationale === "string" ? op.rationale.trim().slice(0, 1000) : "";
      if (!rationale) throw new Error(`resolve: missing "rationale"`);
      const requiredStance: Stance = status === "supported" ? "supports" : "refutes";
      if (!target.evidence.some((e) => e.stance === requiredStance)) {
        throw new Error(`resolve: ${target.id} has no "${requiredStance}" evidence to back "${status}"`);
      }
      target.resolution = { status, rationale, author: author.id, rev };
      target.updatedRev = rev;
      target.status = deriveStatus(target);
      return { ids: [target.id], touched: [target.id], note: `${target.id} resolved as ${target.status}` };
    }

    case "link": {
      const from = resolveExistingNode(op.from, "from");
      const to = resolveExistingNode(op.to, "to");
      const rel = op.rel;
      if (!rel || !EDGE_RELS.has(rel)) throw new Error(`link: invalid rel "${String(rel)}"`);
      if (from.id === to.id) throw new Error("link: cannot link a node to itself");
      const eid = ensureEdge(from.id, to.id, rel, internal.assignedIds?.[0]);
      return { ids: eid ? [eid] : [], touched: [from.id, to.id] };
    }

    case "unlink": {
      if (op.id) {
        const idx = canvas.edges.findIndex((e) => e.id === op.id);
        if (idx < 0) throw new Error(`unlink: edge "${op.id}" not found`);
        const [removed] = canvas.edges.splice(idx, 1);
        return { ids: [removed.id], touched: [removed.from, removed.to] };
      }
      const from = resolveExistingNode(op.from, "from");
      const to = resolveExistingNode(op.to, "to");
      const before = canvas.edges.length;
      canvas.edges = canvas.edges.filter((e) => !(e.from === from.id && e.to === to.id && (!op.rel || e.rel === op.rel)));
      if (canvas.edges.length === before) throw new Error(`unlink: no matching edge ${from.id} -> ${to.id}`);
      return { ids: [], touched: [from.id, to.id] };
    }

    case "merge": {
      const from = resolveExistingNode(op.from, "from");
      const to = resolveExistingNode(op.to, "to");
      if (from.id === to.id) throw new Error("merge: cannot merge a node into itself");
      if (from.kind !== to.kind) throw new Error(`merge: cannot merge ${from.kind} (${from.id}) into ${to.kind} (${to.id})`);

      if (from.kind === "claim" && to.kind === "claim") {
        const seenEv = new Set(to.evidence.map((e) => e.id));
        for (const e of from.evidence) if (!seenEv.has(e.id)) to.evidence.push(e);
        to.verdicts.push(...from.verdicts);
        if (!to.resolution && from.resolution) to.resolution = from.resolution;
        to.status = deriveStatus(to);
      }
      if (from.body && !to.body) to.body = from.body;
      else if (from.body && to.body && from.body !== to.body) to.body = `${to.body}\n\n${from.body}`.slice(0, 4000);
      if (from.tags?.length) to.tags = [...new Set([...(to.tags ?? []), ...from.tags])].slice(0, 8);
      if (from.comments?.length) to.comments = [...(to.comments ?? []), ...from.comments];
      if (from.widget && !to.widget) to.widget = from.widget;

      // Tombstone the merged node; rewrite edges & section refs
      from.mergedInto = to.id;
      from.updatedRev = rev;
      to.updatedRev = rev;
      const seenEdge = new Set<string>();
      canvas.edges = canvas.edges
        .map((e) => ({
          ...e,
          from: e.from === from.id ? to.id : e.from,
          to: e.to === from.id ? to.id : e.to,
        }))
        .filter((e) => {
          if (e.from === e.to) return false;
          const key = `${e.from}|${e.to}|${e.rel}`;
          if (seenEdge.has(key)) return false;
          seenEdge.add(key);
          return true;
        });
      for (const sec of canvas.report) {
        sec.refs = [...new Set(sec.refs.map((r) => (r === from.id ? to.id : r)))];
      }
      return { ids: [to.id], touched: [from.id, to.id], note: `merged ${from.id} -> ${to.id}` };
    }

    case "remove": {
      const target = resolveExistingNode(op.id, "id");
      target.removed = true;
      target.updatedRev = rev;
      canvas.edges = canvas.edges.filter((e) => e.from !== target.id && e.to !== target.id);
      return { ids: [target.id], touched: [target.id] };
    }

    case "section": {
      const widget = validateWidget(op.widget);
      const rawRefs = Array.isArray(op.refs)
        ? [...new Set(op.refs.map((r) => resolveRef(r, "refs")).map((r) => resolveNodeId(canvas, r) ?? r))]
        : undefined;
      if (op.id) {
        const existing = canvas.report.find((s) => s.id === op.id);
        if (!existing) throw new Error(`section: "${op.id}" not found`);
        if (typeof op.heading === "string" && op.heading.trim()) existing.heading = op.heading.trim().slice(0, 200);
        if (typeof op.body === "string") existing.body = op.body.trim().slice(0, 12000);
        if (rawRefs) existing.refs = rawRefs;
        if (widget === null) delete existing.widget;
        else if (widget) existing.widget = widget;
        existing.author = author.id;
        existing.updatedRev = rev;
        return { ids: [existing.id], touched: [existing.id] };
      }
      const heading = typeof op.heading === "string" ? op.heading.trim().slice(0, 200) : "";
      const body = typeof op.body === "string" ? op.body.trim().slice(0, 12000) : "";
      if (!heading) throw new Error('section: missing "heading"');
      if (!body) throw new Error('section: missing "body"');
      const sid = nextId(canvas, "R", internal.assignedIds?.[0]);
      // Also auto-collect [Q#|C#|S#|N#] citations mentioned in body so stale detection catches them automatically
      const cited = new Set<NodeId>(rawRefs ?? []);
      for (const m of body.matchAll(/\[([QCSN]\d+)\]/g)) {
        const resolved = resolveNodeId(canvas, m[1]);
        if (resolved) cited.add(resolved);
      }
      const sec: ReportSection = {
        id: sid,
        heading,
        body,
        refs: [...cited],
        ...(widget ? { widget } : {}),
        author: author.id,
        updatedRev: rev,
      };
      if (op.after) {
        const idx = canvas.report.findIndex((s) => s.id === op.after);
        if (idx >= 0) canvas.report.splice(idx + 1, 0, sec);
        else canvas.report.push(sec);
      } else {
        canvas.report.push(sec);
      }
      return { ids: [sid], touched: [sid] };
    }

    case "comment": {
      const target = resolveExistingNode(op.node ?? op.id, "node");
      if (op.commentId) {
        const found = target.comments?.find((c) => c.id === op.commentId);
        if (!found) throw new Error(`comment: "${op.commentId}" not found on ${target.id}`);
        found.resolved = op.resolved === undefined ? true : Boolean(op.resolved);
        target.updatedRev = rev;
        return { ids: [found.id], touched: [target.id] };
      }
      const text = typeof op.text === "string" ? op.text.trim().slice(0, 600) : "";
      if (!text) throw new Error('comment: missing "text"');
      const cid = nextId(canvas, "M", internal.assignedIds?.[0]);
      target.comments = target.comments ?? [];
      target.comments.push({ id: cid, text, author: author.id, rev });
      target.updatedRev = rev;
      return { ids: [cid], touched: [target.id] };
    }

    default:
      throw new Error(`unknown canvas op "${String((op as unknown as Record<string, unknown>).op)}"`);
  }
}

/**
 * Apply a batch of CanvasOps atomically per op (partial validity: each op succeeds or fails on its own).
 * Single-writer synchronous execution in Node guarantees race-free updates across parallel swarm workers.
 */
export function applyBatch(canvas: Canvas, ops: CanvasOp[], ctx: ApplyContext): ApplyBatchResult {
  if (!Array.isArray(ops) || !ops.length) throw new Error("ops must be a non-empty array");
  if (ops.length > MAX_OPS_PER_BATCH) throw new Error(`batch exceeds limit of ${MAX_OPS_PER_BATCH} ops`);
  const payloadBytes = Buffer.byteLength(JSON.stringify(ops), "utf8");
  if (payloadBytes > MAX_BATCH_BYTES) throw new Error(`batch exceeds ${MAX_BATCH_BYTES} bytes`);

  const hash = batchHash(ops);
  if (ctx.seenBatches?.has(hash)) {
    return {
      rev: canvas.rev,
      deduped: true,
      results: ops.map((_, index) => ({ index, ok: true, note: "deduped" })),
      touched: [],
      summary: `canvas: deduped duplicate batch (rev=${canvas.rev})`,
    };
  }

  const refs = new Map<string, string>();
  const results: OpResult[] = [];
  const touched = new Set<NodeId>();
  const journalEntries: JournalEntry[] = [];
  let succeeded = 0;

  ops.forEach((op, index) => {
    try {
      const outcome = applyOneOp(canvas, op, ctx.author, refs, ctx.defaultParent);
      canvas.rev += 1;
      succeeded += 1;
      for (const id of outcome.touched) touched.add(id);
      results.push({ index, ok: true, ids: outcome.ids, ...(outcome.note ? { note: outcome.note } : {}) });
      journalEntries.push({
        rev: canvas.rev,
        ts: Date.now(),
        author: ctx.author,
        batch: hash,
        op,
        ids: outcome.ids,
      });
    } catch (error) {
      results.push({ index, ok: false, error: errorText(error) });
    }
  });

  if (succeeded > 0) {
    ctx.seenBatches?.add(hash);
    if (ctx.journalFile) appendJournal(ctx.journalFile, journalEntries);
  }

  const okIds = results.filter((r) => r.ok).flatMap((r) => r.ids ?? []);
  const failed = results.filter((r) => !r.ok);
  const parts: string[] = [`canvas rev=${canvas.rev}`];
  if (succeeded) parts.push(`applied ${succeeded} (${okIds.slice(0, 10).join(",")}${okIds.length > 10 ? "…" : ""})`);
  if (failed.length) {
    parts.push(`rejected ${failed.length}: ${failed.map((f) => `#${f.index} ${f.error}`).join("; ")}`);
  }
  const summary = parts.join(" · ");

  if (succeeded > 0) {
    ctx.onApplied?.({
      rev: canvas.rev,
      author: ctx.author,
      channel: ctx.channel,
      results,
      touched: [...touched],
      summary,
    });
  }

  return { rev: canvas.rev, deduped: false, results, touched: [...touched], summary };
}

/** UI-only layout override (does not bump model-visible rev). */
export function setNodePositions(canvas: Canvas, positions: Record<string, { x: number; y: number } | null>): number {
  let updated = 0;
  for (const [id, pos] of Object.entries(positions)) {
    const node = canvas.nodes[id];
    if (!node) continue;
    if (pos === null) {
      delete node.pos;
      updated++;
    } else if (typeof pos.x === "number" && typeof pos.y === "number" && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
      node.pos = { x: Math.round(pos.x), y: Math.round(pos.y) };
      updated++;
    }
  }
  return updated;
}

// ---- journal persistence & crash recovery -------------------------------------------------------

export function journalPath(sessionsDir: string, sessionId: string): string {
  return path.join(sessionsDir, `${sessionId}.canvas.jsonl`);
}

export function appendJournal(file: string, entries: JournalEntry[]): void {
  if (!entries.length) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const lines = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
    fs.appendFileSync(file, lines, { mode: 0o600 });
  } catch {
    // non-fatal: snapshot save still persists state
  }
}

/** Replay any journal entries newer than canvas.rev (crash recovery). Tolerates a truncated last line only. */
export function replayJournal(canvas: Canvas, file: string): number {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return 0;
    throw error;
  }
  const lines = raw.split("\n").filter((l) => l.trim());
  let replayed = 0;
  const refsByBatch = new Map<string, Map<string, string>>();
  for (let i = 0; i < lines.length; i++) {
    let entry: JournalEntry;
    try {
      entry = JSON.parse(lines[i]) as JournalEntry;
    } catch {
      if (i === lines.length - 1) break; // tolerate crash-truncated trailing line
      throw new Error(`Corrupt canvas journal line ${i + 1} in ${file}`);
    }
    if (!entry || typeof entry.rev !== "number" || entry.rev <= canvas.rev) continue;
    let refs = refsByBatch.get(entry.batch);
    if (!refs) {
      refs = new Map();
      refsByBatch.set(entry.batch, refs);
    }
    try {
      applyOneOp(canvas, entry.op, entry.author, refs, undefined, {
        revOverride: entry.rev,
        assignedIds: entry.ids,
        allowDuplicate: true,
      });
      canvas.rev = Math.max(canvas.rev, entry.rev);
      replayed++;
    } catch {
      // skip invalid replayed op cleanly
    }
  }
  return replayed;
}

/** Compact journal once it exceeds JOURNAL_COMPACT_LINES after a durable snapshot at snapshotRev. */
export function compactJournal(file: string, snapshotRev: number): void {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  const lines = raw.split("\n").filter((l) => l.trim());
  if (lines.length < JOURNAL_COMPACT_LINES) return;
  const kept: string[] = [];
  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as JournalEntry;
      if (typeof entry.rev === "number" && entry.rev > snapshotRev) kept.push(line);
    } catch {
      // drop broken trailing line
    }
  }
  const temp = `${file}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, kept.length ? kept.join("\n") + "\n" : "", { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// ---- delegate fence ingestion -------------------------------------------------------------------

export function makeFenceNonce(): string {
  return crypto.randomBytes(4).toString("hex");
}

export interface ExtractedFences {
  cleanedText: string;
  ops: CanvasOp[];
  blocks: number;
  errors: string[];
}

/**
 * Extract fenced ```canvas-ops nonce=<nonce> ... ``` JSON blocks from raw delegate output
 * BEFORE any truncation, ignoring echoed example fences without the exact per-run nonce.
 */
export function extractFenceOps(rawText: string, nonce: string): ExtractedFences {
  const ops: CanvasOp[] = [];
  const errors: string[] = [];
  let blocks = 0;
  const escaped = nonce.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    "```canvas-ops\\s+nonce=" + escaped + "\\s*\\r?\\n([\\s\\S]*?)```",
    "g",
  );
  const cleanedText = rawText.replace(pattern, (_match, body: string) => {
    blocks++;
    try {
      const parsed = JSON.parse(body.trim());
      const list = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.ops) ? parsed.ops : null;
      if (!list) {
        errors.push(`block #${blocks}: expected {"ops":[...]}`);
      } else {
        for (const item of list) {
          if (isRecord(item) && typeof item.op === "string") ops.push(item as unknown as CanvasOp);
        }
      }
    } catch (error) {
      errors.push(`block #${blocks}: invalid JSON (${errorText(error)})`);
    }
    return "";
  }).replace(/\n{3,}/g, "\n\n").trim();

  return { cleanedText, ops, blocks, errors };
}

// ---- model-facing compact renderers & lint ------------------------------------------------------

export function computeLint(canvas: Canvas): string[] {
  const issues: string[] = [];
  const nodes = activeNodes(canvas);
  const questions = nodes.filter((n) => n.kind === "question");
  const claims = nodes.filter((n): n is ClaimNode => n.kind === "claim");

  for (const q of questions) {
    const hasChild = canvas.edges.some(
      (e) => (e.to === q.id || e.from === q.id) && (canvas.nodes[e.from]?.kind === "claim" || canvas.nodes[e.to]?.kind === "claim"),
    );
    if (!hasChild) issues.push(`${q.id} has no claims`);
  }
  const ungrounded = claims.filter((c) => c.evidence.length === 0);
  if (ungrounded.length) {
    issues.push(`${ungrounded.slice(0, 3).map((c) => c.id).join(",")} w/o evidence`);
  }
  const contested = claims.filter((c) => c.status === "contested");
  if (contested.length) {
    issues.push(`${contested.slice(0, 3).map((c) => c.id).join(",")} contested`);
  }
  const openComments: string[] = [];
  for (const n of nodes) {
    for (const cm of n.comments ?? []) {
      if (!cm.resolved) openComments.push(`${n.id}("${cm.text.slice(0, 36)}")`);
    }
  }
  if (openComments.length) issues.push(`requests: ${openComments.slice(0, 2).join(", ")}`);
  const staleSecs = canvas.report.filter((s) => sectionStale(canvas, s).stale);
  if (staleSecs.length) issues.push(`${staleSecs.map((s) => s.id).join(",")} stale`);
  return issues;
}

function summarizeNodeLine(canvas: Canvas, node: CanvasNode): string {
  const widgetTag = node.widget ? ` [widget:${node.widget.title || node.widget.lang}]` : "";
  if (node.kind === "claim") {
    const sup = node.evidence.filter((e) => e.stance === "supports").length;
    const ref = node.evidence.filter((e) => e.stance === "refutes").length;
    const srcs = [...new Set(node.evidence.map((e) => e.source).filter(Boolean))];
    const srcPart = srcs.length ? `${srcs.join(",")} ` : "";
    const evPart = node.evidence.length ? ` (${srcPart}+${sup}/−${ref})` : " (no evidence)";
    return `${node.id} [${node.status}] ${node.title}${evPart}${widgetTag}`;
  }
  if (node.kind === "source") {
    const loc = node.url || node.path || "";
    return `${node.id} [source] ${node.title}${loc ? ` — ${loc}` : ""}`;
  }
  if (node.kind === "question") {
    return `${node.id} [question] ${node.title}${widgetTag}`;
  }
  return `${node.id} [note] ${node.title}${widgetTag}`;
}

function collectCluster(canvas: Canvas, seeds: NodeId[], depth: number): Set<NodeId> {
  const result = new Set<NodeId>();
  let frontier = new Set<NodeId>();
  for (const raw of seeds) {
    const id = resolveNodeId(canvas, raw);
    if (id) {
      result.add(id);
      frontier.add(id);
    }
  }
  for (let hop = 0; hop < depth && frontier.size; hop++) {
    const next = new Set<NodeId>();
    for (const edge of canvas.edges) {
      if (frontier.has(edge.from) && !result.has(edge.to) && resolveNodeId(canvas, edge.to)) {
        result.add(edge.to);
        next.add(edge.to);
      }
      if (frontier.has(edge.to) && !result.has(edge.from) && resolveNodeId(canvas, edge.from)) {
        result.add(edge.from);
        next.add(edge.from);
      }
    }
    // Also pull in sources cited inside included claims
    for (const id of [...frontier]) {
      const n = canvas.nodes[id];
      if (n?.kind === "claim") {
        for (const ev of n.evidence) {
          if (ev.source && !result.has(ev.source) && resolveNodeId(canvas, ev.source)) {
            result.add(ev.source);
            next.add(ev.source);
          }
        }
      }
    }
    frontier = next;
  }
  return result;
}

/** Compact, indented outline of the canvas (or a focused cluster) for the model. Never dumps widget code. */
export function renderOutline(canvas: Canvas, options: { focus?: string; depth?: number } = {}): string {
  const nodes = activeNodes(canvas);
  if (!nodes.length && !canvas.report.length) {
    return `Canvas empty (rev=${canvas.rev}). Use canvas(action="apply", ops=[...]) to add questions, claims, sources, evidence, verdicts, or report sections.`;
  }

  let includedIds: Set<NodeId>;
  if (options.focus) {
    const depth = Math.max(0, Math.min(3, options.depth ?? 1));
    includedIds = collectCluster(canvas, [options.focus], depth);
    if (!includedIds.size) return `Node "${options.focus}" not found (rev=${canvas.rev}).`;
  } else {
    includedIds = new Set(nodes.map((n) => n.id));
  }

  const lines: string[] = [
    `Canvas rev=${canvas.rev} (${nodes.length} nodes, ${canvas.edges.length} edges, ${canvas.report.length} report sections)`,
  ];

  const printed = new Set<NodeId>();
  const questions = nodes.filter((n) => n.kind === "question" && includedIds.has(n.id));
  const childEdgesByParent = new Map<NodeId, CanvasNode[]>();
  for (const edge of canvas.edges) {
    if (!includedIds.has(edge.from) || !includedIds.has(edge.to)) continue;
    const parent = canvas.nodes[edge.to];
    const child = canvas.nodes[edge.from];
    if (parent?.kind === "question" && child && (edge.rel === "answers" || edge.rel === "relates")) {
      const list = childEdgesByParent.get(parent.id) ?? [];
      if (!list.some((x) => x.id === child.id)) list.push(child);
      childEdgesByParent.set(parent.id, list);
    }
  }

  const printComments = (node: CanvasNode, indent: string) => {
    for (const cm of node.comments ?? []) {
      if (!cm.resolved) lines.push(`${indent}✋ ${cm.author} on ${node.id}: "${cm.text}"`);
    }
  };

  for (const q of questions) {
    lines.push(summarizeNodeLine(canvas, q));
    printed.add(q.id);
    printComments(q, "  ");
    for (const child of childEdgesByParent.get(q.id) ?? []) {
      lines.push(`  ${summarizeNodeLine(canvas, child)}`);
      printed.add(child.id);
      printComments(child, "    ");
    }
  }

  const remainingClaims = nodes.filter((n) => n.kind === "claim" && includedIds.has(n.id) && !printed.has(n.id));
  for (const c of remainingClaims) {
    lines.push(summarizeNodeLine(canvas, c));
    printed.add(c.id);
    printComments(c, "  ");
  }

  const remainingNotes = nodes.filter((n) => n.kind === "note" && includedIds.has(n.id) && !printed.has(n.id));
  for (const n of remainingNotes) {
    lines.push(summarizeNodeLine(canvas, n));
    printed.add(n.id);
    printComments(n, "  ");
  }

  const sources = nodes.filter((n) => n.kind === "source" && includedIds.has(n.id));
  if (sources.length) {
    lines.push("Sources: " + sources.map((s) => `${s.id}=${s.title}`).join(" | "));
  }

  const relEdges = canvas.edges.filter(
    (e) => includedIds.has(e.from) && includedIds.has(e.to) && e.rel !== "answers" && e.rel !== "cites",
  );
  if (relEdges.length) {
    lines.push("Links: " + relEdges.slice(0, 16).map((e) => `${e.from} -${e.rel}-> ${e.to}`).join(", "));
  }

  if (canvas.report.length) {
    lines.push(
      "Report: " +
        canvas.report
          .map((s) => `${s.id} "${s.heading}"${sectionStale(canvas, s).stale ? " [stale]" : ""}`)
          .join(" | "),
    );
  }

  const lint = computeLint(canvas);
  if (lint.length) lines.push(`lint: ${lint.join(" · ")}`);
  return lines.join("\n");
}

/** Tiny ≤80-token frontier digest injected into RAM when the canvas is non-empty. */
export function renderFrontierDigest(canvas: Canvas): string {
  const nodes = activeNodes(canvas);
  if (!nodes.length && !canvas.report.length) return "";
  const q = nodes.filter((n) => n.kind === "question").length;
  const claims = nodes.filter((n): n is ClaimNode => n.kind === "claim");
  const s = nodes.filter((n) => n.kind === "source").length;
  const sup = claims.filter((c) => c.status === "supported").length;
  const con = claims.filter((c) => c.status === "contested").length;
  const lint = computeLint(canvas).slice(0, 3);
  const head = `[CANVAS rev=${canvas.rev} | ${q}Q ${claims.length}C(${sup}✓/${con}⚡) ${s}S ${canvas.report.length}R]`;
  return lint.length ? `${head} lint: ${lint.join(" · ")}` : head;
}

/** Detailed node/section inspector for canvas(action="get"). */
export function renderNodesDetail(canvas: Canvas, ids: string[], includeWidget = false): string {
  const blocks: string[] = [];
  for (const raw of ids.slice(0, 20)) {
    const sec = canvas.report.find((s) => s.id === raw);
    if (sec) {
      const { stale, staleRefs } = sectionStale(canvas, sec);
      const lines = [
        `## ${sec.id}: ${sec.heading} (rev=${sec.updatedRev}${stale ? `, STALE refs: ${staleRefs.join(",")}` : ""})`,
        `Refs: ${sec.refs.join(", ") || "none"}`,
        sec.body,
      ];
      if (sec.widget) {
        lines.push(
          includeWidget
            ? `Widget (${sec.widget.lang}${sec.widget.title ? ` "${sec.widget.title}"` : ""}):\n\`\`\`${sec.widget.lang}\n${sec.widget.code}\n\`\`\``
            : `[widget: ${sec.widget.title || sec.widget.lang}]`,
        );
      }
      blocks.push(lines.join("\n"));
      continue;
    }

    const resolved = resolveNodeId(canvas, raw);
    if (!resolved) {
      blocks.push(`[not found: ${raw}]`);
      continue;
    }
    const n = canvas.nodes[resolved];
    const lines: string[] = [
      `### ${n.id} (${n.kind}${n.kind === "claim" ? ` · ${n.status}` : ""}) rev=${n.updatedRev} by ${n.author}`,
      `Title: ${n.title}`,
    ];
    if (n.body) lines.push(`Body: ${n.body}`);
    if (n.tags?.length) lines.push(`Tags: ${n.tags.join(", ")}`);
    if (n.kind === "source") {
      if (n.url) lines.push(`URL: ${n.url}`);
      if (n.path) lines.push(`Path: ${n.path}`);
      if (n.quote) lines.push(`Quote: "${n.quote}"`);
    }
    if (n.kind === "claim") {
      if (n.evidence.length) {
        lines.push("Evidence:");
        for (const e of n.evidence) {
          const src = e.source ? ` [${e.source}${e.locator ? ` @ ${e.locator}` : ""}]` : e.locator ? ` [@ ${e.locator}]` : "";
          lines.push(`  - ${e.id} (${e.stance}) ${e.text}${src} — by ${e.author}`);
        }
      }
      if (n.verdicts.length) {
        lines.push("Verdicts:");
        for (const v of n.verdicts) {
          lines.push(`  - ${v.author}: ${v.verdict} (cites ${v.evidence.join(",")}) — ${v.rationale} [rev=${v.rev}]`);
        }
      }
      if (n.resolution) {
        lines.push(`Resolution: ${n.resolution.status} by ${n.resolution.author} [rev=${n.resolution.rev}] — ${n.resolution.rationale}`);
      }
    }
    if (n.comments?.length) {
      lines.push("Comments:");
      for (const cm of n.comments) {
        lines.push(`  - ${cm.id}${cm.resolved ? " [resolved]" : ""} ${cm.author}: ${cm.text}`);
      }
    }
    if (n.widget) {
      lines.push(
        includeWidget
          ? `Widget (${n.widget.lang}${n.widget.title ? ` "${n.widget.title}"` : ""}):\n\`\`\`${n.widget.lang}\n${n.widget.code}\n\`\`\``
          : `[widget: ${n.widget.title || n.widget.lang}]`,
      );
    }
    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n---\n\n") || "No matching nodes or sections.";
}

/** Render a cluster of canvas nodes for injection into a RAM canvas slot (widget code omitted). */
export function renderClusterForRam(canvas: Canvas, ids: string[], depth = 1): string {
  const cluster = collectCluster(canvas, ids, Math.max(0, Math.min(3, depth)));
  if (!cluster.size) return `[canvas cluster empty: ${ids.join(", ")}]`;
  return renderNodesDetail(canvas, [...cluster], false);
}

// ---- export to workspace markdown + json --------------------------------------------------------

export function exportCanvas(
  canvas: Canvas,
  cwd: string,
  slugInput?: string,
): { mdPath: string; jsonPath: string } {
  const firstQ = activeNodes(canvas).find((n) => n.kind === "question")?.title ?? "research-canvas";
  const rawSlug = (slugInput?.trim() || firstQ)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "canvas";
  const mdResolved = resolveWorkspaceFile(path.join("research", `${rawSlug}.md`), cwd);
  const jsonResolved = resolveWorkspaceFile(path.join("research", `${rawSlug}.json`), cwd);

  const nodes = activeNodes(canvas);
  const claims = nodes.filter((n): n is ClaimNode => n.kind === "claim");
  const sources = nodes.filter((n): n is SourceNode => n.kind === "source");
  const lines: string[] = [`# Research Canvas: ${firstQ}`, "", `_Exported at rev=${canvas.rev}_`, ""];

  if (canvas.report.length) {
    lines.push("## Living Report", "");
    for (const sec of canvas.report) {
      const { stale } = sectionStale(canvas, sec);
      lines.push(`### ${sec.heading}${stale ? " *(stale)*" : ""}`, "", sec.body, "");
    }
  }

  if (claims.length) {
    lines.push("## Claims & Evidence", "", "| ID | Status | Claim | Evidence (+/−) |", "| --- | --- | --- | --- |");
    for (const c of claims) {
      const sup = c.evidence.filter((e) => e.stance === "supports").length;
      const ref = c.evidence.filter((e) => e.stance === "refutes").length;
      lines.push(`| ${c.id} | ${c.status} | ${c.title.replace(/\|/g, "\\|")} | +${sup} / −${ref} |`);
    }
    lines.push("");
    for (const c of claims) {
      lines.push(`### ${c.id} [${c.status}] ${c.title}`);
      if (c.body) lines.push("", c.body);
      for (const e of c.evidence) {
        lines.push(`- **${e.id} (${e.stance})**: ${e.text}${e.source ? ` [${e.source}${e.locator ? ` @ ${e.locator}` : ""}]` : ""}`);
      }
      if (c.resolution) {
        lines.push(`- **Resolution (${c.resolution.status})**: ${c.resolution.rationale} — *${c.resolution.author}*`);
      }
      lines.push("");
    }
  }

  if (sources.length) {
    lines.push("## Sources", "");
    for (const s of sources) {
      const loc = s.url || s.path || "";
      lines.push(`- **${s.id}**: ${s.title}${loc ? ` — ${loc}` : ""}${s.quote ? `\n  > ${s.quote}` : ""}`);
    }
    lines.push("");
  }

  fs.mkdirSync(path.dirname(mdResolved.abs), { recursive: true });
  fs.writeFileSync(mdResolved.abs, lines.join("\n"), "utf8");
  fs.writeFileSync(jsonResolved.abs, JSON.stringify(canvas, null, 2) + "\n", "utf8");
  return { mdPath: mdResolved.rel, jsonPath: jsonResolved.rel };
}

// ---- built-in `canvas` tool ---------------------------------------------------------------------

export const SPEC: ToolSpec = {
  type: "function",
  function: {
    name: "canvas",
    description:
      "Shared research canvas for this session (questions, claims with evidence & verdicts, sources, notes, links, living report sections, optional D3/HTML/SVG widgets). " +
      "Actions: view (compact outline + lint footer; widget code hidden), get (full details of specific IDs), " +
      "apply (ordered batch of ops — IDs are server-assigned; name new items with 'ref' and reference them later as '$name'; " +
      "verdicts must cite evidence IDs already on the claim with matching stance, so add evidence first then verdict), " +
      "mount/unmount (attach a canvas cluster into Working Memory RAM), export (write research/<slug>.md + .json).",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["view", "get", "apply", "mount", "unmount", "export"] },
        focus: { type: "string", description: "view: center on this node ID; omit for full outline." },
        depth: { type: "integer", description: "view/mount: link hops from focus/ids (0..3, default 1)." },
        ids: { type: "array", items: { type: "string" }, description: "get/mount: node or section IDs." },
        includeWidget: { type: "boolean", description: "get: include widget code (needed before editing a widget)." },
        title: { type: "string", description: "mount: optional RAM slot label." },
        pinned: { type: "boolean", description: "mount: false (default) = live frontier; true = frozen snapshot in cached prefix." },
        id: { type: "string", description: "unmount: RAM slot id." },
        slug: { type: "string", description: "export: optional filename slug under research/." },
        ops: {
          type: "array",
          description: "apply: ordered list of ops (max 50); each op succeeds or fails independently.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["op"],
            properties: {
              op: {
                type: "string",
                enum: ["add", "update", "evidence", "verdict", "resolve", "link", "unlink", "merge", "remove", "section", "comment"],
              },
              ref: { type: "string", description: "add/evidence: local ref name for later '$name' pointers." },
              id: { type: "string", description: "update/remove/unlink/section-edit target ID." },
              kind: { type: "string", enum: ["question", "claim", "source", "note"], description: "add: node kind." },
              title: { type: "string" },
              body: { type: "string" },
              tags: { type: "array", items: { type: "string" } },
              url: { type: "string", description: "add/update source URL." },
              path: { type: "string", description: "add/update workspace file path." },
              quote: { type: "string", description: "add/update verbatim source quote." },
              parent: { type: "string", description: "add: optional parent node ID or $ref to auto-link." },
              claim: { type: "string", description: "evidence/verdict/resolve: claim ID or $ref." },
              stance: { type: "string", enum: ["supports", "refutes", "context"], description: "evidence stance." },
              text: { type: "string", description: "evidence/comment text." },
              source: { type: "string", description: "evidence: source ID, $ref, or raw URL/path." },
              locator: { type: "string", description: "evidence: page, section, line range, or anchor." },
              verdict: { type: "string", enum: ["supported", "refuted"], description: "verdict value." },
              status: { type: "string", enum: ["supported", "refuted"], description: "resolve: lead/human only." },
              rationale: { type: "string", description: "verdict/resolve reasoning." },
              evidence: { type: "array", items: { type: "string" }, description: "verdict: cited evidence IDs or $refs on this claim." },
              from: { type: "string", description: "link/unlink/merge source node ID or $ref." },
              to: { type: "string", description: "link/unlink/merge target node ID or $ref." },
              rel: { type: "string", enum: ["answers", "supports", "refutes", "cites", "depends_on", "relates"] },
              heading: { type: "string", description: "section heading." },
              refs: { type: "array", items: { type: "string" }, description: "section: cited node IDs (drives stale flag)." },
              after: { type: "string", description: "section: insert after this section ID." },
              node: { type: "string", description: "comment: target node ID." },
              commentId: { type: "string", description: "comment: existing comment ID to resolve/unresolve." },
              resolved: { type: "boolean", description: "comment: mark resolved." },
              widget: {
                type: ["object", "null"],
                additionalProperties: false,
                required: ["lang", "code"],
                properties: {
                  lang: { type: "string", enum: ["d3", "html", "svg"] },
                  title: { type: "string" },
                  code: { type: "string" },
                },
              },
              baseRev: { type: "integer", description: "update: reject if node changed after this rev." },
            },
          },
        },
      },
    },
  },
};

export interface CanvasToolContext {
  canvas: Canvas;
  author: Author;
  cwd: string;
  defaultParent?: NodeId;
  journalFile?: string;
  seenBatches?: Set<string>;
  onApplied?: (event: CanvasAppliedEvent) => void;
  mountToRam?: (ids: string[], depth: number, title?: string, pinned?: boolean) => string;
  unmountFromRam?: (id: string) => string;
}

export function makeHandler(ctx: CanvasToolContext) {
  return (args: ToolArgs): string => {
    try {
      const action = String(args.action ?? "");
      if (action === "view") {
        const focus = typeof args.focus === "string" && args.focus.trim() ? args.focus.trim() : undefined;
        const depth = typeof args.depth === "number" && Number.isInteger(args.depth) ? args.depth : undefined;
        return renderOutline(ctx.canvas, { focus, depth });
      }
      if (action === "get") {
        const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
        if (!ids.length) return "[error] get requires non-empty 'ids' array";
        return renderNodesDetail(ctx.canvas, ids, Boolean(args.includeWidget));
      }
      if (action === "apply") {
        const ops = Array.isArray(args.ops) ? (args.ops as CanvasOp[]) : [];
        const res = applyBatch(ctx.canvas, ops, {
          author: ctx.author,
          channel: "tool",
          defaultParent: ctx.defaultParent,
          journalFile: ctx.journalFile,
          seenBatches: ctx.seenBatches,
          onApplied: ctx.onApplied,
        });
        const detailLines = res.results
          .filter((r) => r.note || !r.ok)
          .map((r) => (r.ok ? `  #${r.index}: ${r.note}` : `  #${r.index} ERROR: ${r.error}`));
        return detailLines.length ? `${res.summary}\n${detailLines.join("\n")}` : res.summary;
      }
      if (action === "mount") {
        if (!ctx.mountToRam) return "[error] RAM mounting is not available in this context";
        const ids = Array.isArray(args.ids) ? args.ids.map(String).filter(Boolean) : [];
        if (!ids.length) return "[error] mount requires non-empty 'ids' array";
        const depth = typeof args.depth === "number" && Number.isInteger(args.depth) ? args.depth : 1;
        const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
        return ctx.mountToRam(ids, depth, title, Boolean(args.pinned));
      }
      if (action === "unmount") {
        if (!ctx.unmountFromRam) return "[error] RAM unmounting is not available in this context";
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!id) return "[error] unmount requires 'id'";
        return ctx.unmountFromRam(id);
      }
      if (action === "export") {
        const slug = typeof args.slug === "string" ? args.slug : undefined;
        const { mdPath, jsonPath } = exportCanvas(ctx.canvas, ctx.cwd, slug);
        return `exported canvas (rev=${ctx.canvas.rev}) to ${mdPath} and ${jsonPath}`;
      }
      return `[error] unknown canvas action '${action}'`;
    } catch (error) {
      return `[error] ${errorText(error)}`;
    }
  };
}
