/** Zero-dependency multi-source research search tool (web, arXiv, Wikipedia, GitHub). */

export const SPEC = {
  name: "web_search",
  description:
    "Search external sources for research without external dependencies. Supports source='web' (DuckDuckGo), " +
    "'arxiv' (academic papers with authors/dates/abstracts), 'wikipedia' (encyclopedic concepts), and " +
    "'github' (open-source repositories). Multiple web_search calls in one step run in parallel.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search query string." },
      source: {
        type: "string",
        enum: ["web", "arxiv", "wikipedia", "github"],
        description: "Which source to search (default: 'web').",
      },
      limit: { type: "integer", description: "Max results to return (1..15, default 8)." },
    },
    required: ["query"],
  },
};

const USER_AGENT = "hollow-research/0.2 (+https://github.com/hollow)";

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function combineSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timer = AbortSignal.timeout(timeoutMs);
  return parent ? AbortSignal.any([parent, timer]) : timer;
}

async function searchDuckDuckGo(query: string, limit: number, signal: AbortSignal): Promise<string[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "text/html" },
    signal,
  });
  if (!res.ok) throw new Error(`DuckDuckGo HTTP ${res.status}`);
  const html = await res.text();
  const items: string[] = [];
  const blockRe = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<div[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/div>)?/g;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(html)) && items.length < limit) {
    let href = decodeEntities(match[1]);
    const uddg = /[?&]uddg=([^&]+)/.exec(href);
    if (uddg) {
      try {
        href = decodeURIComponent(uddg[1]);
      } catch {
        // keep original
      }
    }
    const title = decodeEntities(match[2]);
    const snippet = decodeEntities(match[3] || match[4] || "");
    if (!title || !href.startsWith("http")) continue;
    items.push(`${items.length + 1}. ${title}\n   URL: ${href}${snippet ? `\n   ${snippet}` : ""}`);
  }
  return items;
}

async function searchArxiv(query: string, limit: number, signal: AbortSignal): Promise<string[]> {
  const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}&start=0&max_results=${limit}`;
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT }, signal });
  if (!res.ok) throw new Error(`arXiv HTTP ${res.status}`);
  const xml = await res.text();
  const entries = xml.split("<entry>").slice(1, limit + 1);
  const items: string[] = [];
  for (const entry of entries) {
    const pick = (tag: string) => {
      const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`).exec(entry);
      return m ? decodeEntities(m[1]) : "";
    };
    const title = pick("title");
    const id = pick("id");
    const published = pick("published").slice(0, 10);
    const summary = pick("summary").slice(0, 320);
    const authors = [...entry.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/g)]
      .map((m) => decodeEntities(m[1]))
      .slice(0, 4)
      .join(", ");
    if (!title || !id) continue;
    items.push(
      `${items.length + 1}. ${title} (${published}${authors ? ` · ${authors}` : ""})\n   URL: ${id}\n   ${summary}${summary.length >= 320 ? "…" : ""}`,
    );
  }
  return items;
}

async function searchWikipedia(query: string, limit: number, signal: AbortSignal): Promise<string[]> {
  const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=${limit}&srsearch=${encodeURIComponent(query)}`;
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT }, signal });
  if (!res.ok) throw new Error(`Wikipedia HTTP ${res.status}`);
  const data = (await res.json()) as { query?: { search?: Array<{ title: string; snippet: string }> } };
  const rows = data.query?.search ?? [];
  return rows.map((row, idx) => {
    const pageUrl = `https://en.wikipedia.org/wiki/${encodeURIComponent(row.title.replace(/ /g, "_"))}`;
    return `${idx + 1}. ${row.title}\n   URL: ${pageUrl}\n   ${decodeEntities(row.snippet || "")}`;
  });
}

async function searchGithub(query: string, limit: number, signal: AbortSignal): Promise<string[]> {
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=${limit}`;
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/vnd.github+json" },
    signal,
  });
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
  const data = (await res.json()) as {
    items?: Array<{ full_name: string; html_url: string; description: string | null; stargazers_count: number; updated_at: string }>;
  };
  return (data.items ?? []).map((repo, idx) => {
    const desc = repo.description ? `\n   ${repo.description}` : "";
    return `${idx + 1}. ${repo.full_name} (★${repo.stargazers_count}, updated ${String(repo.updated_at).slice(0, 10)})\n   URL: ${repo.html_url}${desc}`;
  });
}

export async function run(
  args: { query: string; source?: "web" | "arxiv" | "wikipedia" | "github"; limit?: number },
  ctx: { signal?: AbortSignal; timeout: number; log(text: string): void },
): Promise<string> {
  const query = String(args.query ?? "").trim();
  if (!query) return "[error] 'query' must not be empty";
  const source = args.source ?? "web";
  const limit = Math.max(1, Math.min(15, Math.floor(args.limit ?? 8)));
  const signal = combineSignal(ctx.signal, Math.min(20_000, Math.max(5_000, (ctx.timeout || 20) * 1000)));

  ctx.log(`searching ${source}: ${query}`);
  let items: string[] = [];
  if (source === "arxiv") items = await searchArxiv(query, limit, signal);
  else if (source === "wikipedia") items = await searchWikipedia(query, limit, signal);
  else if (source === "github") items = await searchGithub(query, limit, signal);
  else {
    items = await searchDuckDuckGo(query, limit, signal);
    if (!items.length) {
      const wiki = await searchWikipedia(query, Math.min(limit, 5), signal).catch(() => []);
      if (wiki.length) {
        return `[web search returned no direct matches; Wikipedia fallback for "${query}"]\n\n${wiki.join("\n\n")}`;
      }
    }
  }
  if (!items.length) return `No ${source} results found for "${query}".`;
  return `Search (${source}) for "${query}" — ${items.length} result(s):\n\n${items.join("\n\n")}`;
}
