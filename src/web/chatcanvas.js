// Canvas view: the conversation itself on an infinite canvas. Each turn (your message, hollow's answer,
// its tool calls) is a block; a block's children are the turns that continued from it. Click a block to
// focus it, double-click it (or press Enter, or "Continue here") to make it the head: the next message
// continues from there and appears under it. Double-click empty space to start a new root conversation
// there. The model only ever sees the path to the head, so the other branches cost no tokens. Block
// positions are UI-only (/api/tree/pos).
//
// A block is shown in full (its messages) or as a card (prompt and reply previews). The active path is
// full and other branches are cards, unless the user folded one; "Compact" makes every block but the head
// a card. Zoomed out, every block shows its prompt in large type instead. Blocks are kept between renders
// and a block's messages are rendered again only when they changed.
//
// Keys (when the composer is not focused): arrows move between turns (↑ parent, ↓ child, ←/→ sibling
// branches), Enter continues from the focused turn, Space folds it, / searches, F fits, H goes to the head,
// C toggles compact, +/-/0 zoom.
//
// Uses the built-in page's renderer (renderMessages, ago) and hooks: index.html calls
// hollowChatCanvas.update(state) on every render and hollowChatCanvas.turnHost(event) on turn_start.
(() => {
  "use strict";

  const W = 560;
  const GAP_X = 56;
  const GAP_Y = 64;
  const FAR = 0.45; // below this zoom, blocks show their prompt in large type
  const MIN_K = 0.12;
  const MAX_K = 2;
  const VIEW_KEY = "hollow-view";
  const COMPACT_KEY = "hollow-canvas-compact";
  const FOLD_KEY = "hollow-canvas-fold:";
  // implicit feedback (src/feedback.ts): what the user did after the turn
  const LABELS = {
    accepted: { tone: "ok", text: "accepted", tip: "The user moved on, approved or committed the result" },
    corrected: { tone: "bad", text: "corrected", tip: "The user changed a file this turn wrote" },
    retried: { tone: "bad", text: "retried", tip: "The user edited the message and ran it again" },
    rejected: { tone: "bad", text: "rejected", tip: "The next message pushed back on this turn" },
    interrupted: { tone: "warn", text: "stopped", tip: "The user stopped this turn" },
  };

  const STYLE = `
html[data-view="canvas"] #chat-col > #scroll, html[data-view="canvas"] #jump { display: none !important; }
#cc { --k: 1; display: none; flex: 1; min-height: 0; position: relative; overflow: hidden; cursor: grab; touch-action: none;
  outline: none; background-color: var(--bg);
  background-image: radial-gradient(circle, color-mix(in srgb, var(--faint) 40%, transparent) 1px, transparent 1.3px); }
html[data-view="canvas"] #cc { display: block; }
#cc.panning { cursor: grabbing; }
.cc-layer { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.cc-edges { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
.cc-edges path { fill: none; stroke: var(--border-strong); stroke-width: 1.8; }
.cc-edges path.on { stroke: var(--accent); stroke-width: 2.6; }
.cc-edges path.ghost { stroke: var(--accent); stroke-dasharray: 5 6; opacity: .6; }
#cc.far .cc-edges path { stroke-width: calc(1.8px / var(--k)); }
#cc.far .cc-edges path.on { stroke-width: calc(3px / var(--k)); }

.cc-block { position: absolute; width: ${W}px; box-sizing: border-box; border-radius: 14px; cursor: default;
  background: var(--raised); border: 1.5px solid var(--border); box-shadow: 0 1px 3px rgba(0,0,0,.06);
  display: flex; flex-direction: column; transition: border-color .15s, box-shadow .15s, opacity .15s; }
.cc-block.off { opacity: .78; }
.cc-block.off:hover, .cc-block.off.focus { opacity: 1; }
.cc-block.on { border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); }
.cc-block.head { border-color: var(--accent); box-shadow: 0 0 0 4px var(--accent-soft), 0 8px 24px rgba(0,0,0,.12); }
.cc-block.focus { outline: 2px dashed color-mix(in srgb, var(--accent) 75%, var(--text)); outline-offset: 5px; }
.cc-block.dragging { box-shadow: 0 14px 34px rgba(0,0,0,.24); z-index: 3; }
.cc-block.pending { border-style: dashed; border-color: var(--accent); }
#cc.searching .cc-block:not(.hit) { opacity: .28; }
#cc.searching .cc-block.hit { border-color: var(--warn); }
.cc-head { display: flex; align-items: center; gap: 7px; padding: 7px 10px 6px 12px; cursor: grab; user-select: none;
  border-bottom: 1px solid var(--border); font: 600 11px/1.2 var(--mono); color: var(--faint); white-space: nowrap; }
.cc-block.card .cc-head { border-bottom-color: transparent; }
.cc-head .id { color: var(--muted); }
.cc-block.on .cc-head .id { color: var(--accent-text); }
.cc-tag { padding: 2px 7px; border-radius: 6px; background: var(--accent); color: #fff; font-size: 10px; letter-spacing: .04em; }
.cc-pill { padding: 1px 7px; border-radius: 99px; font: 600 10.5px/1.5 var(--sans); }
.cc-pill.ok { color: var(--ok); background: color-mix(in srgb, var(--ok) 13%, transparent); }
.cc-pill.bad { color: var(--bad); background: color-mix(in srgb, var(--bad) 13%, transparent); }
.cc-pill.warn { color: var(--warn); background: color-mix(in srgb, var(--warn) 14%, transparent); }
.cc-head .ctx { font-weight: 500; }
.cc-head .grow { flex: 1; }
.cc-head button { border: 1px solid var(--border); background: var(--panel); color: var(--muted); border-radius: 7px;
  padding: 3px 9px; font: 550 11.5px/1.2 var(--sans); cursor: pointer; }
.cc-head button:hover:not(:disabled) { color: var(--text); border-color: var(--accent); }
.cc-head button:disabled { opacity: .45; cursor: default; }
.cc-body { padding: 4px 16px 10px; max-height: 460px; overflow-y: auto; overscroll-behavior: contain; font-size: 14px; }
.cc-body .urow { margin: 12px 0 8px; }
.cc-body .user { max-width: 92%; }
.cc-card { display: none; padding: 2px 14px 12px; cursor: pointer; font-size: 13px; line-height: 1.45; }
.cc-block.card .cc-body { display: none; }
.cc-block.card .cc-card { display: block; }
.cc-card .q { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden;
  width: fit-content; max-width: 100%; box-sizing: border-box; padding: 5px 11px; border-radius: 12px; margin-bottom: 6px;
  background: var(--accent-soft); color: var(--text); }
.cc-card .a { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; color: var(--muted); }
.cc-card .a.none { font-style: italic; color: var(--faint); }
.cc-tile { display: none; position: absolute; inset: 0; z-index: 2; border-radius: 12px; box-sizing: border-box; overflow: hidden;
  padding: min(calc(8px / var(--k)), 12px) min(calc(12px / var(--k)), 18px); background: var(--raised); cursor: pointer;
  flex-direction: column; gap: 4px; }
#cc.far .cc-tile { display: flex; }
/* sized so a card (the shortest block) still shows its id and two lines of the prompt */
.cc-tile .t-id { font: 650 min(calc(10px / var(--k)), 22px)/1.2 var(--mono); color: var(--faint); display: flex; gap: .5em; align-items: center; }
.cc-block.on .cc-tile .t-id { color: var(--accent-text); }
.cc-tile .t-id .dot { width: .7em; height: .7em; border-radius: 50%; }
.cc-tile .t-id .dot.ok { background: var(--ok); } .cc-tile .t-id .dot.bad { background: var(--bad); } .cc-tile .t-id .dot.warn { background: var(--warn); }
.cc-tile .t-q { font: 550 min(calc(13px / var(--k)), 30px)/1.15 var(--sans); color: var(--text); overflow: hidden;
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 6; }
.cc-block.card .cc-tile .t-q { -webkit-line-clamp: 2; }
.cc-block.head .cc-tile { box-shadow: inset 0 0 0 calc(3px / var(--k)) var(--accent); }
.cc-ghost { position: absolute; width: ${W}px; height: 54px; box-sizing: border-box; border: 1.5px dashed var(--accent);
  border-radius: 14px; display: grid; place-items: center; color: var(--accent-text); font-size: 12.5px;
  background: color-mix(in srgb, var(--accent-soft) 50%, transparent); pointer-events: none; }
.cc-tools { position: absolute; top: 10px; right: 10px; left: 10px; display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 4px; z-index: 5; pointer-events: none; }
.cc-tools > * { pointer-events: auto; }
.cc-tools button, .cc-find { border: 1px solid var(--border); background: var(--raised); color: var(--muted); border-radius: 8px;
  padding: 5px 10px; font: 550 12px/1.2 var(--sans); cursor: pointer; box-shadow: 0 1px 3px rgba(0,0,0,.06); }
.cc-tools button:hover { color: var(--text); border-color: var(--border-strong); }
.cc-tools button.on { color: var(--accent-text); border-color: var(--accent); background: var(--accent-soft); }
.cc-tools .zoom { min-width: 52px; font-variant-numeric: tabular-nums; }
.cc-find { display: flex; align-items: center; gap: 6px; cursor: text; padding: 0 8px; margin-right: 6px; }
.cc-find input { border: 0; outline: 0; background: transparent; color: var(--text); font: 13px var(--sans); width: 150px; padding: 5px 0; }
.cc-find .n { font: 550 11px var(--mono); color: var(--faint); font-variant-numeric: tabular-nums; }
.cc-find:focus-within { border-color: var(--accent); }
.cc-mini { position: absolute; right: 10px; bottom: 10px; z-index: 5; border: 1px solid var(--border); border-radius: 10px;
  background: color-mix(in srgb, var(--raised) 88%, transparent); box-shadow: 0 1px 3px rgba(0,0,0,.08); cursor: pointer; }
.cc-mini[hidden] { display: none; }
.cc-empty { position: absolute; inset: 0; display: grid; place-items: center; text-align: center; color: var(--faint);
  font-size: 14px; pointer-events: none; padding: 24px; line-height: 1.6; }
.cc-empty b { display: block; color: var(--muted); font-size: 18px; margin-bottom: 6px; }
.cc-empty kbd { font: 600 11px var(--mono); border: 1px solid var(--border); border-radius: 4px; padding: 0 4px; }
#view-toggle { gap: 6px; }
`;

  const app = () => window.hollowApp;
  const col = document.getElementById("chat-col") || document.querySelector("main");
  const scroll = document.getElementById("scroll");
  if (!col || !scroll || typeof renderMessages !== "function") return;

  const style = document.createElement("style");
  style.textContent = STYLE;
  document.head.appendChild(style);

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const svgEl = (tag) => document.createElementNS("http://www.w3.org/2000/svg", tag);
  /** A reply's Markdown as one plain line for a card: no fences, emphasis, headings, list marks or link targets. */
  const plain = (text) => String(text || "")
    .replace(/```[^\n]*\n?([\s\S]*?)(```|$)/g, " $1 ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+[.)]|>)\s+/gm, "")
    .replace(/(\*\*|__|\*|~~|`)(\S(?:[\s\S]*?\S)?)\1/g, "$2")
    .replace(/(^|[^\w])_(\S(?:[\s\S]*?\S)?)_(?!\w)/g, "$1$2") // not inside snake_case
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const kfmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(Math.round(n)));
  const store = {
    get(key) { try { return localStorage.getItem(key); } catch { return null; } },
    set(key, value) { try { localStorage.setItem(key, value); } catch { /* ignore */ } },
  };

  // ---- DOM -----------------------------------------------------------------------------------------
  const root = el("div");
  root.id = "cc";
  root.tabIndex = -1; // takes keyboard focus when clicked, so the shortcuts work
  const layer = el("div", "cc-layer");
  const edges = svgEl("svg");
  edges.classList.add("cc-edges");
  layer.append(edges);
  const empty = el("div", "cc-empty");
  empty.innerHTML = "<div><b>Start anywhere</b>Type below, or double-click empty space to start a conversation there.<br>Double-click a block to continue from it: the reply appears under it.<br><kbd>←↑↓→</kbd> move · <kbd>Enter</kbd> continue here · <kbd>/</kbd> search · <kbd>F</kbd> fit</div>";
  const tools = el("div", "cc-tools");
  const find = el("label", "cc-find");
  find.title = "Search the turns (/). Enter: next match, Esc: clear";
  const findInput = el("input");
  findInput.type = "search";
  findInput.placeholder = "Search turns…";
  findInput.spellcheck = false;
  const findCount = el("span", "n");
  find.append(findInput, findCount);
  const mkBtn = (text, title, cls) => {
    const b = el("button", cls || null, text);
    b.type = "button";
    b.title = title;
    return b;
  };
  const compactBtn = mkBtn("Compact", "Show every turn but the head as a short card (C)");
  const tidyBtn = mkBtn("Tidy", "Forget dragged positions and lay the tree out again");
  const fitBtn = mkBtn("Fit", "Show every block (F)");
  const headBtn = mkBtn("Head", "Go to the block the next message continues from (H)");
  const zoomBtn = mkBtn("100%", "Reset zoom (0)", "zoom");
  tools.append(find, compactBtn, tidyBtn, fitBtn, headBtn, zoomBtn);
  const mini = el("canvas", "cc-mini");
  mini.title = "Click or drag to move around";
  root.append(layer, empty, tools, mini);
  scroll.before(root);

  // Header toggle between the canvas and the classic transcript.
  const toggle = el("button", "ghost");
  toggle.id = "view-toggle";
  const changes = document.getElementById("changes");
  if (changes) changes.before(toggle);
  else document.querySelector("main > header")?.append(toggle);

  let mode = store.get(VIEW_KEY) || "canvas";
  function setMode(next) {
    mode = next === "chat" ? "chat" : "canvas";
    document.documentElement.dataset.view = mode;
    toggle.textContent = mode === "canvas" ? "Chat view" : "Canvas view";
    toggle.title = mode === "canvas" ? "Show the conversation as a plain transcript" : "Show the conversation as blocks on a canvas";
    store.set(VIEW_KEY, mode);
    if (mode === "canvas") { draw(); if (!placed) focusHead(false); }
  }
  toggle.onclick = () => setMode(mode === "canvas" ? "chat" : "canvas");

  // ---- state ---------------------------------------------------------------------------------------
  let tree = { head: null, nodes: [] };
  let byId = new Map(); // id -> node
  let kids = new Map(); // parent id (null for roots) -> nodes, in creation order
  let sessionId = null;
  let placed = false; // the view was positioned for this session
  const view = { x: 0, y: 0, k: 1 };
  const pos = new Map(); // id -> {x, y, h}
  const blocks = new Map(); // id -> {el, head, body, card, tile, n, sig, rendered}
  let fold = {}; // id -> "full" | "card": the user's choice, per session
  let compact = store.get(COMPACT_KEY) === "1";
  let focusId = null;
  let rootSpot = null; // where a new root conversation goes (canvas coords), after a double-click
  let pending = null; // {el, body, x, y, parent, root, follow}
  let knownIds = new Set();
  const search = { q: "", hits: [], i: -1 };
  const pathTok = new Map(); // id -> estimated tokens of the path root..id

  const busy = () => Boolean(app()?.isBusy?.());

  function index() {
    byId = new Map(tree.nodes.map((n) => [n.id, n]));
    kids = new Map();
    for (const n of tree.nodes) {
      const p = n.parent && byId.has(n.parent) ? n.parent : null;
      if (!kids.has(p)) kids.set(p, []);
      kids.get(p).push(n);
    }
    pathTok.clear();
  }
  const parentOf = (n) => (n.parent && byId.has(n.parent) ? n.parent : null);

  /** Estimated tokens the model would see if the conversation continued from id (its path's messages). */
  function pathTokens(id) {
    if (pathTok.has(id)) return pathTok.get(id);
    const n = byId.get(id);
    const total = n ? (n.tokens || 0) + (parentOf(n) ? pathTokens(parentOf(n)) : 0) : 0;
    pathTok.set(id, total);
    return total;
  }

  function displayOf(n) {
    if (fold[n.id]) return fold[n.id];
    if (compact) return n.id === tree.head ? "full" : "card";
    return n.active ? "full" : "card";
  }
  function setFold(id, value) {
    const n = byId.get(id);
    if (!n) return;
    const auto = compact ? (n.id === tree.head ? "full" : "card") : n.active ? "full" : "card";
    if (value === auto) delete fold[id];
    else fold[id] = value;
    if (sessionId) store.set(FOLD_KEY + sessionId, JSON.stringify(fold));
  }

  // ---- layout --------------------------------------------------------------------------------------
  // A tidy top-down tree with measured heights. A block without a saved position follows its parent
  // when the parent was dragged; saved positions always win.
  function layout() {
    const base = new Map();
    let cursor = 0;
    const walk = (n, y) => {
      const h = blocks.get(n.id)?.el.offsetHeight || 120;
      const children = kids.get(n.id) || [];
      let x;
      if (!children.length) { x = cursor; cursor += W + GAP_X; }
      else {
        const xs = children.map((c) => walk(c, y + h + GAP_Y));
        x = (xs[0] + xs[xs.length - 1]) / 2;
      }
      base.set(n.id, { x, y, h });
      return x;
    };
    for (const top of kids.get(null) || []) walk(top, 0);
    pos.clear();
    const final = (n) => {
      if (pos.has(n.id)) return pos.get(n.id);
      const b = base.get(n.id);
      let p;
      const parent = parentOf(n);
      if (n.pos) p = { x: n.pos.x, y: n.pos.y, h: b.h };
      else if (parent && base.has(parent)) {
        const pp = final(byId.get(parent)), pb = base.get(parent);
        p = { x: b.x + (pp.x - pb.x), y: pp.y + pp.h + GAP_Y + (b.y - (pb.y + pb.h + GAP_Y)), h: b.h };
      } else p = { ...b };
      pos.set(n.id, p);
      return p;
    };
    for (const n of tree.nodes) final(n);
  }

  /** Right of the rightmost of these blocks, at the top of the highest. */
  function rightOf(ids) {
    const ps = ids.map((id) => pos.get(id)).filter(Boolean);
    if (!ps.length) return null;
    return { x: Math.max(...ps.map((s) => s.x)) + W + GAP_X, y: Math.min(...ps.map((s) => s.y)) };
  }

  /** Where the next turn appears: under the head, or at the double-clicked spot, or right of everything. */
  function nextSpot() {
    if (tree.head && pos.has(tree.head)) {
      const p = pos.get(tree.head);
      const spot = rightOf((kids.get(tree.head) || []).map((n) => n.id));
      return { ...(spot || { x: p.x, y: p.y + p.h + GAP_Y }), parent: tree.head };
    }
    if (rootSpot) return { ...rootSpot, parent: null };
    if (!pos.size) return { x: 0, y: 0, parent: null };
    const all = [...pos.values()];
    return { x: Math.max(...all.map((p) => p.x)) + W + GAP_X * 2, y: Math.min(...all.map((p) => p.y)), parent: null };
  }

  // ---- drawing -------------------------------------------------------------------------------------
  function edgePath(a, b) {
    const x1 = a.x + W / 2, y1 = a.y + a.h, x2 = b.x + W / 2, y2 = b.y;
    const dy = Math.max(32, Math.abs(y2 - y1) / 2);
    return `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`;
  }

  function drawEdges() {
    edges.replaceChildren();
    for (const n of tree.nodes) {
      const a = pos.get(parentOf(n)), b = pos.get(n.id);
      if (!a || !b) continue;
      const path = svgEl("path");
      path.setAttribute("d", edgePath(a, b));
      if (n.active) path.classList.add("on");
      edges.append(path);
    }
    const ghost = layer.querySelector(".cc-ghost");
    const target = pending || (ghost && { x: parseFloat(ghost.style.left), y: parseFloat(ghost.style.top), parent: ghost.dataset.parent || null });
    if (target?.parent && pos.get(target.parent)) {
      const path = svgEl("path");
      path.setAttribute("d", edgePath(pos.get(target.parent), { x: target.x, y: target.y, h: 0 }));
      path.classList.add(pending ? "on" : "ghost");
      edges.append(path);
    }
  }

  function placeAll() {
    for (const [id, rec] of blocks) {
      const p = pos.get(id);
      if (!p) continue;
      rec.el.style.left = `${p.x}px`;
      rec.el.style.top = `${p.y}px`;
    }
  }

  function makeBlock(n) {
    const block = el("div", "cc-block");
    block.dataset.id = n.id;
    const head = el("div", "cc-head");
    const body = el("div", "cc-body");
    const card = el("div", "cc-card");
    const tile = el("div", "cc-tile");
    block.append(head, body, card, tile);
    const rec = { el: block, head, body, card, tile, n, sig: null, rendered: null };
    bindDrag(rec);
    block.addEventListener("click", (e) => {
      if (rec.dragged) { rec.dragged = false; return; }
      if (e.target.closest("button, a, textarea, input, details, summary, iframe")) return;
      if (window.getSelection()?.toString()) return;
      setFocus(rec.n.id, false);
      // a card opens on click; zoomed out, a click brings the block close
      if (root.classList.contains("far")) zoomTo(rec.n.id);
    });
    card.addEventListener("click", (e) => {
      e.stopPropagation();
      setFocus(rec.n.id, false);
      setFold(rec.n.id, "full");
      refresh(rec);
      relayout();
    });
    block.addEventListener("dblclick", (e) => {
      if (e.target.closest("button, a, textarea, input, details, summary, iframe, pre, code")) return;
      e.stopPropagation();
      window.getSelection()?.removeAllRanges();
      if (rec.n.id !== tree.head) select(rec.n.id);
    });
    resizeWatch.observe(block);
    return rec;
  }

  /** Bring a block's state up to date; its messages are rendered only when shown in full and changed. */
  function refresh(rec) {
    const n = rec.n;
    const isHead = n.id === tree.head;
    const shown = displayOf(n);
    const cls = rec.el.classList;
    cls.toggle("on", n.active);
    cls.toggle("off", !n.active);
    cls.toggle("head", isHead);
    cls.toggle("card", shown === "card");
    cls.toggle("focus", n.id === focusId);
    cls.toggle("hit", search.hits.includes(n.id));

    const label = LABELS[n.label];
    const head = [el("span", "id", n.id)];
    if (isHead) head.push(el("span", "cc-tag", "HEAD"));
    if (label) {
      const pill = el("span", `cc-pill ${label.tone}`, label.text);
      pill.title = label.tip;
      head.push(pill);
    }
    if (n.tools) head.push(el("span", null, `${n.tools} tool${n.tools > 1 ? "s" : ""}`));
    head.push(el("span", "grow"));
    const ctx = el("span", "ctx", `~${kfmt(pathTokens(n.id))} tok`);
    ctx.title = `Continuing from ${n.id}, the model sees ~${pathTokens(n.id).toLocaleString()} tokens of conversation (estimate; the system prompt and Working Memory come on top)`;
    head.push(ctx);
    if (typeof ago === "function" && n.created_at) {
      const t = el("span", null, ago(n.created_at));
      t.title = new Date(n.created_at).toLocaleString();
      head.push(t);
    }
    const foldBtn = mkBtn(shown === "card" ? "Expand" : "Collapse", "Show the whole turn, or just a card (Space)");
    foldBtn.onclick = (e) => {
      e.stopPropagation();
      setFold(n.id, displayOf(n) === "card" ? "full" : "card");
      refresh(rec);
      relayout();
    };
    head.push(foldBtn);
    if (!isHead) {
      const go = mkBtn("Continue here", "Make this the head: your next message continues from this turn (Enter, or double-click)");
      go.disabled = busy();
      go.onclick = (e) => { e.stopPropagation(); select(n.id); };
      head.push(go);
    }
    rec.head.replaceChildren(...head);

    const sig = `${n.messages}:${n.tokens}:${n.prompt}`;
    if (sig !== rec.sig) {
      rec.sig = sig;
      const q = el("div", "q", n.prompt || "(no message)");
      const a = n.reply ? el("div", "a", plain(n.reply)) : el("div", "a none", n.tools ? `${n.tools} tool call${n.tools > 1 ? "s" : ""}, no text reply` : "No reply");
      rec.card.replaceChildren(q, a);
    }
    // the zoomed-out face: id, feedback dot and the prompt in large type
    const tileId = el("div", "t-id");
    if (label) tileId.append(el("span", `dot ${label.tone}`));
    tileId.append(el("span", null, n.id + (isHead ? " · HEAD" : "")));
    rec.tile.replaceChildren(tileId, el("div", "t-q", n.prompt || "(no message)"));
    if (shown === "full" && rec.rendered !== sig) {
      rec.rendered = sig;
      const scrollTop = rec.body.scrollTop;
      rec.body.replaceChildren();
      renderMessages(n.body || [], rec.body);
      rec.body.scrollTop = scrollTop;
    }
  }

  function draw() {
    if (mode !== "canvas") return;
    for (const [id, rec] of blocks) {
      if (byId.has(id)) continue;
      resizeWatch.unobserve(rec.el);
      rec.el.remove();
      blocks.delete(id);
    }
    for (const n of tree.nodes) {
      let rec = blocks.get(n.id);
      if (!rec) {
        rec = makeBlock(n);
        blocks.set(n.id, rec);
        layer.append(rec.el);
      }
      rec.n = n;
      refresh(rec);
    }
    if (pending && !pending.el.isConnected) layer.append(pending.el);
    empty.style.display = tree.nodes.length || pending ? "none" : "";
    root.classList.toggle("searching", Boolean(search.q));
    compactBtn.classList.toggle("on", compact);
    relayout();
  }

  function relayout() {
    layout();
    placeAll();
    layer.querySelector(".cc-ghost")?.remove();
    if (!pending && (tree.nodes.length || rootSpot)) {
      const spot = nextSpot();
      const ghost = el("div", "cc-ghost", busy() ? "…" : spot.parent ? `Your next message continues from ${spot.parent} and appears here` : "A new conversation starts here");
      ghost.style.left = `${spot.x}px`;
      ghost.style.top = `${spot.y}px`;
      if (spot.parent) ghost.dataset.parent = spot.parent;
      layer.append(ghost);
    }
    drawEdges();
    applyView();
  }

  // Rendered content can change height later (images, widgets, a fold): keep edges and children attached.
  let relayoutQueued = false;
  const resizeWatch = new ResizeObserver(() => {
    if (relayoutQueued || mode !== "canvas") return;
    relayoutQueued = true;
    requestAnimationFrame(() => {
      relayoutQueued = false;
      if (!dragging) relayout();
    });
  });

  // ---- view ----------------------------------------------------------------------------------------
  let miniQueued = false;
  function applyView() {
    layer.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
    const s = 24 * view.k;
    root.style.backgroundSize = `${s}px ${s}px`;
    root.style.backgroundPosition = `${view.x}px ${view.y}px`;
    root.style.setProperty("--k", String(view.k));
    root.classList.toggle("far", view.k < FAR);
    zoomBtn.textContent = `${Math.round(view.k * 100)}%`;
    if (!miniQueued) {
      miniQueued = true;
      requestAnimationFrame(() => { miniQueued = false; drawMini(); });
    }
  }

  function animateTo(tx, ty, tk = view.k) {
    const sx = view.x, sy = view.y, sk = view.k, t0 = performance.now();
    const step = (t) => {
      const f = Math.min(1, (t - t0) / 260), e = 1 - Math.pow(1 - f, 3);
      view.x = sx + (tx - sx) * e;
      view.y = sy + (ty - sy) * e;
      view.k = sk + (tk - sk) * e;
      applyView();
      if (f < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  /** Center a canvas point (top of a block) in the view. */
  function centerOn(x, y, smooth = true, k = view.k) {
    const vw = root.clientWidth, vh = root.clientHeight;
    if (!vw) return;
    const tx = vw / 2 - (x + W / 2) * k;
    const ty = Math.min(vh * 0.18, vh / 2) - y * k;
    if (!smooth) { view.x = tx; view.y = ty; view.k = k; return applyView(); }
    animateTo(tx, ty, k);
  }

  /** Bring a block into view: its top, or its end when it is taller than most of the view. */
  function showBlock(id, smooth = true, k = view.k) {
    const p = pos.get(id);
    if (!p) return;
    const vh = root.clientHeight;
    const y = p.h * k > vh * 0.6 ? p.y + p.h - (vh * 0.5) / k : p.y;
    centerOn(p.x, y, smooth, k);
  }

  /** Pan only if the block is out of view. */
  function ensureVisible(id) {
    const p = pos.get(id);
    if (!p) return;
    const vw = root.clientWidth, vh = root.clientHeight;
    const left = view.x + p.x * view.k, top = view.y + p.y * view.k;
    const right = left + W * view.k, bottom = top + Math.min(p.h, vh * 0.5 / view.k) * view.k;
    if (left < 0 || right > vw || top < 48 || bottom > vh) showBlock(id);
  }

  function zoomTo(id) { showBlock(id, true, 1); }

  function focusHead(smooth = true) {
    if (!root.clientWidth) return;
    placed = true;
    if (tree.head && pos.get(tree.head)) return showBlock(tree.head, smooth);
    if (pos.size) return fit();
    view.k = 1;
    centerOn(0, 0, false);
  }

  function bounds() {
    const all = [...pos.values()];
    if (pending) all.push({ x: pending.x, y: pending.y, h: pending.el.offsetHeight || 120 });
    if (!all.length) return null;
    return {
      minX: Math.min(...all.map((p) => p.x)), maxX: Math.max(...all.map((p) => p.x)) + W,
      minY: Math.min(...all.map((p) => p.y)), maxY: Math.max(...all.map((p) => p.y + p.h)),
    };
  }

  function fit() {
    const b = bounds();
    if (!b || !root.clientWidth) return;
    placed = true;
    const pad = 56;
    const k = Math.min(1, (root.clientWidth - pad * 2) / (b.maxX - b.minX), (root.clientHeight - pad * 2) / (b.maxY - b.minY));
    const tk = Math.max(MIN_K, k);
    animateTo((root.clientWidth - (b.maxX - b.minX) * tk) / 2 - b.minX * tk, pad - b.minY * tk, tk);
  }

  function zoomAt(k, mx = root.clientWidth / 2, my = root.clientHeight / 2) {
    k = Math.min(MAX_K, Math.max(MIN_K, k));
    view.x = mx - ((mx - view.x) * k) / view.k;
    view.y = my - ((my - view.y) * k) / view.k;
    view.k = k;
    applyView();
  }

  // ---- minimap -------------------------------------------------------------------------------------
  const MINI_W = 180, MINI_H = 120;
  let miniMap = null; // {s, ox, oy}: canvas coords -> minimap coords
  function drawMini() {
    const b = bounds();
    const many = tree.nodes.length > 1;
    mini.hidden = mode !== "canvas" || !b || !many;
    if (mini.hidden) return;
    const vw = root.clientWidth, vh = root.clientHeight;
    // the view's rectangle in canvas coords, so the map always shows where you are
    const v = { x: -view.x / view.k, y: -view.y / view.k, w: vw / view.k, h: vh / view.k };
    const minX = Math.min(b.minX, v.x), minY = Math.min(b.minY, v.y);
    const maxX = Math.max(b.maxX, v.x + v.w), maxY = Math.max(b.maxY, v.y + v.h);
    const pad = 6;
    const s = Math.min((MINI_W - pad * 2) / (maxX - minX), (MINI_H - pad * 2) / (maxY - minY));
    const ox = pad + (MINI_W - pad * 2 - (maxX - minX) * s) / 2 - minX * s;
    const oy = pad + (MINI_H - pad * 2 - (maxY - minY) * s) / 2 - minY * s;
    miniMap = { s, ox, oy };
    const dpr = window.devicePixelRatio || 1;
    if (mini.width !== MINI_W * dpr) {
      mini.width = MINI_W * dpr;
      mini.height = MINI_H * dpr;
      mini.style.width = `${MINI_W}px`;
      mini.style.height = `${MINI_H}px`;
    }
    const css = getComputedStyle(document.documentElement);
    const color = (name) => css.getPropertyValue(name).trim() || "#888";
    const ctx = mini.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, MINI_W, MINI_H);
    ctx.strokeStyle = color("--border-strong");
    ctx.lineWidth = 1;
    for (const n of tree.nodes) {
      const a = pos.get(parentOf(n)), c = pos.get(n.id);
      if (!a || !c) continue;
      ctx.beginPath();
      ctx.moveTo(ox + (a.x + W / 2) * s, oy + (a.y + a.h) * s);
      ctx.lineTo(ox + (c.x + W / 2) * s, oy + c.y * s);
      ctx.stroke();
    }
    for (const n of tree.nodes) {
      const p = pos.get(n.id);
      if (!p) continue;
      const tone = LABELS[n.label]?.tone;
      ctx.fillStyle = search.q && search.hits.includes(n.id) ? color("--warn")
        : n.id === tree.head ? color("--accent")
        : tone === "bad" ? color("--bad")
        : n.active ? color("--accent-2") : color("--border-strong");
      ctx.globalAlpha = search.q && !search.hits.includes(n.id) ? 0.3 : n.active ? 0.9 : 0.6;
      ctx.fillRect(ox + p.x * s, oy + p.y * s, Math.max(2, W * s), Math.max(2, p.h * s));
      if (n.id === focusId) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = color("--text");
        ctx.strokeRect(ox + p.x * s - 1.5, oy + p.y * s - 1.5, W * s + 3, p.h * s + 3);
        ctx.strokeStyle = color("--border-strong");
      }
    }
    if (pending) {
      ctx.globalAlpha = 0.9;
      ctx.fillStyle = color("--accent");
      ctx.fillRect(ox + pending.x * s, oy + pending.y * s, Math.max(2, W * s), Math.max(2, (pending.el.offsetHeight || 60) * s));
    }
    ctx.globalAlpha = 1;
    ctx.strokeStyle = color("--accent");
    ctx.lineWidth = 1.5;
    ctx.strokeRect(ox + v.x * s, oy + v.y * s, v.w * s, v.h * s);
  }

  mini.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    if (!miniMap) return;
    const map = miniMap; // the scale stays fixed while dragging
    mini.setPointerCapture(e.pointerId);
    const go = (ev) => {
      const r = mini.getBoundingClientRect();
      const cx = (ev.clientX - r.left - map.ox) / map.s, cy = (ev.clientY - r.top - map.oy) / map.s;
      view.x = root.clientWidth / 2 - cx * view.k;
      view.y = root.clientHeight / 2 - cy * view.k;
      if (pending) pending.follow = false;
      applyView();
    };
    go(e);
    const up = () => { mini.removeEventListener("pointermove", go); mini.removeEventListener("pointerup", up); };
    mini.addEventListener("pointermove", go);
    mini.addEventListener("pointerup", up);
  });

  // ---- focus and keyboard --------------------------------------------------------------------------
  function setFocus(id, reveal = true) {
    const prev = focusId;
    focusId = id && byId.has(id) ? id : null;
    for (const key of [prev, focusId]) {
      const rec = key && blocks.get(key);
      if (rec) rec.el.classList.toggle("focus", key === focusId);
    }
    if (focusId && reveal) ensureVisible(focusId);
    drawMini();
  }

  function siblingsOf(n) {
    return [...(kids.get(parentOf(n)) || [])].sort((a, b) => (pos.get(a.id)?.x ?? 0) - (pos.get(b.id)?.x ?? 0));
  }

  function move(dir) {
    const cur = byId.get(focusId) || byId.get(tree.head);
    if (!cur) {
      const first = tree.nodes[0];
      return first && setFocus(first.id);
    }
    if (!byId.get(focusId)) return setFocus(cur.id);
    let next = null;
    if (dir === "up") next = parentOf(cur) && byId.get(parentOf(cur));
    else if (dir === "down") {
      const children = kids.get(cur.id) || [];
      next = children.find((c) => c.active) || children[0];
    } else {
      const sibs = siblingsOf(cur);
      const i = sibs.findIndex((s) => s.id === cur.id);
      next = sibs[i + (dir === "left" ? -1 : 1)];
    }
    if (next) setFocus(next.id);
  }

  function toggleFold(id) {
    const n = byId.get(id);
    const rec = blocks.get(id);
    if (!n || !rec) return;
    setFold(id, displayOf(n) === "card" ? "full" : "card");
    refresh(rec);
    relayout();
  }

  function toggleCompact() {
    compact = !compact;
    store.set(COMPACT_KEY, compact ? "1" : "0");
    fold = {}; // a global switch starts from the default for every block
    if (sessionId) store.set(FOLD_KEY + sessionId, "{}");
    draw();
    if (focusId || tree.head) ensureVisible(focusId || tree.head);
  }

  document.addEventListener("keydown", (e) => {
    if (mode !== "canvas" || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    // only while the canvas has focus (after a click on it), never while typing
    if (!t || (t !== root && !root.contains(t))) return;
    if (t.closest?.("input, textarea, select, [contenteditable]") || t.isContentEditable) return;
    if (document.querySelector("dialog[open]")) return;
    const key = e.key;
    const act = {
      ArrowUp: () => move("up"),
      ArrowDown: () => move("down"),
      ArrowLeft: () => move("left"),
      ArrowRight: () => move("right"),
      Enter: () => { if (focusId && focusId !== tree.head) select(focusId); else document.getElementById("input")?.focus(); },
      " ": () => focusId && toggleFold(focusId),
      "/": () => { findInput.focus(); findInput.select(); },
      f: fit, F: fit,
      h: () => { focusHead(); setFocus(tree.head, false); }, H: () => { focusHead(); setFocus(tree.head, false); },
      c: toggleCompact, C: toggleCompact,
      "+": () => zoomAt(view.k * 1.25), "=": () => zoomAt(view.k * 1.25),
      "-": () => zoomAt(view.k / 1.25),
      0: () => zoomAt(1),
      Escape: () => { if (search.q) clearSearch(); else setFocus(null); },
    }[key];
    if (!act) return;
    e.preventDefault();
    act();
  });

  // ---- search --------------------------------------------------------------------------------------
  const textCache = new Map(); // id -> {sig, text}
  function searchText(n) {
    const sig = `${n.messages}:${n.tokens}`;
    const hit = textCache.get(n.id);
    if (hit?.sig === sig) return hit.text;
    const parts = [n.prompt, n.reply];
    for (const m of n.body || []) {
      if (typeof m.content === "string") parts.push(m.content);
      for (const call of m.tool_calls || []) parts.push(call.function?.name || "", call.function?.arguments || "");
    }
    const text = parts.join("\n").toLowerCase();
    textCache.set(n.id, { sig, text });
    return text;
  }

  function runSearch(keepIndex = false) {
    search.q = findInput.value.trim().toLowerCase();
    const prev = search.hits[search.i];
    search.hits = search.q ? tree.nodes.filter((n) => searchText(n).includes(search.q)).map((n) => n.id) : [];
    search.i = keepIndex && prev ? search.hits.indexOf(prev) : -1;
    findCount.textContent = search.q ? (search.hits.length ? `${search.i + 1 || "–"}/${search.hits.length}` : "0") : "";
    root.classList.toggle("searching", Boolean(search.q));
    for (const [id, rec] of blocks) rec.el.classList.toggle("hit", search.hits.includes(id));
    drawMini();
  }

  function nextHit(step = 1) {
    if (!search.hits.length) return;
    search.i = (search.i + step + search.hits.length) % search.hits.length;
    findCount.textContent = `${search.i + 1}/${search.hits.length}`;
    const id = search.hits[search.i];
    setFocus(id, false);
    showBlock(id);
  }

  function clearSearch() {
    findInput.value = "";
    runSearch();
  }

  findInput.addEventListener("input", () => runSearch());
  findInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); nextHit(e.shiftKey ? -1 : 1); }
    else if (e.key === "Escape") { e.preventDefault(); clearSearch(); root.focus({ preventScroll: true }); }
  });

  // ---- actions -------------------------------------------------------------------------------------
  async function select(id) {
    if (busy()) return app()?.toast?.("Wait for the current turn to finish.");
    rootSpot = null;
    try {
      focusId = id;
      app().setState(await app().api("/api/tree/checkout", { id }));
      if (id && pos.get(id)) showBlock(id);
      document.getElementById("input")?.focus();
    } catch (error) {
      app()?.toast?.(error.message || String(error));
    }
  }

  function savePositions(positions) {
    app()?.api("/api/tree/pos", { positions }).catch(() => {});
  }

  // ---- pointer: pan, zoom, drag --------------------------------------------------------------------
  let dragging = false;
  function bindDrag(rec) {
    for (const handle of [rec.head, rec.tile]) handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.target.closest("button")) return;
      e.stopPropagation();
      root.focus({ preventScroll: true });
      const n = rec.n;
      const start = { x: e.clientX, y: e.clientY };
      const origin = { ...pos.get(n.id) };
      let moved = false;
      handle.setPointerCapture(e.pointerId);
      const onMove = (ev) => {
        const dx = (ev.clientX - start.x) / view.k, dy = (ev.clientY - start.y) / view.k;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        moved = dragging = rec.dragged = true;
        rec.el.classList.add("dragging");
        n.pos = { x: Math.round(origin.x + dx), y: Math.round(origin.y + dy) };
        layout();
        placeAll();
        const ghost = layer.querySelector(".cc-ghost");
        if (ghost && ghost.dataset.parent) {
          const spot = nextSpot();
          ghost.style.left = `${spot.x}px`;
          ghost.style.top = `${spot.y}px`;
        }
        drawEdges();
        drawMini();
      };
      const up = () => {
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", up);
        rec.el.classList.remove("dragging");
        dragging = false;
        if (moved) savePositions({ [n.id]: n.pos });
        else if (handle === rec.head) setFocus(n.id, false);
        // a click (not a drag) still reaches the block: it focuses, and zoomed out brings the block close
        if (moved) setTimeout(() => { rec.dragged = false; }, 0);
      };
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", up);
    });
  }

  root.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".cc-block, .cc-tools, .cc-mini")) return;
    if (e.button !== 0 && e.button !== 1) return;
    root.focus({ preventScroll: true });
    const start = { x: e.clientX - view.x, y: e.clientY - view.y };
    root.classList.add("panning");
    root.setPointerCapture(e.pointerId);
    if (pending) pending.follow = false;
    const onMove = (ev) => { view.x = ev.clientX - start.x; view.y = ev.clientY - start.y; applyView(); };
    const up = () => {
      root.classList.remove("panning");
      root.removeEventListener("pointermove", onMove);
      root.removeEventListener("pointerup", up);
    };
    root.addEventListener("pointermove", onMove);
    root.addEventListener("pointerup", up);
  });

  root.addEventListener("dblclick", async (e) => {
    if (e.target.closest(".cc-block, .cc-tools, .cc-mini")) return;
    if (busy()) return;
    const rect = root.getBoundingClientRect();
    const spot = { x: Math.round((e.clientX - rect.left - view.x) / view.k - W / 2), y: Math.round((e.clientY - rect.top - view.y) / view.k - 20) };
    if (tree.head) {
      try { app().setState(await app().api("/api/tree/checkout", { id: null })); } catch (error) { return app()?.toast?.(error.message); }
    }
    rootSpot = spot;
    relayout();
    document.getElementById("input")?.focus();
  });

  root.addEventListener("wheel", (e) => {
    if (e.target.closest(".cc-tools")) return;
    const body = e.target.closest(".cc-body");
    if (body && !e.ctrlKey && !e.metaKey && !root.classList.contains("far") && body.scrollHeight > body.clientHeight) {
      const atTop = body.scrollTop <= 0 && e.deltaY < 0;
      const atEnd = body.scrollTop + body.clientHeight >= body.scrollHeight - 1 && e.deltaY > 0;
      if (!atTop && !atEnd) return; // let the block scroll its own content
    }
    e.preventDefault();
    if (pending) pending.follow = false;
    if (!e.ctrlKey && !e.metaKey) {
      view.x -= e.shiftKey ? e.deltaY : e.deltaX;
      view.y -= e.shiftKey ? 0 : e.deltaY;
      return applyView();
    }
    const rect = root.getBoundingClientRect();
    zoomAt(view.k * Math.exp(-e.deltaY * 0.01), e.clientX - rect.left, e.clientY - rect.top);
  }, { passive: false });

  zoomBtn.onclick = () => zoomAt(1);
  fitBtn.onclick = fit;
  headBtn.onclick = () => focusHead();
  compactBtn.onclick = toggleCompact;
  tidyBtn.onclick = () => {
    const positions = {};
    for (const n of tree.nodes) if (n.pos) { positions[n.id] = null; delete n.pos; }
    relayout();
    fit();
    if (Object.keys(positions).length) savePositions(positions);
  };
  new ResizeObserver(() => {
    if (mode !== "canvas") return;
    if (!placed) focusHead(false);
    else drawMini();
  }).observe(root);

  // ---- hooks from index.html -----------------------------------------------------------------------
  window.hollowChatCanvas = {
    /** turn_start: put the new turn in a block of its own, under the turn it continues from. */
    turnHost(event) {
      if (mode !== "canvas") return null;
      layer.querySelector(".cc-ghost")?.remove();
      let spot;
      if (event.from != null) {
        // an edit: the new turn is a sibling of the edited one, right of its other siblings
        const edited = tree.nodes.find((n) => n.index === event.from);
        const parent = edited ? parentOf(edited) : null;
        const right = edited && rightOf(siblingsOf(edited).map((n) => n.id));
        spot = right ? { ...right, parent } : nextSpot();
      } else spot = nextSpot();
      const block = el("div", "cc-block on head pending");
      const head = el("div", "cc-head");
      head.append(el("span", "id", "new"), el("span", "cc-tag", "LIVE"), el("span", "grow"));
      const body = el("div", "cc-body");
      block.append(head, body);
      block.style.left = `${spot.x}px`;
      block.style.top = `${spot.y}px`;
      for (const rec of blocks.values()) rec.el.classList.remove("head");
      layer.append(block);
      pending = { el: block, body, x: spot.x, y: spot.y, parent: spot.parent, root: spot.parent === null ? { x: spot.x, y: spot.y } : null, follow: true };
      empty.style.display = "none";
      drawEdges();
      centerOn(spot.x, spot.y, true, Math.max(view.k, 0.6));
      // follow the streamed answer inside the block, and keep the growing block in view until the user moves
      const mine = pending;
      new MutationObserver(() => {
        body.scrollTop = body.scrollHeight;
        if (pending !== mine || !mine.follow) return;
        const vh = root.clientHeight;
        const bottom = view.y + (mine.y + block.offsetHeight) * view.k;
        const top = view.y + mine.y * view.k;
        const over = bottom - (vh - 24);
        if (over > 0) {
          view.y -= Math.min(over, Math.max(0, top - 56));
          applyView();
        }
      }).observe(body, { childList: true, subtree: true, characterData: true });
      return body;
    },

    update(state) {
      const id = state?.session?.id ?? null;
      if (id !== sessionId) {
        sessionId = id;
        placed = false;
        rootSpot = null;
        focusId = null;
        knownIds = new Set((state?.tree?.nodes || []).map((n) => n.id));
        try { fold = JSON.parse(store.get(FOLD_KEY + id) || "{}") || {}; } catch { fold = {}; }
        textCache.clear();
      }
      tree = state?.tree || { head: null, nodes: [] };
      index();
      // a turn finished: a new root keeps the spot it was started at
      if (pending && !busy()) {
        const fresh = tree.nodes.filter((n) => !knownIds.has(n.id));
        const rootTurn = pending.root && fresh.find((n) => n.parent === null);
        if (rootTurn) {
          rootTurn.pos = { ...pending.root };
          savePositions({ [rootTurn.id]: rootTurn.pos });
        }
        pending.el.remove();
        pending = null;
        rootSpot = null;
      }
      knownIds = new Set(tree.nodes.map((n) => n.id));
      if (focusId && !byId.has(focusId)) focusId = null;
      if (search.q) runSearch(true);
      if (mode !== "canvas") return;
      // at a new root the transcript is empty, but the session is not: no "new session" home screen
      if (tree.nodes.length) document.querySelector("#transcript > .empty")?.remove();
      draw();
      if (!placed) focusHead(false);
    },
  };

  setMode(mode);
  if (app()?.getState?.()) window.hollowChatCanvas.update(app().getState());
})();
