// Canvas view: the conversation itself on an infinite canvas. Each turn (your message, hollow's answer,
// its tool calls) is a block; a block's children are the turns that continued from it. Click a block to
// make it the head: the next message continues from there and appears under it. Double-click empty
// space to start a new root conversation there. The model only ever sees the path to the head, so the
// other branches cost no tokens. Block positions are UI-only (/api/tree/pos).
//
// Uses the built-in page's renderer (renderMessages, ICON) and hooks: index.html calls
// hollowChatCanvas.update(state) on every render and hollowChatCanvas.turnHost(event) on turn_start.
(() => {
  "use strict";

  const W = 560;
  const GAP_X = 56;
  const GAP_Y = 64;
  const VIEW_KEY = "hollow-view";

  const STYLE = `
html[data-view="canvas"] #chat-col > #scroll, html[data-view="canvas"] #jump { display: none !important; }
#cc { display: none; flex: 1; min-height: 0; position: relative; overflow: hidden; cursor: grab; touch-action: none;
  background-color: var(--bg);
  background-image: radial-gradient(circle, color-mix(in srgb, var(--faint) 40%, transparent) 1px, transparent 1.3px); }
html[data-view="canvas"] #cc { display: block; }
#cc.panning { cursor: grabbing; }
.cc-layer { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.cc-edges { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
.cc-edges path { fill: none; stroke: var(--border-strong); stroke-width: 1.8; }
.cc-edges path.on { stroke: var(--accent); stroke-width: 2.6; }
.cc-edges path.ghost { stroke: var(--accent); stroke-dasharray: 5 6; opacity: .6; }

.cc-block { position: absolute; width: ${W}px; box-sizing: border-box; border-radius: 14px; cursor: default;
  background: var(--raised); border: 1.5px solid var(--border); box-shadow: 0 1px 3px rgba(0,0,0,.06);
  display: flex; flex-direction: column; transition: border-color .15s, box-shadow .15s, opacity .15s; }
.cc-block.off { opacity: .7; }
.cc-block.off:hover { opacity: 1; }
.cc-block.on { border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); }
.cc-block.head { border-color: var(--accent); box-shadow: 0 0 0 4px var(--accent-soft), 0 8px 24px rgba(0,0,0,.12); }
.cc-block.dragging { box-shadow: 0 14px 34px rgba(0,0,0,.24); z-index: 3; }
.cc-block.pending { border-style: dashed; border-color: var(--accent); }
.cc-head { display: flex; align-items: center; gap: 7px; padding: 7px 10px 6px 12px; cursor: grab; user-select: none;
  border-bottom: 1px solid var(--border); font: 600 11px/1.2 var(--mono); color: var(--faint); }
.cc-head .id { color: var(--muted); }
.cc-block.on .cc-head .id { color: var(--accent-text); }
.cc-tag { padding: 2px 7px; border-radius: 6px; background: var(--accent); color: #fff; font-size: 10px; letter-spacing: .04em; }
.cc-head .grow { flex: 1; }
.cc-head button { border: 1px solid var(--border); background: var(--panel); color: var(--muted); border-radius: 7px;
  padding: 3px 9px; font: 550 11.5px/1.2 var(--sans); cursor: pointer; }
.cc-head button:hover:not(:disabled) { color: var(--text); border-color: var(--accent); }
.cc-head button:disabled { opacity: .45; cursor: default; }
.cc-body { padding: 4px 16px 10px; max-height: 460px; overflow-y: auto; overscroll-behavior: contain; font-size: 14px; }
.cc-block.collapsed .cc-body { max-height: 120px; overflow: hidden;
  -webkit-mask-image: linear-gradient(#000 55%, transparent); mask-image: linear-gradient(#000 55%, transparent); }
.cc-body .urow { margin: 12px 0 8px; }
.cc-body .user { max-width: 92%; }
.cc-ghost { position: absolute; width: ${W}px; height: 54px; box-sizing: border-box; border: 1.5px dashed var(--accent);
  border-radius: 14px; display: grid; place-items: center; color: var(--accent-text); font-size: 12.5px;
  background: color-mix(in srgb, var(--accent-soft) 50%, transparent); pointer-events: none; }
.cc-tools { position: absolute; top: 10px; right: 10px; display: flex; gap: 4px; z-index: 5; }
.cc-tools button { border: 1px solid var(--border); background: var(--raised); color: var(--muted); border-radius: 8px;
  padding: 5px 10px; font: 550 12px/1.2 var(--sans); cursor: pointer; box-shadow: 0 1px 3px rgba(0,0,0,.06); }
.cc-tools button:hover { color: var(--text); border-color: var(--border-strong); }
.cc-tools .zoom { min-width: 52px; font-variant-numeric: tabular-nums; }
.cc-empty { position: absolute; inset: 0; display: grid; place-items: center; text-align: center; color: var(--faint);
  font-size: 14px; pointer-events: none; padding: 24px; }
.cc-empty b { display: block; color: var(--muted); font-size: 18px; margin-bottom: 6px; }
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

  // ---- DOM -----------------------------------------------------------------------------------------
  const root = el("div");
  root.id = "cc";
  const layer = el("div", "cc-layer");
  const edges = svgEl("svg");
  edges.classList.add("cc-edges");
  layer.append(edges);
  const empty = el("div", "cc-empty");
  empty.innerHTML = "<div><b>Start anywhere</b>Type below, or double-click empty space to start a conversation there.<br>Click a block to continue from it: the reply appears under it.</div>";
  const tools = el("div", "cc-tools");
  const zoomBtn = el("button", "zoom", "100%");
  zoomBtn.title = "Reset zoom";
  const fitBtn = el("button", null, "Fit");
  fitBtn.title = "Show every block";
  const headBtn = el("button", null, "Head");
  headBtn.title = "Go to the block the next message continues from";
  const tidyBtn = el("button", null, "Tidy");
  tidyBtn.title = "Forget dragged positions and lay the tree out again";
  tools.append(tidyBtn, fitBtn, headBtn, zoomBtn);
  root.append(layer, empty, tools);
  scroll.before(root);

  // Header toggle between the canvas and the classic transcript.
  const toggle = el("button", "ghost");
  toggle.id = "view-toggle";
  const changes = document.getElementById("changes");
  if (changes) changes.before(toggle);
  else document.querySelector("main > header")?.append(toggle);

  let mode = "canvas";
  try { mode = localStorage.getItem(VIEW_KEY) || "canvas"; } catch { /* ignore */ }
  function setMode(next) {
    mode = next === "chat" ? "chat" : "canvas";
    document.documentElement.dataset.view = mode;
    toggle.textContent = mode === "canvas" ? "Chat view" : "Canvas view";
    toggle.title = mode === "canvas" ? "Show the conversation as a plain transcript" : "Show the conversation as blocks on a canvas";
    try { localStorage.setItem(VIEW_KEY, mode); } catch { /* ignore */ }
    if (mode === "canvas") { draw(); if (!placed) focusHead(false); }
  }
  toggle.onclick = () => setMode(mode === "canvas" ? "chat" : "canvas");

  // ---- state ---------------------------------------------------------------------------------------
  let tree = { head: null, nodes: [] };
  let sessionId = null;
  let placed = false; // the view was positioned for this session
  const view = { x: 0, y: 0, k: 1 };
  const pos = new Map(); // id -> {x, y, h}
  const blocks = new Map(); // id -> element
  let rootSpot = null; // where a new root conversation goes (canvas coords), after a double-click
  let pending = null; // {el, body, x, y, parent, root}
  let knownIds = new Set();

  const busy = () => Boolean(app()?.isBusy?.());

  // ---- layout --------------------------------------------------------------------------------------
  // A tidy top-down tree with measured heights. A block without a saved position follows its parent
  // when the parent was dragged; saved positions always win.
  function layout() {
    const ids = new Set(tree.nodes.map((n) => n.id));
    const kids = new Map();
    for (const n of tree.nodes) {
      const p = n.parent && ids.has(n.parent) ? n.parent : null;
      if (!kids.has(p)) kids.set(p, []);
      kids.get(p).push(n);
    }
    const base = new Map();
    let cursor = 0;
    const walk = (n, y) => {
      const h = blocks.get(n.id)?.offsetHeight || 120;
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
      if (n.pos) p = { x: n.pos.x, y: n.pos.y, h: b.h };
      else if (n.parent && base.has(n.parent)) {
        const parent = tree.nodes.find((m) => m.id === n.parent);
        const pp = final(parent), pb = base.get(n.parent);
        p = { x: b.x + (pp.x - pb.x), y: pp.y + pp.h + GAP_Y + (b.y - (pb.y + pb.h + GAP_Y)), h: b.h };
      } else p = { ...b };
      pos.set(n.id, p);
      return p;
    };
    for (const n of tree.nodes) final(n);
  }

  /** Where the next turn appears: under the head, or at the double-clicked spot, or right of everything. */
  function nextSpot() {
    if (tree.head && pos.has(tree.head)) {
      const p = pos.get(tree.head);
      const siblings = tree.nodes.filter((n) => n.parent === tree.head).map((n) => pos.get(n.id)).filter(Boolean);
      const x = siblings.length ? Math.max(...siblings.map((s) => s.x)) + W + GAP_X : p.x;
      const y = siblings.length ? Math.min(...siblings.map((s) => s.y)) : p.y + p.h + GAP_Y;
      return { x, y, parent: tree.head };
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
      const a = pos.get(n.parent), b = pos.get(n.id);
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
    for (const [id, block] of blocks) {
      const p = pos.get(id);
      if (!p) continue;
      block.style.left = `${p.x}px`;
      block.style.top = `${p.y}px`;
    }
  }

  function buildBlock(n) {
    const block = el("div", "cc-block" + (n.active ? " on" : " off") + (n.id === tree.head ? " head" : ""));
    block.dataset.id = n.id;
    const head = el("div", "cc-head");
    head.append(el("span", "id", n.id));
    if (n.id === tree.head) head.append(el("span", "cc-tag", "HEAD"));
    if (n.tools) head.append(el("span", null, `${n.tools} tool${n.tools > 1 ? "s" : ""}`));
    head.append(el("span", "grow"));
    const fold = el("button", null, "Fold");
    fold.title = "Fold or unfold this block";
    fold.onclick = (e) => {
      e.stopPropagation();
      block.classList.toggle("collapsed");
      fold.textContent = block.classList.contains("collapsed") ? "Unfold" : "Fold";
      relayout();
    };
    head.append(fold);
    if (n.id !== tree.head) {
      const go = el("button", null, "Continue here");
      go.title = "Make this the head: your next message continues from this turn";
      go.disabled = busy();
      go.onclick = (e) => { e.stopPropagation(); select(n.id); };
      head.append(go);
    }
    const body = el("div", "cc-body");
    renderMessages(n.body || [], body);
    block.append(head, body);
    if (!n.active) block.classList.add("collapsed"), (fold.textContent = "Unfold");
    bindDrag(block, head, n);
    block.addEventListener("click", (e) => {
      if (e.target.closest("button, a, textarea, input, details, summary, iframe, pre, code")) return;
      if (window.getSelection()?.toString()) return;
      if (n.id !== tree.head) select(n.id);
    });
    return block;
  }

  function draw() {
    if (mode !== "canvas") return;
    for (const block of blocks.values()) block.remove();
    blocks.clear();
    layer.querySelector(".cc-ghost")?.remove();
    for (const n of tree.nodes) {
      const block = buildBlock(n);
      blocks.set(n.id, block);
      layer.append(block);
    }
    if (pending) layer.append(pending.el);
    empty.style.display = tree.nodes.length || pending ? "none" : "";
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

  function applyView() {
    layer.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
    const s = 24 * view.k;
    root.style.backgroundSize = `${s}px ${s}px`;
    root.style.backgroundPosition = `${view.x}px ${view.y}px`;
    zoomBtn.textContent = `${Math.round(view.k * 100)}%`;
  }

  /** Center a canvas point (top of a block) in the view. */
  function centerOn(x, y, smooth = true) {
    const vw = root.clientWidth, vh = root.clientHeight;
    if (!vw) return;
    const tx = vw / 2 - (x + W / 2) * view.k;
    const ty = Math.min(vh * 0.18, vh / 2) - y * view.k;
    if (!smooth) { view.x = tx; view.y = ty; return applyView(); }
    const sx = view.x, sy = view.y, t0 = performance.now();
    const step = (t) => {
      const f = Math.min(1, (t - t0) / 260), e = 1 - Math.pow(1 - f, 3);
      view.x = sx + (tx - sx) * e;
      view.y = sy + (ty - sy) * e;
      applyView();
      if (f < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  function focusHead(smooth = true) {
    if (!root.clientWidth) return;
    placed = true;
    const p = tree.head && pos.get(tree.head);
    if (p) {
      // show the head block's end and the spot under it
      const vh = root.clientHeight;
      const y = p.h * view.k > vh * 0.6 ? p.y + p.h - (vh * 0.5) / view.k : p.y;
      return centerOn(p.x, y, smooth);
    }
    if (pos.size) return fit();
    view.k = 1;
    centerOn(0, 0, false);
  }

  function fit() {
    const all = [...pos.values()];
    if (!all.length || !root.clientWidth) return;
    placed = true;
    const minX = Math.min(...all.map((p) => p.x)), maxX = Math.max(...all.map((p) => p.x)) + W;
    const minY = Math.min(...all.map((p) => p.y)), maxY = Math.max(...all.map((p) => p.y + p.h));
    const pad = 48, bottom = 150; // the composer floats over the bottom of the canvas
    const k = Math.min(1, (root.clientWidth - pad * 2) / (maxX - minX), (root.clientHeight - pad - bottom) / (maxY - minY));
    view.k = Math.max(0.15, k);
    view.x = (root.clientWidth - (maxX - minX) * view.k) / 2 - minX * view.k;
    view.y = pad - minY * view.k;
    applyView();
  }

  // ---- actions -------------------------------------------------------------------------------------
  async function select(id) {
    if (busy()) return app()?.toast?.("Wait for the current turn to finish.");
    rootSpot = null;
    try {
      app().setState(await app().api("/api/tree/checkout", { id }));
      const p = id && pos.get(id);
      if (p) centerOn(p.x, p.h * view.k > root.clientHeight * 0.6 ? p.y + p.h - (root.clientHeight * 0.5) / view.k : p.y);
      document.getElementById("input")?.focus();
    } catch (error) {
      app()?.toast?.(error.message || String(error));
    }
  }

  function savePositions(positions) {
    app()?.api("/api/tree/pos", { positions }).catch(() => {});
  }

  // ---- pointer: pan, zoom, drag --------------------------------------------------------------------
  function bindDrag(block, handle, n) {
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.target.closest("button")) return;
      e.stopPropagation();
      const start = { x: e.clientX, y: e.clientY };
      const origin = { ...pos.get(n.id) };
      let moved = false;
      handle.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const dx = (ev.clientX - start.x) / view.k, dy = (ev.clientY - start.y) / view.k;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        moved = true;
        block.classList.add("dragging");
        n.pos = { x: Math.round(origin.x + dx), y: Math.round(origin.y + dy) };
        layout();
        placeAll();
        drawEdges();
        const ghost = layer.querySelector(".cc-ghost");
        if (ghost && ghost.dataset.parent) {
          const spot = nextSpot();
          ghost.style.left = `${spot.x}px`;
          ghost.style.top = `${spot.y}px`;
          drawEdges();
        }
      };
      const up = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        block.classList.remove("dragging");
        if (moved) savePositions({ [n.id]: n.pos });
        else if (n.id !== tree.head) select(n.id);
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
    });
  }

  root.addEventListener("pointerdown", (e) => {
    if ((e.button !== 0 && e.button !== 1) || e.target.closest(".cc-block, .cc-tools")) return;
    const start = { x: e.clientX - view.x, y: e.clientY - view.y };
    root.classList.add("panning");
    root.setPointerCapture(e.pointerId);
    const move = (ev) => { view.x = ev.clientX - start.x; view.y = ev.clientY - start.y; applyView(); };
    const up = () => {
      root.classList.remove("panning");
      root.removeEventListener("pointermove", move);
      root.removeEventListener("pointerup", up);
    };
    root.addEventListener("pointermove", move);
    root.addEventListener("pointerup", up);
  });

  root.addEventListener("dblclick", async (e) => {
    if (e.target.closest(".cc-block, .cc-tools")) return;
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
    const body = e.target.closest(".cc-body");
    if (body && !e.ctrlKey && !e.metaKey && body.scrollHeight > body.clientHeight) {
      const atTop = body.scrollTop <= 0 && e.deltaY < 0;
      const atEnd = body.scrollTop + body.clientHeight >= body.scrollHeight - 1 && e.deltaY > 0;
      if (!atTop && !atEnd) return; // let the block scroll its own content
    }
    e.preventDefault();
    if (!e.ctrlKey && !e.metaKey) {
      view.x -= e.shiftKey ? e.deltaY : e.deltaX;
      view.y -= e.shiftKey ? 0 : e.deltaY;
      return applyView();
    }
    const rect = root.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    const k = Math.min(2, Math.max(0.15, view.k * Math.exp(-e.deltaY * 0.01)));
    view.x = mx - ((mx - view.x) * k) / view.k;
    view.y = my - ((my - view.y) * k) / view.k;
    view.k = k;
    applyView();
  }, { passive: false });

  zoomBtn.onclick = () => {
    const cx = root.clientWidth / 2, cy = root.clientHeight / 2;
    view.x = cx - ((cx - view.x) * 1) / view.k;
    view.y = cy - ((cy - view.y) * 1) / view.k;
    view.k = 1;
    applyView();
  };
  fitBtn.onclick = fit;
  headBtn.onclick = () => focusHead();
  tidyBtn.onclick = () => {
    const positions = {};
    for (const n of tree.nodes) if (n.pos) { positions[n.id] = null; delete n.pos; }
    relayout();
    fit();
    if (Object.keys(positions).length) savePositions(positions);
  };
  new ResizeObserver(() => { if (mode === "canvas" && !placed) focusHead(false); }).observe(root);

  // ---- hooks from index.html -----------------------------------------------------------------------
  window.hollowChatCanvas = {
    /** turn_start: put the new turn in a block of its own, under the turn it continues from. */
    turnHost(event) {
      if (mode !== "canvas") return null;
      layer.querySelector(".cc-ghost")?.remove();
      let spot;
      if (event.from != null) {
        // an edit: the new turn is a sibling of the edited one
        const edited = tree.nodes.find((n) => n.index === event.from);
        const parent = edited?.parent ?? null;
        const p = edited && pos.get(edited.id);
        spot = p ? { x: p.x + W + GAP_X, y: p.y, parent } : nextSpot();
      } else spot = nextSpot();
      const block = el("div", "cc-block on head pending");
      const head = el("div", "cc-head");
      head.append(el("span", "id", "new"), el("span", "cc-tag", "LIVE"), el("span", "grow"));
      const body = el("div", "cc-body");
      block.append(head, body);
      block.style.left = `${spot.x}px`;
      block.style.top = `${spot.y}px`;
      for (const b of blocks.values()) b.classList.remove("head");
      layer.append(block);
      pending = { el: block, body, x: spot.x, y: spot.y, parent: spot.parent, root: spot.parent === null ? { x: spot.x, y: spot.y } : null };
      empty.style.display = "none";
      drawEdges();
      centerOn(spot.x, spot.y);
      // follow the streamed answer inside the block, and keep edges attached as it grows
      new MutationObserver(() => {
        body.scrollTop = body.scrollHeight;
      }).observe(body, { childList: true, subtree: true, characterData: true });
      return body;
    },

    update(state) {
      const id = state?.session?.id ?? null;
      if (id !== sessionId) {
        sessionId = id;
        placed = false;
        rootSpot = null;
        knownIds = new Set((state?.tree?.nodes || []).map((n) => n.id));
      }
      tree = state?.tree || { head: null, nodes: [] };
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
