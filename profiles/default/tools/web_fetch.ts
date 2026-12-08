/**
 * Fetch and archive a web page / paper / raw document into clean numbered text for verifiable citations.
 * Archives fetched text under .hollow/research-cache/ and supports exact quote verification.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SPEC = {
  name: "web_fetch",
  description:
    "Fetch an HTTP/HTTPS URL, extract clean readable text with line numbers, archive a local copy under " +
    ".hollow/research-cache/ for reproducibility, and optionally verify whether a quote appears verbatim. " +
    "Multiple web_fetch calls in one step run in parallel.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "HTTP or HTTPS URL to fetch." },
      offset: { type: "integer", description: "First line to show (1-based, default 1)." },
      limit: { type: "integer", description: "Max lines to return (default 220)." },
      verify_quote: {
        type: "string",
        description: "Optional quote to check verbatim (case/whitespace normalized) against the fetched page.",
      },
    },
    required: ["url"],
  },
};

const USER_AGENT = "hollow-research/0.2 (+https://github.com/hollow)";
const MAX_BYTES = 1_500_000;

function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.)/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80:")) return true;
  return false;
}

function htmlToText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, " ").trim() : "";
  const stripped = html
    .replace(/<(script|style|noscript|svg|nav|footer|aside)[^>]*>[\s\S]*?<\/\1>/gi, "\n")
    .replace(/<\/(p|div|section|article|h[1-6]|li|tr|blockquote|pre)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<h([1-6])[^>]*>/gi, (_m, lvl) => `\n${"#".repeat(Number(lvl))} `)
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
  const lines = stripped
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1].length > 0));
  return { title, text: lines.join("\n").trim() };
}

function verifyQuoteInLines(lines: string[], quote: string): string {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const needle = norm(quote);
  if (!needle) return "";
  const full = norm(lines.join(" "));
  if (!full.includes(needle)) {
    return `Quote verification: NOT FOUND verbatim in fetched text ("${quote.slice(0, 80)}")`;
  }
  const hitLines: number[] = [];
  const words = needle.split(" ").slice(0, 5).join(" ");
  lines.forEach((line, idx) => {
    if (norm(line).includes(words)) hitLines.push(idx + 1);
  });
  return `Quote verification: VERIFIED verbatim${hitLines.length ? ` (around line ${hitLines.slice(0, 3).join(", ")})` : ""}`;
}

export async function run(
  args: { url: string; offset?: number; limit?: number; verify_quote?: string },
  ctx: { cwd: string; signal?: AbortSignal; timeout: number; log(text: string): void },
): Promise<string> {
  const rawUrl = String(args.url ?? "").trim();
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return `[error] invalid URL: ${rawUrl}`;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `[error] only http:// and https:// URLs are allowed`;
  }
  if (isBlockedHost(parsed.hostname)) {
    return `[error] refusing to fetch private/local host '${parsed.hostname}'`;
  }

  const timer = AbortSignal.timeout(Math.min(25_000, Math.max(5_000, (ctx.timeout || 25) * 1000)));
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timer]) : timer;

  ctx.log(`fetching ${parsed.href}`);
  const res = await fetch(parsed.href, {
    headers: { "User-Agent": USER_AGENT, Accept: "text/html, text/plain, application/json, application/xml;q=0.9" },
    redirect: "follow",
    signal,
  });
  if (!res.ok) return `[error] HTTP ${res.status} ${res.statusText} fetching ${parsed.href}`;

  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const buf = Buffer.from(await res.arrayBuffer());
  const rawText = buf.subarray(0, MAX_BYTES).toString("utf8");

  let title = parsed.hostname + parsed.pathname;
  let cleanText = rawText;
  if (contentType.includes("html") || /<!doctype html|<html\b/i.test(rawText.slice(0, 400))) {
    const parsedHtml = htmlToText(rawText);
    if (parsedHtml.title) title = parsedHtml.title;
    cleanText = parsedHtml.text;
  } else if (contentType.includes("json")) {
    try {
      cleanText = JSON.stringify(JSON.parse(rawText), null, 2);
    } catch {
      cleanText = rawText;
    }
  }

  // Archive locally for reproducible citation & zero-network re-reads
  const hash = crypto.createHash("sha256").update(parsed.href).digest("hex").slice(0, 12);
  let archiveNote = "";
  try {
    const dir = path.join(ctx.cwd, ".hollow", "research-cache");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${hash}.txt`);
    const header = `URL: ${res.url || parsed.href}\nTitle: ${title}\nFetched: ${new Date().toISOString()}\n---\n`;
    fs.writeFileSync(file, header + cleanText + "\n", { mode: 0o600 });
    archiveNote = ` · archived: .hollow/research-cache/${hash}.txt`;
  } catch {
    // non-fatal
  }

  const lines = cleanText.split("\n");
  const start = Math.max(1, Math.floor(args.offset ?? 1));
  const limit = Math.max(1, Math.min(600, Math.floor(args.limit ?? 220)));
  const shown = lines.slice(start - 1, start - 1 + limit).map((line, i) => `${String(start + i).padStart(5)}\t${line.slice(0, 1200)}`);
  const end = start - 1 + shown.length;
  const more = end < lines.length ? `\n[lines ${start}-${end} of ${lines.length}; call web_fetch with offset=${end + 1} or read the archived file]` : "";
  const quoteLine = args.verify_quote ? `\n${verifyQuoteInLines(lines, args.verify_quote)}` : "";

  return `Title: ${title}\nURL: ${res.url || parsed.href} (${lines.length} lines${archiveNote})${quoteLine}\n\n${shown.join("\n")}${more}`;
}
