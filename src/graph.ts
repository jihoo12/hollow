/**
 * Architecture DAG incremental build engine (.hollow/graph.json).
 *
 * Models a codebase as a directed acyclic graph of modules with explicit file ownership (`owns`),
 * compact upstream contracts (`contract` + `interface_files`), and deterministic verification
 * commands (`verify`). Unchanged nodes are skipped via SHA-256 content hashing (0 tokens); dirty
 * nodes rebuild in isolated small contexts with ownership guards, parallel disjoint waves,
 * downstream invalidation, and upstream contract escalation.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isInterrupt, throwIfAborted } from "./abort.ts";
import { isNotFound, readJson, utcNow, withFileLock, writeJson } from "./storage.ts";
import { runBash } from "./tools.ts";
import type { Handler, Handlers, ToolArgs, ToolSpec } from "./types.ts";
import { errorText, isRecord } from "./types.ts";

export const GRAPH_FILE = ".hollow/graph.json";
export const NODE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SKIP_DIRS = new Set([".git", "node_modules", ".hollow", "dist", "build", "target", "__pycache__", ".next", ".venv", "venv"]);
const MAX_HASH_FILES = 10_000;
const MAX_HASH_FILE_BYTES = 4 * 1024 * 1024;
const VERIFY_TIMEOUT_SEC = 120;

export type NodeStatus = "pending" | "building" | "verifying" | "green" | "stale" | "failed" | "escalated";

export interface NodeBuildStats {
  steps: number;
  tool_calls: number;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  seconds: number;
}

export interface Escalation {
  id: string;
  from: string;
  to: string;
  reason: string;
  created_at: string;
  status: "open" | "resolved";
  resolution?: string;
}

export interface GraphNode {
  id: string;
  title: string;
  description: string;
  deps: string[];
  owns: string[];
  interface_files?: string[];
  contract: string;
  verify: string;
  model?: string | null;
  effort?: string | null;
  agent?: "hollow" | "claude" | "agy";
  status: NodeStatus;
  inputs_hash: string | null;
  contract_hash: string | null;
  last_verify?: string;
  last_summary?: string;
  last_error?: string;
  last_built_at?: string;
  last_stats?: NodeBuildStats;
}

export interface Graph {
  version: 1;
  name: string;
  goal: string;
  updated_at: string;
  nodes: GraphNode[];
  escalations: Escalation[];
}

export interface NodeInput {
  id: string;
  title?: string;
  description: string;
  deps?: string[];
  owns: string[];
  interface_files?: string[];
  contract: string;
  verify?: string;
  model?: string | null;
  effort?: string | null;
  agent?: "hollow" | "claude" | "agy";
}

export interface GraphEvent {
  kind: "state" | "node_start" | "node_verify" | "node_done" | "node_escalated" | "node_cached";
  node?: string;
  status?: NodeStatus;
  detail?: string;
}

// ---- path & ownership matching ------------------------------------------------------------------

function normPosix(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** Validate that a relative pattern does not escape cwd. */
export function validateOwnedPattern(pattern: string): string {
  const cleaned = normPosix(pattern.trim());
  if (!cleaned) throw new Error("owns pattern must not be empty");
  if (path.isAbsolute(cleaned) || cleaned.startsWith("/") || cleaned === ".." || cleaned.startsWith("../") || cleaned.includes("/../")) {
    throw new Error(`owns pattern '${pattern}' must stay inside the workspace`);
  }
  return cleaned;
}

function globToRegex(pattern: string): RegExp {
  const normalized = normPosix(pattern);
  const body = normalized.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (token) => {
    if (token === "**/") return "(?:.*/)?";
    if (token === "**") return ".*";
    if (token === "*") return "[^/]*";
    if (token === "?") return "[^/]";
    return "\\" + token;
  });
  return new RegExp(`^${body}(?:/.*)?$`);
}

function matchesPattern(relPosix: string, pattern: string): boolean {
  const cleanRel = normPosix(relPosix);
  const cleanPat = normPosix(pattern);
  if (cleanPat === "." || cleanPat === "**") return true;
  if (!/[*?]/.test(cleanPat)) {
    return cleanRel === cleanPat || cleanRel.startsWith(cleanPat + "/");
  }
  return globToRegex(cleanPat).test(cleanRel);
}

/** Resolve candidate path against cwd and verify it stays inside cwd (resolving symlinks on existing ancestors). */
export function workspaceRelative(filePath: string, cwd: string): string | null {
  const root = fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd);
  const resolved = path.resolve(root, filePath);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return rel === "" ? "." : null;
  }
  // Walk up to the deepest existing ancestor to verify symlinks don't escape root.
  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    try {
      const realProbe = fs.realpathSync(probe);
      const realRel = path.relative(root, realProbe);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) return null;
    } catch {
      return null;
    }
  }
  return normPosix(rel);
}

/** True if filePath is inside cwd and matched by at least one pattern in owns. */
export function pathOwnedBy(filePath: string, owns: string[], cwd: string): boolean {
  const rel = workspaceRelative(filePath, cwd);
  if (rel === null) return false;
  return owns.some((pattern) => matchesPattern(rel, pattern));
}

/** Static directory prefix before any wildcard, used for conservative overlap checks during parallel waves. */
function staticPrefix(pattern: string): string {
  const clean = normPosix(pattern);
  if (clean === "." || clean === "**") return "";
  const idx = clean.search(/[*?]/);
  if (idx < 0) return clean;
  const before = clean.slice(0, idx);
  const slash = before.lastIndexOf("/");
  return slash >= 0 ? before.slice(0, slash) : "";
}

/** Conservative check: true if two owns lists could touch the same files. */
export function ownsOverlap(a: string[], b: string[]): boolean {
  for (const pa of a) {
    const preA = staticPrefix(pa);
    for (const pb of b) {
      const preB = staticPrefix(pb);
      if (!preA || !preB) return true;
      if (preA === preB || preA.startsWith(preB + "/") || preB.startsWith(preA + "/")) return true;
    }
  }
  return false;
}

// ---- hashing & staleness ------------------------------------------------------------------------

function walkWorkspaceFiles(cwd: string, explicitRoots: Set<string> = new Set()): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (out.length >= MAX_HASH_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (out.length >= MAX_HASH_FILES) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) && !(depth === 0 && explicitRoots.has(entry.name))) continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        out.push(normPosix(path.relative(cwd, path.join(dir, entry.name))));
      }
    }
  };
  walk(cwd, 0);
  return out;
}

function explicitOwnedRoots(graph: Graph): Set<string> {
  const roots = new Set<string>();
  for (const node of graph.nodes) {
    for (const pat of node.owns) {
      const seg = normPosix(pat).split("/")[0];
      if (seg && !/[*?]/.test(seg)) roots.add(seg);
    }
  }
  return roots;
}

function hashFileContent(absPath: string): string {
  try {
    const stat = fs.lstatSync(absPath);
    if (!stat.isFile()) return "<non-file>";
    if (stat.size > MAX_HASH_FILE_BYTES) return `<large:${stat.size}:${stat.mtimeMs}>`;
    return crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
  } catch {
    return "<missing>";
  }
}

/** Hash of a node's public surface (contract text + interface_files). Changes invalidate downstream nodes. */
export function computeContractHash(node: GraphNode, cwd: string): string {
  const h = crypto.createHash("sha256");
  h.update("contract:v1\n");
  h.update(node.contract);
  h.update("\0");
  const files = [...(node.interface_files ?? [])].map(normPosix).sort();
  for (const rel of files) {
    h.update(rel);
    h.update("\0");
    const safeRel = workspaceRelative(rel, cwd);
    h.update(safeRel ? hashFileContent(path.resolve(cwd, safeRel)) : "<invalid>");
    h.update("\0");
  }
  return h.digest("hex").slice(0, 16);
}

/** Hash of everything that determines whether a node needs rebuilding (upstream contracts + own spec + owned files). */
export function computeInputsHash(
  node: GraphNode,
  upstreamContractHashes: Map<string, string>,
  allFiles: string[],
  cwd: string,
): string {
  const h = crypto.createHash("sha256");
  h.update("inputs:v1\n");
  h.update(node.description + "\0" + node.contract + "\0" + node.verify + "\0");
  for (const dep of [...node.deps].sort()) {
    h.update(`dep:${dep}=${upstreamContractHashes.get(dep) ?? "<missing>"}\0`);
  }
  for (const pat of [...node.owns].map(normPosix).sort()) {
    h.update(`own:${pat}\0`);
  }
  const owned = allFiles.filter((rel) => node.owns.some((pat) => matchesPattern(rel, pat))).sort();
  for (const rel of owned) {
    h.update(`file:${rel}=${hashFileContent(path.join(cwd, rel))}\0`);
  }
  return h.digest("hex").slice(0, 16);
}

// ---- DAG validation & topology ------------------------------------------------------------------

export function nodeMap(graph: Graph): Map<string, GraphNode> {
  return new Map(graph.nodes.map((node) => [node.id, node]));
}

/** Validate node IDs, dependency links, owns patterns, and acyclicity. Returns topological order. */
export function validateGraph(graph: Graph): GraphNode[] {
  const byId = new Map<string, GraphNode>();
  for (const node of graph.nodes) {
    if (!NODE_ID_RE.test(node.id)) {
      throw new Error(`Invalid node id '${node.id}' (use lowercase letters, digits, '-' or '_').`);
    }
    if (byId.has(node.id)) throw new Error(`Duplicate node id '${node.id}'.`);
    if (!node.owns.length) throw new Error(`Node '${node.id}' must declare at least one 'owns' path/glob.`);
    for (const pat of node.owns) validateOwnedPattern(pat);
    byId.set(node.id, node);
  }
  for (const node of graph.nodes) {
    for (const dep of node.deps) {
      if (dep === node.id) throw new Error(`Node '${node.id}' cannot depend on itself.`);
      if (!byId.has(dep)) throw new Error(`Node '${node.id}' depends on unknown node '${dep}'.`);
    }
  }
  // Kahn's topological sort
  const indeg = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const node of graph.nodes) {
    indeg.set(node.id, node.deps.length);
    children.set(node.id, []);
  }
  for (const node of graph.nodes) {
    for (const dep of node.deps) children.get(dep)!.push(node.id);
  }
  const queue = graph.nodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
  const ordered: GraphNode[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    ordered.push(byId.get(id)!);
    for (const child of children.get(id)!) {
      const next = indeg.get(child)! - 1;
      indeg.set(child, next);
      if (next === 0) queue.push(child);
    }
  }
  if (ordered.length !== graph.nodes.length) {
    const cycle = findCycle(graph);
    throw new Error(`Graph contains a dependency cycle: ${cycle.join(" -> ")}`);
  }
  return ordered;
}

function findCycle(graph: Graph): string[] {
  const byId = nodeMap(graph);
  const state = new Map<string, 0 | 1 | 2>(); // 0 unvisited, 1 visiting, 2 done
  const stack: string[] = [];
  const dfs = (id: string): string[] | null => {
    state.set(id, 1);
    stack.push(id);
    for (const dep of byId.get(id)?.deps ?? []) {
      const st = state.get(dep) ?? 0;
      if (st === 1) return [...stack.slice(stack.indexOf(dep)), dep];
      if (st === 0) {
        const hit = dfs(dep);
        if (hit) return hit;
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const node of graph.nodes) {
    if ((state.get(node.id) ?? 0) === 0) {
      const hit = dfs(node.id);
      if (hit) return hit;
    }
  }
  return ["(cycle)"];
}

/** Group nodes into topological waves (depth 0 = roots, depth k = max(depth(deps)) + 1). */
export function topoLevels(graph: Graph): GraphNode[][] {
  const ordered = validateGraph(graph);
  const depth = new Map<string, number>();
  const levels: GraphNode[][] = [];
  for (const node of ordered) {
    const d = node.deps.length ? Math.max(...node.deps.map((dep) => depth.get(dep)!)) + 1 : 0;
    depth.set(node.id, d);
    if (!levels[d]) levels[d] = [];
    levels[d].push(node);
  }
  return levels;
}

/** All transitive upstream dependencies of target (excluding target itself). */
export function ancestorsOf(graph: Graph, target: string): Set<string> {
  const byId = nodeMap(graph);
  const seen = new Set<string>();
  const walk = (id: string) => {
    for (const dep of byId.get(id)?.deps ?? []) {
      if (!seen.has(dep)) {
        seen.add(dep);
        walk(dep);
      }
    }
  };
  walk(target);
  return seen;
}

/** All transitive downstream dependents of target (excluding target itself). */
export function descendantsOf(graph: Graph, target: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const node of graph.nodes) {
    for (const dep of node.deps) {
      if (!children.has(dep)) children.set(dep, []);
      children.get(dep)!.push(node.id);
    }
  }
  const seen = new Set<string>();
  const walk = (id: string) => {
    for (const child of children.get(id) ?? []) {
      if (!seen.has(child)) {
        seen.add(child);
        walk(child);
      }
    }
  };
  walk(target);
  return seen;
}

// ---- persistence & state refresh ----------------------------------------------------------------

export function graphPath(cwd: string = process.cwd()): string {
  return path.join(cwd, GRAPH_FILE);
}

export function loadGraph(cwd: string = process.cwd()): Graph | null {
  const file = graphPath(cwd);
  let data: Record<string, unknown>;
  try {
    data = readJson(file);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  if (data.version !== 1 || !Array.isArray(data.nodes)) {
    throw new Error(`Invalid architecture graph in ${file}`);
  }
  const graph: Graph = {
    version: 1,
    name: typeof data.name === "string" ? data.name : path.basename(cwd),
    goal: typeof data.goal === "string" ? data.goal : "",
    updated_at: typeof data.updated_at === "string" ? data.updated_at : utcNow(),
    nodes: data.nodes as GraphNode[],
    escalations: Array.isArray(data.escalations) ? (data.escalations as Escalation[]) : [],
  };
  validateGraph(graph);
  return graph;
}

export async function saveGraph(graph: Graph, cwd: string = process.cwd()): Promise<void> {
  validateGraph(graph);
  graph.updated_at = utcNow();
  const file = graphPath(cwd);
  await withFileLock(file, () => {
    writeJson(file, graph);
  });
}

export function normalizeNode(input: NodeInput, existing?: GraphNode): GraphNode {
  const id = String(input.id ?? "").trim().toLowerCase();
  if (!NODE_ID_RE.test(id)) {
    throw new Error(`Invalid node id '${input.id}' (use lowercase letters, digits, '-' or '_').`);
  }
  const owns = (Array.isArray(input.owns) ? input.owns : []).map((p) => validateOwnedPattern(String(p)));
  if (!owns.length) throw new Error(`Node '${id}' must have at least one 'owns' path/glob.`);
  const deps = [...new Set((Array.isArray(input.deps) ? input.deps : []).map((d) => String(d).trim().toLowerCase()).filter(Boolean))];
  const interfaceFiles = Array.isArray(input.interface_files)
    ? [...new Set(input.interface_files.map((f) => validateOwnedPattern(String(f))))]
    : existing?.interface_files;
  const agent = input.agent === "claude" || input.agent === "agy" || input.agent === "hollow" ? input.agent : existing?.agent;
  return {
    id,
    title: (input.title ?? existing?.title ?? id).trim() || id,
    description: String(input.description ?? existing?.description ?? "").trim(),
    deps,
    owns,
    ...(interfaceFiles?.length ? { interface_files: interfaceFiles } : {}),
    contract: String(input.contract ?? existing?.contract ?? "").trim(),
    verify: String(input.verify ?? existing?.verify ?? "").trim(),
    ...(input.model !== undefined ? { model: input.model } : existing?.model !== undefined ? { model: existing.model } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : existing?.effort !== undefined ? { effort: existing.effort } : {}),
    ...(agent ? { agent } : {}),
    status: existing ? existing.status : "pending",
    inputs_hash: existing ? existing.inputs_hash : null,
    contract_hash: existing ? existing.contract_hash : null,
    ...(existing?.last_verify !== undefined ? { last_verify: existing.last_verify } : {}),
    ...(existing?.last_summary !== undefined ? { last_summary: existing.last_summary } : {}),
    ...(existing?.last_error !== undefined ? { last_error: existing.last_error } : {}),
    ...(existing?.last_built_at !== undefined ? { last_built_at: existing.last_built_at } : {}),
    ...(existing?.last_stats !== undefined ? { last_stats: existing.last_stats } : {}),
  };
}

export function createGraph(name: string, goal: string, nodes: NodeInput[]): Graph {
  const graph: Graph = {
    version: 1,
    name: name.trim() || "project",
    goal: goal.trim(),
    updated_at: utcNow(),
    nodes: nodes.map((n) => normalizeNode(n)),
    escalations: [],
  };
  validateGraph(graph);
  return graph;
}

export interface RefreshSummary {
  contractHashes: Map<string, string>;
  inputsHashes: Map<string, string>;
  staleNodes: string[];
  greenNodes: string[];
}

/**
 * Recompute content hashes and refresh staleness statuses in topological order.
 * Green nodes whose inputs or upstream contracts changed automatically flip to "stale".
 */
export function refreshGraphState(graph: Graph, cwd: string = process.cwd()): RefreshSummary {
  const ordered = validateGraph(graph);
  const allFiles = walkWorkspaceFiles(cwd, explicitOwnedRoots(graph));
  const contractHashes = new Map<string, string>();
  const inputsHashes = new Map<string, string>();
  const openEscByFrom = new Set(graph.escalations.filter((e) => e.status === "open").map((e) => e.from));
  const openEscByTo = new Set(graph.escalations.filter((e) => e.status === "open").map((e) => e.to));
  const statusById = new Map<string, NodeStatus>();
  const staleNodes: string[] = [];
  const greenNodes: string[] = [];

  for (const node of ordered) {
    const cHash = computeContractHash(node, cwd);
    contractHashes.set(node.id, cHash);
    const iHash = computeInputsHash(node, contractHashes, allFiles, cwd);
    inputsHashes.set(node.id, iHash);

    if (node.status === "building" || node.status === "verifying") {
      statusById.set(node.id, node.status);
      continue;
    }

    const depsGreen = node.deps.every((dep) => statusById.get(dep) === "green");
    const hashMatches = node.inputs_hash !== null && node.inputs_hash === iHash;

    if (openEscByFrom.has(node.id)) {
      node.status = "escalated";
    } else if (openEscByTo.has(node.id)) {
      if (node.status === "green" || node.status === "stale") node.status = "stale";
    } else if (node.status === "green") {
      if (!depsGreen || !hashMatches) node.status = "stale";
    } else if (node.status === "stale") {
      if (depsGreen && hashMatches) node.status = "green";
    }

    statusById.set(node.id, node.status);
    if (node.status === "green") greenNodes.push(node.id);
    if (node.status === "stale") staleNodes.push(node.id);
  }

  return { contractHashes, inputsHashes, staleNodes, greenNodes };
}

// ---- deterministic 0-token verification ---------------------------------------------------------

const exitCodeOf = (output: string) => Number(/\[exit_code=(-?\d+)\]$/.exec(output)?.[1] ?? NaN);

export interface VerifyNodeResult {
  id: string;
  passed: boolean;
  output: string;
  contractChanged: boolean;
}

/** Run one node's deterministic verify command (0 LLM tokens) and update its cached hashes/status. */
export async function verifyNode(
  graph: Graph,
  nodeId: string,
  cwd: string = process.cwd(),
  options: { timeout?: number; confirm?: boolean; signal?: AbortSignal; onChange?: (graph: Graph, event?: GraphEvent) => void } = {},
): Promise<VerifyNodeResult> {
  const node = nodeMap(graph).get(nodeId);
  if (!node) throw new Error(`Unknown graph node '${nodeId}'.`);
  const prevContractHash = node.contract_hash;
  node.status = "verifying";
  options.onChange?.(graph, { kind: "node_verify", node: node.id, status: "verifying" });

  let output = "";
  let passed = true;
  if (node.verify.trim()) {
    if (options.confirm) {
      const { executeTool } = await import("./tools.ts");
      output = await executeTool("bash", JSON.stringify({ command: node.verify }), {
        timeout: options.timeout ?? VERIFY_TIMEOUT_SEC,
        confirm: true,
        signal: options.signal,
        cwd,
      });
      passed = output !== "[denied by user]" && exitCodeOf(output) === 0;
    } else {
      output = await runBash(node.verify, options.timeout ?? VERIFY_TIMEOUT_SEC, options.signal, cwd);
      passed = exitCodeOf(output) === 0;
    }
  } else {
    output = "(no verify command configured; marked verified)";
  }

  const allFiles = walkWorkspaceFiles(cwd, explicitOwnedRoots(graph));
  const contractHashes = new Map<string, string>();
  for (const n of validateGraph(graph)) contractHashes.set(n.id, computeContractHash(n, cwd));
  const newContractHash = contractHashes.get(node.id)!;
  const newInputsHash = computeInputsHash(node, contractHashes, allFiles, cwd);
  const contractChanged = prevContractHash !== null && prevContractHash !== newContractHash;

  node.last_verify = output.slice(-2000);
  if (passed) {
    node.contract_hash = newContractHash;
    node.inputs_hash = newInputsHash;
    node.last_error = undefined;
    node.status = "green";
  } else {
    node.status = "failed";
    node.last_error = output.slice(-1000);
  }
  refreshGraphState(graph, cwd);
  options.onChange?.(graph, {
    kind: "node_done",
    node: node.id,
    status: node.status,
    detail: passed ? "verified" : "verify failed",
  });
  return { id: node.id, passed, output, contractChanged };
}

/** Verify a specific node or every node in topological order (0 tokens). */
export async function verifyGraph(
  graph: Graph,
  cwd: string = process.cwd(),
  options: { target?: string | null; timeout?: number; confirm?: boolean; signal?: AbortSignal; onChange?: (graph: Graph, event?: GraphEvent) => void } = {},
): Promise<VerifyNodeResult[]> {
  const ordered = validateGraph(graph);
  const nodes = options.target ? ordered.filter((n) => n.id === options.target) : ordered;
  if (options.target && !nodes.length) throw new Error(`Unknown graph node '${options.target}'.`);
  const results: VerifyNodeResult[] = [];
  for (const node of nodes) {
    throwIfAborted(options.signal);
    results.push(await verifyNode(graph, node.id, cwd, options));
  }
  await saveGraph(graph, cwd);
  return results;
}

// ---- scoped ownership guard & escalation tool ---------------------------------------------------

export const ESCALATE_SPEC: ToolSpec = {
  type: "function",
  function: {
    name: "escalate",
    description:
      "Request an upstream contract/interface change when you cannot satisfy this node's contract within your " +
      "owned files. Never hack upstream files directly — call escalate(to, reason) and then stop cleanly.",
    parameters: {
      type: "object",
      properties: {
        to: { type: "string", description: "Upstream dependency node ID that must update its contract or interface." },
        reason: { type: "string", description: "Exact missing type/API/invariant and why this node needs it." },
      },
      required: ["to", "reason"],
    },
  },
};

export interface ScopedToolResult {
  handlers: Handlers;
  extraSpecs: ToolSpec[];
  getEscalation: () => { to: string; reason: string } | null;
}

/**
 * Wrap write/edit handlers so a node agent cannot modify files outside its `owns` patterns,
 * and attach the `escalate` tool for upward contract negotiation.
 */
export function makeScopedTools(
  baseHandlers: Handlers,
  graph: Graph,
  node: GraphNode,
  cwd: string,
): ScopedToolResult {
  const allowedTargets = ancestorsOf(graph, node.id);
  let escalation: { to: string; reason: string } | null = null;
  const wrapped: Handlers = { ...baseHandlers };

  const guardWrite = (toolName: string, original: Handler): Handler => {
    return (args, ctx) => {
      const targetPath = typeof args.path === "string" ? args.path : "";
      if (targetPath && !pathOwnedBy(targetPath, node.owns, ctx.cwd || cwd)) {
        const depsHint = node.deps.length
          ? ` Call escalate(to="${node.deps[0]}", reason="...") to request an upstream contract change.`
          : "";
        return (
          `[error] ${toolName} blocked: '${targetPath}' is outside node '${node.id}' ownership ` +
          `(owns: ${node.owns.join(", ")}).${depsHint}`
        );
      }
      return original(args, ctx);
    };
  };

  if (Object.hasOwn(wrapped, "write")) wrapped.write = guardWrite("write", wrapped.write);
  if (Object.hasOwn(wrapped, "edit")) wrapped.edit = guardWrite("edit", wrapped.edit);

  wrapped.escalate = (args: ToolArgs) => {
    const to = typeof args.to === "string" ? args.to.trim().toLowerCase() : "";
    const reason = typeof args.reason === "string" ? args.reason.trim() : "";
    if (!to) return "[error] 'to' must be an upstream node id";
    if (!reason) return "[error] 'reason' must explain what contract change is required";
    if (!allowedTargets.has(to)) {
      const list = [...allowedTargets].join(", ") || "none";
      return `[error] '${to}' is not an upstream dependency of '${node.id}' (valid upstream nodes: ${list})`;
    }
    escalation = { to, reason };
    return (
      `Escalation recorded: ${node.id} -> ${to}. ` +
      `Stop making further edits now and briefly summarize the blocker so the orchestrator can update '${to}'.`
    );
  };

  return {
    handlers: wrapped,
    extraSpecs: [ESCALATE_SPEC],
    getEscalation: () => escalation,
  };
}

/** Build the focused, minimal prompt for an isolated node execution (only direct upstream contracts + own spec). */
export function buildNodePrompt(
  graph: Graph,
  node: GraphNode,
  options: { instruction?: string; openEscalations?: Escalation[] } = {},
): string {
  const byId = nodeMap(graph);
  const sections: string[] = [
    `# Node: ${node.id} (${node.title})`,
    `Project: ${graph.name}`,
  ];
  if (graph.goal) sections.push(`Global Architecture Goal:\n${graph.goal}`);
  sections.push(
    `## Responsibility\n${node.description || "(implement this module according to its contract)"}`,
    `## Ownership Scope (ONLY modify files matching these paths)\n${node.owns.map((p) => `- ${p}`).join("\n")}`,
    `## Your Contract & Invariants\n${node.contract || "(none specified)"}`,
  );
  if (node.interface_files?.length) {
    sections.push(`## Your Public Interface Files\n${node.interface_files.map((f) => `- ${f}`).join("\n")}`);
  }
  if (node.deps.length) {
    const depBlocks = node.deps.map((depId) => {
      const dep = byId.get(depId);
      if (!dep) return `- ${depId}`;
      const ifaces = dep.interface_files?.length ? `\n  Interface files: ${dep.interface_files.join(", ")}` : "";
      return `### Upstream: ${dep.id} (${dep.title})${ifaces}\n${dep.contract || "(no contract text)"}`;
    });
    sections.push(`## Upstream Dependencies (READ-ONLY — do not edit)\n${depBlocks.join("\n\n")}`);
  }
  if (node.verify) {
    sections.push(`## Verification Command (must exit 0)\n\`\`\`bash\n${node.verify}\n\`\`\``);
  }
  if (options.openEscalations?.length) {
    const items = options.openEscalations.map((e) => `- From '${e.from}': ${e.reason}`).join("\n");
    sections.push(
      `## Open Downstream Contract Escalations (REQUIRED TO RESOLVE)\n` +
      `${items}\n\nUpdate your implementation and public interface/contract to satisfy these downstream needs while keeping your own verification green.`,
    );
  }
  if (options.instruction?.trim()) {
    sections.push(`## Requested Change for This Node\n${options.instruction.trim()}`);
  }
  if (node.status === "failed" && node.last_error) {
    sections.push(`## Previous Verification Failure\n\`\`\`\n${node.last_error}\n\`\`\``);
  }
  sections.push(
    `## Rules\n` +
    `- Only edit files inside your Ownership Scope. Do NOT edit upstream files.\n` +
    `- If an upstream interface/contract is genuinely missing something required for this node, call \`escalate(to="<upstream-id>", reason="...")\` and stop.\n` +
    `- Run the verification command before finishing and report a concise summary of what changed and any contract/interface notes.`,
  );
  return sections.join("\n\n");
}

// ---- incremental wave builder with contract escalation ------------------------------------------

export interface NodeExecutionContext {
  graph: Graph;
  node: GraphNode;
  prompt: string;
  cwd: string;
  signal?: AbortSignal;
}

export interface NodeExecutionResult {
  summary: string;
  escalated?: { to: string; reason: string } | null;
  stats?: NodeBuildStats;
  /** Optional updated contract text if the node updated its public contract. */
  updatedContract?: string;
}

export type NodeExecutor = (ctx: NodeExecutionContext) => Promise<NodeExecutionResult>;

export interface BuildGraphOptions {
  target?: string | null;
  instruction?: string;
  cascade?: boolean;
  force?: boolean;
  confirm?: boolean;
  concurrency?: number;
  maxEscalations?: number;
  verifyTimeout?: number;
  signal?: AbortSignal;
  onChange?: (graph: Graph, event?: GraphEvent) => void;
}

export interface BuildReport {
  built: string[];
  cached: string[];
  failed: string[];
  escalated: string[];
  resolvedEscalations: number;
  summary: string;
}

/** Partition ready nodes into non-overlapping batches up to maxConcurrency. */
function pickParallelBatch(ready: GraphNode[], maxConcurrency: number): GraphNode[] {
  const batch: GraphNode[] = [];
  for (const candidate of ready) {
    if (batch.length >= maxConcurrency) break;
    if (batch.every((picked) => !ownsOverlap(picked.owns, candidate.owns))) {
      batch.push(candidate);
    }
  }
  return batch;
}

/**
 * Incrementally build the architecture DAG:
 * - Skips green nodes whose inputs_hash matches disk + upstream contracts (0 tokens)
 * - Runs disjoint ready nodes in parallel waves
 * - Verifies each built node deterministically (0 tokens)
 * - Propagates staleness downstream when contracts/interfaces change
 * - Automatically negotiates upstream contract escalations up to maxEscalations
 */
export async function buildGraph(
  graph: Graph,
  cwd: string,
  executeNode: NodeExecutor,
  options: BuildGraphOptions = {},
): Promise<BuildReport> {
  const byId = nodeMap(graph);
  const target = options.target?.trim().toLowerCase() || null;
  if (target && !byId.has(target)) throw new Error(`Unknown graph node '${target}'.`);

  const concurrency = options.confirm ? 1 : Math.max(1, options.concurrency ?? 2);
  const maxEscalations = Math.max(0, options.maxEscalations ?? 2);
  const maxNodeAttempts = 1 + maxEscalations;
  const cascade = options.cascade ?? Boolean(target);

  refreshGraphState(graph, cwd);

  // Determine initial active node set.
  const active = new Set<string>();
  const forced = new Set<string>();
  if (target) {
    for (const anc of ancestorsOf(graph, target)) active.add(anc);
    active.add(target);
    if (options.force || options.instruction?.trim()) forced.add(target);
    if (cascade) {
      for (const desc of descendantsOf(graph, target)) {
        active.add(desc);
        // Include any non-green prerequisites of cascaded descendants so cascades don't silently stall.
        for (const depAnc of ancestorsOf(graph, desc)) active.add(depAnc);
      }
    }
  } else {
    for (const node of graph.nodes) {
      active.add(node.id);
      if (options.force) forced.add(node.id);
    }
  }

  const built: string[] = [];
  const builtSet = new Set<string>();
  const attempts = new Map<string, number>();
  const cached: string[] = [];
  const failed = new Set<string>();
  const escalated = new Set<string>();
  const cachedChecked = new Set<string>();
  let escalationCount = 0;
  let resolvedEscalations = 0;
  let targetInstruction = options.instruction?.trim() || "";

  // Check cache hits for nodes that were already green (and not rebuilt in this run or forced).
  const recordCacheHits = () => {
    for (const id of active) {
      if (cachedChecked.has(id) || forced.has(id) || builtSet.has(id)) continue;
      const n = byId.get(id)!;
      if (n.status === "green") {
        cachedChecked.add(id);
        cached.push(id);
        options.onChange?.(graph, { kind: "node_cached", node: id, status: "green", detail: "cache hit (0 tokens)" });
      }
    }
  };

  for (;;) {
    throwIfAborted(options.signal);
    refreshGraphState(graph, cwd);
    recordCacheHits();

    const ordered = validateGraph(graph);
    const ready = ordered.filter((node) => {
      if (!active.has(node.id)) return false;
      if (failed.has(node.id) || escalated.has(node.id)) return false;
      if ((attempts.get(node.id) ?? 0) >= maxNodeAttempts) return false;
      const needsWork = forced.has(node.id) || node.status !== "green";
      if (!needsWork) return false;
      return node.deps.every((dep) => byId.get(dep)!.status === "green" && !forced.has(dep));
    });

    if (!ready.length) break;

    const batch = pickParallelBatch(ready, concurrency);
    let escalatedUpstream = false;

    const runOne = async (node: GraphNode) => {
      attempts.set(node.id, (attempts.get(node.id) ?? 0) + 1);
      const openEsc = graph.escalations.filter((e) => e.status === "open" && e.to === node.id);
      const instr = node.id === target ? targetInstruction : undefined;
      forced.delete(node.id);
      const prevContractHash = node.contract_hash;

      node.status = "building";
      node.last_error = undefined;
      options.onChange?.(graph, { kind: "node_start", node: node.id, status: "building" });
      await saveGraph(graph, cwd);

      const prompt = buildNodePrompt(graph, node, { instruction: instr, openEscalations: openEsc });
      let res: NodeExecutionResult;
      try {
        res = await executeNode({ graph, node, prompt, cwd, signal: options.signal });
      } catch (error) {
        if (isInterrupt(error)) {
          node.status = "failed";
          node.last_error = "interrupted";
          await saveGraph(graph, cwd);
          throw error;
        }
        node.status = "failed";
        node.last_error = errorText(error);
        failed.add(node.id);
        await saveGraph(graph, cwd);
        options.onChange?.(graph, { kind: "node_done", node: node.id, status: "failed", detail: node.last_error });
        return;
      }

      if (res.stats) node.last_stats = res.stats;
      node.last_summary = res.summary;
      node.last_built_at = utcNow();
      if (res.updatedContract?.trim()) node.contract = res.updatedContract.trim();

      // Handle upward contract escalation (preserve targetInstruction so target retries with it after upstream resolves)
      if (res.escalated) {
        const esc: Escalation = {
          id: `esc-${crypto.randomBytes(4).toString("hex")}`,
          from: node.id,
          to: res.escalated.to,
          reason: res.escalated.reason,
          created_at: utcNow(),
          status: "open",
        };
        graph.escalations.push(esc);
        node.status = "escalated";
        options.onChange?.(graph, {
          kind: "node_escalated",
          node: node.id,
          status: "escalated",
          detail: `-> ${esc.to}: ${esc.reason}`,
        });

        if (escalationCount < maxEscalations) {
          escalationCount++;
          const upstream = byId.get(esc.to)!;
          upstream.status = "stale";
          active.add(upstream.id);
          forced.add(upstream.id);
          cachedChecked.delete(upstream.id);
          for (const desc of descendantsOf(graph, upstream.id)) {
            if (active.has(desc)) cachedChecked.delete(desc);
          }
          escalatedUpstream = true;
        } else {
          escalated.add(node.id);
        }
        await saveGraph(graph, cwd);
        return;
      }

      // Clear targetInstruction only once target actually ran to completion without escalating
      if (node.id === target) targetInstruction = "";

      // Deterministic 0-token verification (respecting --confirm when enabled)
      const verified = await verifyNode(graph, node.id, cwd, {
        timeout: options.verifyTimeout,
        confirm: options.confirm,
        signal: options.signal,
        onChange: options.onChange,
      });

      if (verified.passed) {
        built.push(node.id);
        builtSet.add(node.id);
        cachedChecked.add(node.id);
        // Resolve open escalations targeted at this node and force the requester to rerun
        for (const esc of openEsc) {
          esc.status = "resolved";
          esc.resolution = res.summary.slice(0, 300) || `resolved in ${node.id}`;
          resolvedEscalations++;
          const requester = byId.get(esc.from);
          if (requester && requester.status === "escalated") {
            requester.status = "stale";
            escalated.delete(requester.id);
            cachedChecked.delete(requester.id);
            active.add(requester.id);
            forced.add(requester.id);
          }
        }
        // Propagate staleness to downstream dependents if contract or interface files changed
        const newContractHash = computeContractHash(node, cwd);
        if (prevContractHash !== null && prevContractHash !== newContractHash) {
          for (const desc of descendantsOf(graph, node.id)) {
            const dn = byId.get(desc)!;
            if (dn.status === "green") dn.status = "stale";
            cachedChecked.delete(desc);
            if (cascade) {
              active.add(desc);
              for (const depAnc of ancestorsOf(graph, desc)) active.add(depAnc);
            }
          }
        }
      } else {
        failed.add(node.id);
      }

      refreshGraphState(graph, cwd);
      await saveGraph(graph, cwd);
    };

    const settled = await Promise.allSettled(batch.map((node) => runOne(node)));
    for (let i = 0; i < settled.length; i++) {
      const outcome = settled[i];
      if (outcome.status === "rejected") {
        if (isInterrupt(outcome.reason)) throw outcome.reason;
        const node = batch[i];
        node.status = "failed";
        node.last_error = errorText(outcome.reason);
        failed.add(node.id);
      }
    }

    if (escalatedUpstream) continue;
  }

  // Re-evaluate final state and build concise report
  refreshGraphState(graph, cwd);
  await saveGraph(graph, cwd);
  options.onChange?.(graph, { kind: "state" });

  const parts = [
    `built: ${built.length ? built.join(", ") : "none"}`,
    `cached (0 tok): ${cached.length ? cached.join(", ") : "none"}`,
  ];
  if (failed.size) parts.push(`failed: ${[...failed].join(", ")}`);
  if (escalated.size) parts.push(`escalated: ${[...escalated].join(", ")}`);
  if (resolvedEscalations) parts.push(`resolved escalations: ${resolvedEscalations}`);

  return {
    built,
    cached,
    failed: [...failed],
    escalated: [...escalated],
    resolvedEscalations,
    summary: parts.join(" | "),
  };
}

// ---- formatting & agent tool spec ---------------------------------------------------------------

const STATUS_ICON: Record<NodeStatus, string> = {
  green: "●",
  stale: "◐",
  pending: "○",
  building: "◉",
  verifying: "◎",
  failed: "✖",
  escalated: "▲",
};

export function formatGraphStatus(graph: Graph | null, cwd?: string): string {
  if (!graph) {
    return "No architecture graph (.hollow/graph.json). Ask hollow to design one, or call graph(action='init').";
  }
  if (cwd) refreshGraphState(graph, cwd);
  const levels = topoLevels(graph);
  const counts = { green: 0, stale: 0, pending: 0, failed: 0, escalated: 0, other: 0 };
  for (const n of graph.nodes) {
    if (n.status in counts) counts[n.status as keyof typeof counts]++;
    else counts.other++;
  }
  const lines: string[] = [
    `Graph: ${graph.name} (${graph.nodes.length} nodes: ${counts.green} green, ${counts.stale} stale, ${counts.pending} pending, ${counts.failed} failed${counts.escalated ? `, ${counts.escalated} escalated` : ""})`,
  ];
  if (graph.goal) lines.push(`Goal: ${graph.goal}`);
  lines.push("");
  levels.forEach((wave, depth) => {
    lines.push(`Level ${depth}:`);
    for (const n of wave) {
      const deps = n.deps.length ? ` <- [${n.deps.join(", ")}]` : "";
      const owns = n.owns.join(", ");
      const route = [n.agent && n.agent !== "hollow" ? n.agent : "", n.effort ? `effort=${n.effort}` : ""].filter(Boolean).join(" ");
      const meta = route ? ` (${route})` : "";
      lines.push(`  ${STATUS_ICON[n.status]} ${n.id.padEnd(16)} ${n.status.padEnd(9)} ${n.title}${meta}${deps}  [owns: ${owns}]`);
    }
  });
  const openEsc = graph.escalations.filter((e) => e.status === "open");
  if (openEsc.length) {
    lines.push("", "Open Escalations:");
    for (const e of openEsc) lines.push(`  ▲ ${e.from} -> ${e.to}: ${e.reason}`);
  }
  return lines.join("\n");
}

export function formatNodeDetail(graph: Graph, nodeId: string, cwd?: string): string {
  if (cwd) refreshGraphState(graph, cwd);
  const node = nodeMap(graph).get(nodeId);
  if (!node) throw new Error(`Unknown graph node '${nodeId}'.`);
  const lines = [
    `Node: ${node.id} (${node.title})`,
    `Status: ${node.status}`,
    `Deps: ${node.deps.length ? node.deps.join(", ") : "(none)"}`,
    `Owns: ${node.owns.join(", ")}`,
    ...(node.interface_files?.length ? [`Interface files: ${node.interface_files.join(", ")}`] : []),
    `Verify: ${node.verify || "(none)"}`,
    ...(node.model || node.effort || node.agent ? [`Routing: agent=${node.agent ?? "hollow"} model=${node.model ?? "default"} effort=${node.effort ?? "default"}`] : []),
    `Hashes: inputs=${node.inputs_hash ?? "-"} contract=${node.contract_hash ?? "-"}`,
    "",
    "Description:",
    node.description || "(none)",
    "",
    "Contract:",
    node.contract || "(none)",
  ];
  if (node.last_summary) lines.push("", "Last Summary:", node.last_summary);
  if (node.last_error) lines.push("", "Last Error:", node.last_error);
  if (node.last_verify) lines.push("", "Last Verify Output:", node.last_verify);
  const openEsc = graph.escalations.filter((e) => e.status === "open" && (e.from === node.id || e.to === node.id));
  if (openEsc.length) {
    lines.push("", "Open Escalations:");
    for (const e of openEsc) lines.push(`- ${e.from} -> ${e.to}: ${e.reason}`);
  }
  return lines.join("\n");
}

export const GRAPH_SPEC: ToolSpec = {
  type: "function",
  function: {
    name: "graph",
    description:
      "Manage and incrementally build the project's Architecture DAG (.hollow/graph.json) — like Make/Bazel for AI engineering. " +
      "Decompose multi-module systems (compilers, OS kernels, engines, libraries) into nodes with strict file ownership (`owns`), " +
      "compact interface `contract`s, and deterministic `verify` commands. Unchanged green nodes are skipped at 0 tokens; dirty nodes " +
      "build in clean isolated contexts in parallel waves, verify deterministically, propagate staleness downstream, and negotiate " +
      "upstream contract escalations automatically.\n" +
      "Actions: status | inspect | init | upsert_node | remove_node | verify | build.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "inspect", "init", "upsert_node", "remove_node", "verify", "build"],
          description: "Graph operation to perform.",
        },
        name: { type: "string", description: "init: project/system name." },
        goal: { type: "string", description: "init: overall architecture goal and global invariants." },
        nodes: {
          type: "array",
          description: "init: full list of DAG nodes.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              description: { type: "string" },
              deps: { type: "array", items: { type: "string" } },
              owns: { type: "array", items: { type: "string" } },
              interface_files: { type: "array", items: { type: "string" } },
              contract: { type: "string" },
              verify: { type: "string" },
              model: { type: "string" },
              effort: { type: "string", enum: ["none", "low", "medium", "high", "xhigh", "max"] },
              agent: { type: "string", enum: ["hollow", "claude", "agy"] },
            },
            required: ["id", "description", "owns", "contract"],
          },
        },
        node: {
          type: "object",
          description: "upsert_node: node definition to add or update.",
        },
        id: { type: "string", description: "inspect / remove_node / verify / build: target node ID." },
        instruction: { type: "string", description: "build: focused change request for target node." },
        cascade: { type: "boolean", description: "build: also rebuild downstream nodes invalidated by target (default true when id is set)." },
        force: { type: "boolean", description: "build: rebuild even if node is currently green." },
        concurrency: { type: "integer", description: "build: max parallel disjoint nodes per wave (default 2)." },
      },
      required: ["action"],
    },
  },
};

export interface GraphToolRuntime {
  cwd: string;
  confirm?: boolean;
  signal?: AbortSignal;
  executeNode: NodeExecutor;
  onChange?: (graph: Graph, event?: GraphEvent) => void;
}

export function makeGraphHandler(runtime: GraphToolRuntime): Handler {
  return async (args: ToolArgs) => {
    const action = typeof args.action === "string" ? args.action : "";
    const cwd = runtime.cwd;
    try {
      if (action === "status") {
        const g = loadGraph(cwd);
        if (g) await saveGraph(g, cwd);
        return formatGraphStatus(g, cwd);
      }
      if (action === "inspect") {
        const g = loadGraph(cwd);
        if (!g) return "[error] no architecture graph exists yet (call graph(action='init') first)";
        const id = typeof args.id === "string" ? args.id.trim().toLowerCase() : "";
        if (!id) return "[error] 'id' is required for inspect";
        return formatNodeDetail(g, id, cwd);
      }
      if (action === "init") {
        if (!Array.isArray(args.nodes) || !args.nodes.length) {
          return "[error] 'nodes' must be a non-empty array";
        }
        const name = typeof args.name === "string" && args.name.trim() ? args.name : path.basename(cwd);
        const goal = typeof args.goal === "string" ? args.goal : "";
        const g = createGraph(name, goal, args.nodes as NodeInput[]);
        refreshGraphState(g, cwd);
        await saveGraph(g, cwd);
        runtime.onChange?.(g, { kind: "state" });
        return `Initialized architecture graph in ${GRAPH_FILE}.\n\n${formatGraphStatus(g, cwd)}`;
      }
      if (action === "upsert_node") {
        const g = loadGraph(cwd);
        if (!g) return "[error] no architecture graph exists yet (call graph(action='init') first)";
        if (!isRecord(args.node)) return "[error] 'node' must be an object";
        const input = args.node as unknown as NodeInput;
        const id = String(input.id ?? "").trim().toLowerCase();
        const existingIdx = g.nodes.findIndex((n) => n.id === id);
        const existing = existingIdx >= 0 ? g.nodes[existingIdx] : undefined;
        const updated = normalizeNode(input, existing);
        const nextNodes = [...g.nodes];
        if (existingIdx >= 0) nextNodes[existingIdx] = updated;
        else nextNodes.push(updated);
        const candidate: Graph = { ...g, nodes: nextNodes };
        validateGraph(candidate);
        g.nodes = nextNodes;
        refreshGraphState(g, cwd);
        await saveGraph(g, cwd);
        runtime.onChange?.(g, { kind: "state" });
        return `${existing ? "Updated" : "Added"} node '${updated.id}'.\n\n${formatGraphStatus(g, cwd)}`;
      }
      if (action === "remove_node") {
        const g = loadGraph(cwd);
        if (!g) return "[error] no architecture graph exists yet";
        const id = typeof args.id === "string" ? args.id.trim().toLowerCase() : "";
        if (!id) return "[error] 'id' is required for remove_node";
        if (!g.nodes.some((n) => n.id === id)) return `[error] unknown node '${id}'`;
        const dependents = g.nodes.filter((n) => n.deps.includes(id)).map((n) => n.id);
        if (dependents.length) {
          return `[error] cannot remove '${id}': depended on by ${dependents.join(", ")}`;
        }
        g.nodes = g.nodes.filter((n) => n.id !== id);
        g.escalations = g.escalations.filter((e) => e.from !== id && e.to !== id);
        refreshGraphState(g, cwd);
        await saveGraph(g, cwd);
        runtime.onChange?.(g, { kind: "state" });
        return `Removed node '${id}'.\n\n${formatGraphStatus(g, cwd)}`;
      }
      if (action === "verify") {
        const g = loadGraph(cwd);
        if (!g) return "[error] no architecture graph exists yet";
        const target = typeof args.id === "string" && args.id.trim() ? args.id.trim().toLowerCase() : null;
        const results = await verifyGraph(g, cwd, {
          target,
          confirm: runtime.confirm,
          signal: runtime.signal,
          onChange: runtime.onChange,
        });
        const lines = results.map((r) => `${r.passed ? "PASS" : "FAIL"}  ${r.id}${r.contractChanged ? " (contract changed -> downstream stale)" : ""}`);
        return `${lines.join("\n")}\n\n${formatGraphStatus(g, cwd)}`;
      }
      if (action === "build") {
        const g = loadGraph(cwd);
        if (!g) return "[error] no architecture graph exists yet";
        const target = typeof args.id === "string" && args.id.trim() ? args.id.trim().toLowerCase() : null;
        const report = await buildGraph(g, cwd, runtime.executeNode, {
          target,
          instruction: typeof args.instruction === "string" ? args.instruction : undefined,
          cascade: typeof args.cascade === "boolean" ? args.cascade : undefined,
          force: Boolean(args.force),
          confirm: runtime.confirm,
          concurrency: typeof args.concurrency === "number" ? args.concurrency : undefined,
          signal: runtime.signal,
          onChange: runtime.onChange,
        });
        return `Build complete: ${report.summary}\n\n${formatGraphStatus(g, cwd)}`;
      }
      return `[error] unknown graph action '${action}'`;
    } catch (error) {
      if (isInterrupt(error)) throw error;
      return `[error] ${errorText(error)}`;
    }
  };
}
