(() => {
  "use strict";

  const STYLE = `
/* ---- Hollow Research Canvas Workbench ---- */
:root {
  --cv-w: 520px;
  --cv-q: #6366f1;
  --cv-open: #64748b;
  --cv-sup: #1d9052;
  --cv-ref: #d1432b;
  --cv-con: #d97706;
  --cv-src: #0284c7;
  --cv-note: #8b5cf6;
}
:root[data-theme=dark], :root:not([data-theme=light]) {
  --cv-q: #818cf8;
  --cv-sup: #4ccb82;
  --cv-ref: #f2775f;
  --cv-con: #f59e0b;
  --cv-src: #38bdf8;
  --cv-note: #c084fc;
}
@media (prefers-color-scheme: light) {
  :root:not([data-theme=dark]) {
    --cv-q: #5b5bd6;
    --cv-sup: #1d9052;
    --cv-ref: #d1432b;
    --cv-con: #d97706;
    --cv-src: #0284c7;
    --cv-note: #7c3aed;
  }
}

#canvas-toggle {
  display: inline-flex; align-items: center; gap: 6px;
  height: 32px; padding: 0 10px; border-radius: 8px;
  border: 1px solid var(--border); background: var(--raised);
  font: 550 12px/1 var(--mono); color: var(--text);
  transition: border-color .15s, background .15s, color .15s;
}
#canvas-toggle:hover { border-color: var(--accent); color: var(--accent-text); }
#canvas-toggle.open { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-text); }
#canvas-toggle .cv-badge {
  padding: 1px 6px; border-radius: 99px; font-size: 10.5px;
  background: color-mix(in srgb, var(--accent) 16%, transparent); color: var(--accent-text);
}
#canvas-toggle .cv-warn {
  padding: 1px 5px; border-radius: 99px; font-size: 10.5px;
  background: color-mix(in srgb, var(--cv-con) 18%, transparent); color: var(--cv-con);
}

#canvas-splitter {
  width: 5px; flex: none; cursor: col-resize; position: relative;
  background: transparent; display: none; z-index: 6;
}
#canvas-splitter.open { display: block; }
#canvas-splitter::after {
  content: ""; position: absolute; inset: 0 2px; background: var(--border); transition: background .15s;
}
#canvas-splitter:hover::after, #canvas-splitter.dragging::after { background: var(--accent); }

#canvas-pane {
  width: var(--cv-w); min-width: 320px; max-width: 72vw; flex: none;
  display: none; flex-direction: column; min-height: 0;
  background: var(--bg); border-left: 1px solid var(--border);
  position: relative; overflow: hidden;
}
#canvas-pane.open { display: flex; }

.cv-head {
  display: flex; align-items: center; gap: 6px; padding: 8px 10px;
  border-bottom: 1px solid var(--border); background: var(--panel); flex: none;
}
.cv-tabs { display: inline-flex; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 2px; gap: 2px; }
.cv-tab {
  border: 0; background: none; padding: 4px 10px; border-radius: 6px;
  font: 550 12px/1 var(--sans); color: var(--muted); transition: background .12s, color .12s;
}
.cv-tab.active { background: var(--raised); color: var(--text); box-shadow: var(--shadow-sm); }
.cv-tab:hover:not(.active) { color: var(--text); }
.cv-head-grow { flex: 1; }
.cv-rev { font: 500 11px/1 var(--mono); color: var(--faint); padding: 0 4px; }
.cv-btn {
  border: 1px solid var(--border); background: var(--raised); border-radius: 7px;
  padding: 4px 8px; font: 550 11.5px/1.2 var(--sans); color: var(--muted);
  display: inline-flex; align-items: center; gap: 4px; transition: border-color .12s, color .12s, background .12s;
}
.cv-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--text); }
.cv-btn.active { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-text); }
.cv-btn.primary { border-color: var(--accent); background: var(--accent); color: #fff; }
.cv-btn.primary:hover { background: var(--accent-hover); }

.cv-lint {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  padding: 5px 10px; border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--cv-con) 7%, var(--bg));
  font: 500 11px/1.3 var(--mono); color: var(--muted); flex: none;
}
.cv-lint.empty { display: none; }
.cv-lint-chip {
  border: 1px solid color-mix(in srgb, var(--cv-con) 35%, var(--border));
  background: var(--raised); border-radius: 99px; padding: 1px 8px;
  font: inherit; color: var(--text); cursor: pointer;
}
.cv-lint-chip:hover { border-color: var(--cv-con); color: var(--cv-con); }

.cv-body { flex: 1; min-height: 0; position: relative; overflow: hidden; display: flex; flex-direction: column; }

/* ---- Board View ---- */
.cv-board {
  flex: 1; position: relative; overflow: hidden; cursor: grab; user-select: none;
  background-color: var(--bg);
  background-image: radial-gradient(color-mix(in srgb, var(--border-strong) 55%, transparent) 1px, transparent 1px);
  background-size: 20px 20px;
}
.cv-board.panning { cursor: grabbing; }
.cv-world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.cv-edges { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
.cv-edge { fill: none; stroke-width: 1.7; opacity: .72; }
.cv-edge[data-rel=answers] { stroke: var(--cv-q); }
.cv-edge[data-rel=supports] { stroke: var(--cv-sup); }
.cv-edge[data-rel=refutes] { stroke: var(--cv-ref); stroke-dasharray: 5 4; }
.cv-edge[data-rel=cites] { stroke: var(--cv-src); opacity: .45; stroke-width: 1.25; }
.cv-edge[data-rel=depends_on] { stroke: var(--cv-con); stroke-dasharray: 3 3; }
.cv-edge[data-rel=relates] { stroke: var(--border-strong); }

.cv-card {
  position: absolute; width: 248px; border-radius: 11px;
  background: var(--raised); border: 1.5px solid var(--border);
  box-shadow: var(--shadow-sm); padding: 9px 11px; cursor: pointer;
  transition: border-color .15s, box-shadow .15s;
}
.cv-card:hover { border-color: var(--border-strong); box-shadow: var(--shadow); z-index: 4; }
.cv-card.selected { border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent), var(--shadow); z-index: 6; }
.cv-card[data-kind=question] { border-top: 3px solid var(--cv-q); }
.cv-card[data-kind=source] { border-top: 3px solid var(--cv-src); }
.cv-card[data-kind=note] { border-top: 3px solid var(--cv-note); }
.cv-card[data-kind=claim][data-status=open] { border-top: 3px solid var(--cv-open); }
.cv-card[data-kind=claim][data-status=supported] { border-top: 3px solid var(--cv-sup); }
.cv-card[data-kind=claim][data-status=refuted] { border-top: 3px solid var(--cv-ref); }
.cv-card[data-kind=claim][data-status=contested] { border-top: 3px solid var(--cv-con); }

@keyframes cvPulse {
  0% { box-shadow: 0 0 0 0 var(--pulse-color, var(--accent)); }
  55% { box-shadow: 0 0 0 9px transparent; }
  100% { box-shadow: 0 0 0 0 transparent; }
}
.cv-card.pulsing { animation: cvPulse 1.1s ease-out 2; border-color: var(--pulse-color, var(--accent)); z-index: 7; }
@media (prefers-reduced-motion: reduce) {
  .cv-card.pulsing { animation: none; }
}

.cv-card-top { display: flex; align-items: center; gap: 5px; margin-bottom: 4px; font: 600 10.5px/1 var(--mono); }
.cv-id { padding: 2px 6px; border-radius: 5px; background: var(--panel); color: var(--text); }
.cv-st { padding: 2px 6px; border-radius: 99px; font-size: 10px; text-transform: uppercase; letter-spacing: .03em; }
.cv-st.open { background: color-mix(in srgb, var(--cv-open) 16%, transparent); color: var(--cv-open); }
.cv-st.supported { background: color-mix(in srgb, var(--cv-sup) 16%, transparent); color: var(--cv-sup); }
.cv-st.refuted { background: color-mix(in srgb, var(--cv-ref) 16%, transparent); color: var(--cv-ref); }
.cv-st.contested { background: color-mix(in srgb, var(--cv-con) 18%, transparent); color: var(--cv-con); }
.cv-st.question { background: color-mix(in srgb, var(--cv-q) 15%, transparent); color: var(--cv-q); }
.cv-st.source { background: color-mix(in srgb, var(--cv-src) 15%, transparent); color: var(--cv-src); }
.cv-st.note { background: color-mix(in srgb, var(--cv-note) 15%, transparent); color: var(--cv-note); }
.cv-ev-pill { margin-left: auto; color: var(--muted); font-size: 10.5px; }
.cv-card-title { font: 600 13px/1.35 var(--sans); color: var(--text); word-break: break-word; }
.cv-card-sub { margin-top: 5px; font: 450 11.5px/1.4 var(--sans); color: var(--muted); display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.cv-card-foot { margin-top: 6px; display: flex; align-items: center; gap: 5px; flex-wrap: wrap; font: 500 10px/1 var(--mono); color: var(--faint); }
.cv-chip-mini { padding: 2px 5px; border-radius: 4px; background: var(--panel); color: var(--muted); }
.cv-chip-mini.comment { background: color-mix(in srgb, var(--cv-con) 16%, transparent); color: var(--cv-con); }
.cv-chip-mini.widget { background: color-mix(in srgb, var(--accent) 16%, transparent); color: var(--accent-text); }

/* Semantic Zoom LOD */
.cv-board.lod-pill .cv-card { width: 176px; padding: 6px 9px; border-radius: 99px; }
.cv-board.lod-pill .cv-card-sub, .cv-board.lod-pill .cv-card-foot, .cv-board.lod-pill .cv-ev-pill { display: none; }
.cv-board.lod-pill .cv-card-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 12px; }
.cv-board.lod-mid .cv-card-sub { display: none; }

.cv-board-tools {
  position: absolute; right: 10px; bottom: 10px; z-index: 8;
  display: flex; gap: 4px; padding: 4px; border-radius: 10px;
  background: color-mix(in srgb, var(--raised) 92%, transparent);
  border: 1px solid var(--border); box-shadow: var(--shadow-sm); backdrop-filter: blur(6px);
}
.cv-ticker {
  position: absolute; left: 10px; bottom: 10px; z-index: 8; max-width: 62%;
  padding: 5px 10px; border-radius: 99px; font: 500 11px/1.2 var(--mono);
  background: color-mix(in srgb, var(--raised) 92%, transparent);
  border: 1px solid var(--border); color: var(--muted);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: none;
}
.cv-ticker.show { display: block; }
.cv-empty {
  position: absolute; inset: 0; display: flex; flex-direction: column;
  align-items: center; justify-content: center; text-align: center;
  padding: 28px; color: var(--muted); gap: 8px; pointer-events: none;
}
.cv-empty h4 { margin: 0; color: var(--text); font-size: 15px; }
.cv-empty p { margin: 0; max-width: 34ch; font-size: 12.5px; line-height: 1.5; }
.cv-empty-actions { display: flex; gap: 8px; margin-top: 6px; pointer-events: auto; }

/* Quick Add popover */
.cv-add-bar {
  display: none; gap: 6px; padding: 7px 10px; border-bottom: 1px solid var(--border);
  background: var(--panel); align-items: center; flex: none;
}
.cv-add-bar.show { display: flex; }
.cv-add-bar input {
  flex: 1; padding: 5px 9px; border-radius: 7px; border: 1px solid var(--border);
  background: var(--bg); font-size: 12.5px;
}
.cv-add-bar input:focus { outline: 0; border-color: var(--accent); }

/* Node Inspector Drawer */
.cv-inspector {
  flex: none; max-height: 48%; overflow-y: auto;
  border-top: 1px solid var(--border-strong); background: var(--panel);
  padding: 11px 13px; display: none; flex-direction: column; gap: 9px;
}
.cv-inspector.show { display: flex; }
.cv-ins-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.cv-ins-actions { display: flex; flex-wrap: wrap; gap: 5px; }
.cv-ins-field { display: flex; flex-direction: column; gap: 4px; }
.cv-ins-field input, .cv-ins-field textarea {
  width: 100%; border: 1px solid var(--border); border-radius: 7px;
  background: var(--bg); padding: 6px 8px; font-size: 12.5px;
}
.cv-ins-field textarea { min-height: 54px; resize: vertical; }
.cv-ev-list { display: flex; flex-direction: column; gap: 5px; }
.cv-ev-item {
  padding: 7px 9px; border-radius: 8px; background: var(--raised); border: 1px solid var(--border);
  font-size: 12px; line-height: 1.45;
}
.cv-ev-item[data-stance=supports] { border-left: 3px solid var(--cv-sup); }
.cv-ev-item[data-stance=refutes] { border-left: 3px solid var(--cv-ref); }
.cv-ev-item[data-stance=context] { border-left: 3px solid var(--cv-src); }
.cv-ev-meta { font: 500 10.5px/1.2 var(--mono); color: var(--faint); margin-top: 3px; display: flex; gap: 8px; flex-wrap: wrap; }

/* ---- Report View ---- */
.cv-report { flex: 1; overflow-y: auto; padding: 16px 18px 28px; display: flex; flex-direction: column; gap: 14px; }
.cv-section {
  background: var(--raised); border: 1px solid var(--border); border-radius: 11px; padding: 13px 15px;
}
.cv-section-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
.cv-section-head h3 { margin: 0; font-size: 15px; font-weight: 650; }
.cv-stale {
  padding: 2px 7px; border-radius: 99px; font: 600 10.5px/1 var(--mono);
  background: color-mix(in srgb, var(--cv-con) 18%, transparent); color: var(--cv-con);
}
.cv-section-body { font-size: 13.5px; line-height: 1.65; }
.cv-section-body p:first-child { margin-top: 0; }
.cv-section-body p:last-child { margin-bottom: 0; }
.cv-cite {
  display: inline-flex; align-items: center; padding: 0 5px; margin: 0 1px;
  border-radius: 5px; font: 600 11px/1.5 var(--mono); cursor: pointer;
  border: 1px solid var(--border); background: var(--panel); color: var(--text);
  vertical-align: baseline;
}
.cv-cite[data-status=supported] { border-color: color-mix(in srgb, var(--cv-sup) 45%, transparent); color: var(--cv-sup); }
.cv-cite[data-status=refuted] { border-color: color-mix(in srgb, var(--cv-ref) 45%, transparent); color: var(--cv-ref); }
.cv-cite[data-status=contested] { border-color: color-mix(in srgb, var(--cv-con) 50%, transparent); color: var(--cv-con); }
.cv-cite[data-kind=source] { border-color: color-mix(in srgb, var(--cv-src) 45%, transparent); color: var(--cv-src); }

/* ---- Matrix View ---- */
.cv-matrix-wrap { flex: 1; overflow: auto; padding: 12px 14px; }
.cv-matrix-bar { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; font-size: 12px; color: var(--muted); }
.cv-matrix { width: 100%; border-collapse: collapse; font-size: 12px; }
.cv-matrix th, .cv-matrix td {
  border: 1px solid var(--border); padding: 6px 8px; text-align: left; vertical-align: middle;
}
.cv-matrix th { background: var(--panel); font: 600 11px/1.3 var(--mono); position: sticky; top: 0; z-index: 2; }
.cv-matrix td.cell { text-align: center; font: 650 12px/1 var(--mono); cursor: pointer; min-width: 52px; }
.cv-matrix td.cell:hover { background: var(--hover); }
.cv-matrix td.cell.sup { color: var(--cv-sup); background: color-mix(in srgb, var(--cv-sup) 9%, transparent); }
.cv-matrix td.cell.ref { color: var(--cv-ref); background: color-mix(in srgb, var(--cv-ref) 9%, transparent); }
.cv-matrix td.cell.mix { color: var(--cv-con); background: color-mix(in srgb, var(--cv-con) 12%, transparent); }
.cv-matrix td.cell.ctx { color: var(--cv-src); }
.cv-matrix-claim { max-width: 240px; cursor: pointer; }
.cv-matrix-claim:hover { color: var(--accent-text); }
`;

  const $ = (sel, root = document) => root.querySelector(sel);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  };
  const bridge = () => window.hollowApp;

  const styleEl = document.createElement("style");
  styleEl.textContent = STYLE;
  document.head.appendChild(styleEl);

  const stage = $("#ram-stage") || $("main");
  const ramDock = $("#ram-dock");
  const header = $("header");
  const ramToggle = $("#ram-toggle");
  if (!stage || !header) return;

  // Header Canvas toggle button
  const toggleBtn = el("button", "");
  toggleBtn.id = "canvas-toggle";
  toggleBtn.type = "button";
  toggleBtn.title = "Toggle Research Canvas (Ctrl/⌘\\)";
  toggleBtn.innerHTML = `<span>Canvas</span><span class="cv-badge" id="cv-count">0</span>`;
  if (ramToggle) ramToggle.before(toggleBtn);
  else header.appendChild(toggleBtn);

  // Splitter + Pane
  const splitter = el("div");
  splitter.id = "canvas-splitter";
  const pane = el("section");
  pane.id = "canvas-pane";
  pane.setAttribute("aria-label", "Research Canvas");
  if (ramDock) {
    ramDock.before(splitter, pane);
  } else {
    stage.append(splitter, pane);
  }

  // Persistent state
  let currentState = null;
  let tab = "board"; // "board" | "report" | "matrix"
  let selectedId = null;
  let followLive = true;
  let matrixSort = "contested"; // "contested" | "status" | "id"
  let pan = { x: 24, y: 24, scale: 0.92 };
  let pulsing = new Map(); // id -> { color, until }
  let tickerText = "";
  let addBarOpen = false;
  let savedW = Number(localStorage.getItem("hollow-canvas-w")) || 520;
  document.documentElement.style.setProperty("--cv-w", `${Math.max(320, Math.min(900, savedW))}px`);

  function isOpen() {
    return pane.classList.contains("open");
  }

  function setOpen(open, userAction = false) {
    pane.classList.toggle("open", open);
    splitter.classList.toggle("open", open);
    toggleBtn.classList.toggle("open", open);
    try { localStorage.setItem("hollow-canvas-open", open ? "1" : "0"); } catch {}
    if (open && userAction) enforceResponsiveLayout();
    if (open) renderAll();
  }

  function enforceResponsiveLayout() {
    if (!isOpen()) return;
    const mainW = $("main")?.clientWidth || window.innerWidth;
    if (window.innerWidth < 1360) {
      bridge()?.setSidebarOpen?.(false);
    }
    if (mainW < 1080 && window.hollowRam?.isOpen?.()) {
      window.hollowRam.setOpen(false);
    }
  }

  const ro = new ResizeObserver(() => {
    if (!isOpen()) return;
    const mainW = $("main")?.clientWidth || window.innerWidth;
    const maxW = Math.max(320, mainW - 400);
    if (savedW > maxW) {
      document.documentElement.style.setProperty("--cv-w", `${maxW}px`);
    }
  });
  if ($("main")) ro.observe($("main"));

  toggleBtn.onclick = () => setOpen(!isOpen(), true);

  // Draggable splitter
  splitter.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    splitter.classList.add("dragging");
    splitter.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = pane.getBoundingClientRect().width;
    const onMove = (ev) => {
      const mainW = $("main")?.clientWidth || window.innerWidth;
      const ramW = window.hollowRam?.isOpen?.() ? 344 : 0;
      const maxW = Math.max(320, mainW - ramW - 380);
      const next = Math.max(320, Math.min(maxW, Math.round(startW + (startX - ev.clientX))));
      savedW = next;
      document.documentElement.style.setProperty("--cv-w", `${next}px`);
    };
    const onUp = () => {
      splitter.classList.remove("dragging");
      try { localStorage.setItem("hollow-canvas-w", String(savedW)); } catch {}
      splitter.removeEventListener("pointermove", onMove);
      splitter.removeEventListener("pointerup", onUp);
    };
    splitter.addEventListener("pointermove", onMove);
    splitter.addEventListener("pointerup", onUp);
  });

  // ---- helpers -----------------------------------------------------------------------------------
  function activeNodes(canvas) {
    if (!canvas?.nodes) return [];
    return Object.values(canvas.nodes).filter((n) => !n.removed && !n.mergedInto);
  }

  function authorColor(author) {
    const id = typeof author === "string" ? author : author?.id || "";
    if (id.includes("skeptic")) return "#ef4444";
    if (id.includes("scout")) return "#0ea5e9";
    if (id.includes("diver")) return "#6366f1";
    if (id.includes("experimenter")) return "#10b981";
    if (id.includes("synthesizer")) return "#f59e0b";
    if (id.includes("claude")) return "#d97706";
    if (id.includes("agy")) return "#14b8a6";
    return "var(--accent)";
  }

  function isSectionStale(canvas, sec) {
    for (const r of sec.refs || []) {
      const n = canvas.nodes?.[r];
      if (!n || n.removed || n.updatedRev > sec.updatedRev) return true;
    }
    return false;
  }

  async function applyOps(ops) {
    const app = bridge();
    if (!app) return null;
    try {
      const res = await app.api("/api/canvas/ops", { ops });
      if (currentState && res.canvas) {
        currentState.canvas = res.canvas;
        currentState.canvas_lint = res.lint || [];
      }
      renderAll();
      return res;
    } catch (err) {
      app.toast(err.message || String(err));
      return null;
    }
  }

  async function savePos(id, x, y) {
    try {
      await bridge()?.api("/api/canvas/pos", { positions: { [id]: { x, y } } });
    } catch {}
  }

  async function resetLayout() {
    const canvas = currentState?.canvas;
    if (!canvas) return;
    const positions = {};
    for (const n of activeNodes(canvas)) {
      delete n.pos;
      positions[n.id] = null;
    }
    await bridge()?.api("/api/canvas/pos", { positions }).catch(() => {});
    fitBoard();
    renderAll();
  }

  /** Compute settled, deterministic lane coordinates for nodes without manual pos. */
  function computeLayout(canvas) {
    const nodes = activeNodes(canvas);
    const coords = new Map();
    const questions = nodes.filter((n) => n.kind === "question");
    const claims = nodes.filter((n) => n.kind === "claim");
    const sources = nodes.filter((n) => n.kind === "source");
    const notes = nodes.filter((n) => n.kind === "note");

    const laneW = 286;
    const rowH = 148;
    const claimLane = new Map();
    for (const e of canvas.edges || []) {
      if (e.rel === "answers" || e.rel === "relates") {
        const to = canvas.nodes[e.to];
        const from = canvas.nodes[e.from];
        if (to?.kind === "question" && from?.kind === "claim" && !claimLane.has(from.id)) {
          claimLane.set(from.id, to.id);
        }
      }
    }

    const lanes = questions.length ? questions.map((q) => q.id) : ["_root"];
    const laneIndex = new Map(lanes.map((id, i) => [id, i]));
    const laneDepth = new Map(lanes.map((id) => [id, 0]));

    questions.forEach((q, idx) => {
      coords.set(q.id, q.pos || { x: 24 + idx * laneW, y: 20 });
      laneDepth.set(q.id, 1);
    });

    for (const c of claims) {
      const qid = claimLane.get(c.id) || lanes[0];
      const col = laneIndex.get(qid) ?? 0;
      const row = laneDepth.get(qid) ?? 0;
      laneDepth.set(qid, row + 1);
      coords.set(c.id, c.pos || { x: 24 + col * laneW, y: 20 + row * rowH });
    }

    const maxRow = Math.max(1, ...laneDepth.values());
    const baseBottomY = 40 + maxRow * rowH;
    sources.forEach((s, idx) => {
      const col = idx % Math.max(3, lanes.length);
      const row = Math.floor(idx / Math.max(3, lanes.length));
      coords.set(s.id, s.pos || { x: 24 + col * laneW, y: baseBottomY + row * 124 });
    });
    const noteBaseY = baseBottomY + Math.ceil(sources.length / Math.max(3, lanes.length)) * 124 + 20;
    notes.forEach((n, idx) => {
      coords.set(n.id, n.pos || { x: 24 + idx * laneW, y: noteBaseY });
    });
    return coords;
  }

  function fitBoard() {
    const canvas = currentState?.canvas;
    const board = $(".cv-board", pane);
    if (!canvas || !board) return;
    const coords = computeLayout(canvas);
    if (!coords.size) {
      pan = { x: 24, y: 24, scale: 0.95 };
      return;
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of coords.values()) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + 256);
      maxY = Math.max(maxY, p.y + 130);
    }
    const bw = Math.max(300, board.clientWidth);
    const bh = Math.max(240, board.clientHeight);
    const scale = Math.max(0.45, Math.min(1.05, Math.min((bw - 48) / (maxX - minX), (bh - 48) / (maxY - minY))));
    pan = {
      scale,
      x: Math.round((bw - (maxX - minX) * scale) / 2 - minX * scale),
      y: Math.round(Math.max(20, (bh - (maxY - minY) * scale) / 2) - minY * scale),
    };
  }

  function focusNode(id) {
    const canvas = currentState?.canvas;
    if (!canvas?.nodes?.[id]) return;
    selectedId = id;
    tab = "board";
    if (!isOpen()) setOpen(true, true);
    const coords = computeLayout(canvas);
    const p = coords.get(id);
    const board = $(".cv-board", pane);
    if (p && board) {
      pan.x = Math.round(board.clientWidth / 2 - (p.x + 124) * pan.scale);
      pan.y = Math.round(board.clientHeight / 2 - (p.y + 50) * pan.scale);
    }
    renderAll();
  }

  // ---- rendering ---------------------------------------------------------------------------------
  function renderHeaderBadge() {
    const canvas = currentState?.canvas;
    const nodes = activeNodes(canvas);
    const contested = nodes.filter((n) => n.kind === "claim" && n.status === "contested").length;
    toggleBtn.innerHTML =
      `<span>Canvas</span><span class="cv-badge">${nodes.length}</span>` +
      (contested ? `<span class="cv-warn" title="${contested} contested claim(s)">⚡${contested}</span>` : "");
  }

  function renderAll() {
    renderHeaderBadge();
    if (!isOpen()) return;
    const canvas = currentState?.canvas || { version: 1, rev: 0, nodes: {}, edges: [], report: [] };
    const lint = currentState?.canvas_lint || [];
    pane.replaceChildren();

    // Header
    const head = el("div", "cv-head");
    const tabs = el("div", "cv-tabs");
    for (const [key, label] of [["board", "Board"], ["report", "Report"], ["matrix", "Matrix"]]) {
      const b = el("button", "cv-tab" + (tab === key ? " active" : ""), label);
      b.type = "button";
      b.onclick = () => { tab = key; renderAll(); };
      tabs.append(b);
    }
    const revEl = el("span", "cv-rev", `r${canvas.rev || 0}`);
    const addBtn = el("button", "cv-btn" + (addBarOpen ? " active" : ""), "+ Card");
    addBtn.type = "button";
    addBtn.onclick = () => { addBarOpen = !addBarOpen; renderAll(); $(".cv-add-bar input", pane)?.focus(); };
    const expBtn = el("button", "cv-btn", "Export");
    expBtn.type = "button";
    expBtn.title = "Export living report + claims to research/<slug>.md & .json";
    expBtn.onclick = async () => {
      try {
        const res = await bridge()?.api("/api/canvas/export", {});
        bridge()?.toast(`Exported ${res.mdPath}`);
      } catch (err) {
        bridge()?.toast(err.message || String(err));
      }
    };
    const closeBtn = el("button", "cv-btn", "×");
    closeBtn.type = "button";
    closeBtn.title = "Close Canvas (Ctrl/⌘\\)";
    closeBtn.onclick = () => setOpen(false);
    head.append(tabs, el("span", "cv-head-grow"), revEl, addBtn, expBtn, closeBtn);
    pane.append(head);

    // Quick add bar
    const addBar = el("form", "cv-add-bar" + (addBarOpen ? " show" : ""));
    const addInput = el("input");
    addInput.placeholder = "? Question  |  ! Claim  |  https://… Source  |  Note";
    const addSubmit = el("button", "cv-btn primary", "Add");
    addSubmit.type = "submit";
    addBar.append(addInput, addSubmit);
    addBar.onsubmit = async (e) => {
      e.preventDefault();
      const raw = addInput.value.trim();
      if (!raw) return;
      let op;
      if (raw.startsWith("?")) op = { op: "add", kind: "question", title: raw.slice(1).trim() || raw };
      else if (raw.startsWith("!")) op = { op: "add", kind: "claim", title: raw.slice(1).trim() || raw };
      else if (/^https?:\/\//i.test(raw)) op = { op: "add", kind: "source", title: raw.replace(/^https?:\/\//i, "").slice(0, 70), url: raw };
      else op = { op: "add", kind: "note", title: raw };
      addInput.value = "";
      addBarOpen = false;
      const res = await applyOps([op]);
      const id = res?.results?.[0]?.ids?.[0];
      if (id) selectedId = id;
      renderAll();
    };
    pane.append(addBar);

    // Lint bar
    const lintBar = el("div", "cv-lint" + (lint.length ? "" : " empty"));
    if (lint.length) {
      lintBar.append(el("span", null, "lint:"));
      for (const item of lint) {
        const chip = el("button", "cv-lint-chip", item);
        chip.type = "button";
        chip.onclick = () => {
          const m = item.match(/\b([QCSNR]\d+)\b/);
          if (m && m[1].startsWith("R")) { tab = "report"; renderAll(); }
          else if (m && canvas.nodes[m[1]]) focusNode(m[1]);
          else bridge()?.compose(`Address canvas lint: ${item}`);
        };
        lintBar.append(chip);
      }
    }
    pane.append(lintBar);

    // Main body
    const body = el("div", "cv-body");
    if (tab === "board") renderBoard(body, canvas);
    else if (tab === "report") renderReport(body, canvas);
    else renderMatrix(body, canvas);
    pane.append(body);
  }

  function renderBoard(container, canvas) {
    const nodes = activeNodes(canvas);
    const coords = computeLayout(canvas);
    const lodCls = pan.scale < 0.58 ? " lod-pill" : pan.scale < 0.95 ? " lod-mid" : " lod-full";
    const board = el("div", "cv-board" + lodCls);
    const world = el("div", "cv-world");
    world.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${pan.scale})`;

    // SVG edges underneath cards
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("class", "cv-edges");
    svg.setAttribute("width", "1");
    svg.setAttribute("height", "1");
    for (const edge of canvas.edges || []) {
      const a = coords.get(edge.from);
      const b = coords.get(edge.to);
      if (!a || !b) continue;
      const x1 = a.x + 124, y1 = a.y + 42;
      const x2 = b.x + 124, y2 = b.y + 42;
      const midY = (y1 + y2) / 2;
      const path = document.createElementNS(svgNS, "path");
      path.setAttribute("class", "cv-edge");
      path.dataset.rel = edge.rel;
      path.setAttribute("d", `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`);
      svg.appendChild(path);
    }
    world.appendChild(svg);

    const now = Date.now();
    for (const node of nodes) {
      const p = coords.get(node.id) || { x: 24, y: 24 };
      const card = el("div", "cv-card" + (selectedId === node.id ? " selected" : ""));
      card.dataset.id = node.id;
      card.dataset.kind = node.kind;
      if (node.kind === "claim") card.dataset.status = node.status || "open";
      card.style.left = `${p.x}px`;
      card.style.top = `${p.y}px`;
      card.draggable = true;

      const pulse = pulsing.get(node.id);
      if (pulse && pulse.until > now) {
        card.classList.add("pulsing");
        card.style.setProperty("--pulse-color", pulse.color);
      }

      const top = el("div", "cv-card-top");
      top.append(el("span", "cv-id", node.id));
      const badgeText = node.kind === "claim" ? node.status || "open" : node.kind;
      top.append(el("span", `cv-st ${badgeText}`, badgeText));
      if (node.kind === "claim") {
        const sup = (node.evidence || []).filter((e) => e.stance === "supports").length;
        const ref = (node.evidence || []).filter((e) => e.stance === "refutes").length;
        top.append(el("span", "cv-ev-pill", `+${sup}/−${ref}`));
      }
      card.append(top);
      card.append(el("div", "cv-card-title", node.title));

      if (node.body || (node.kind === "source" && (node.url || node.path))) {
        card.append(el("div", "cv-card-sub", node.body || node.url || node.path));
      }

      const foot = el("div", "cv-card-foot");
      foot.append(el("span", "cv-chip-mini", node.author || "lead"));
      const openComments = (node.comments || []).filter((c) => !c.resolved).length;
      if (openComments) foot.append(el("span", "cv-chip-mini comment", `✋ ${openComments}`));
      if (node.widget) foot.append(el("span", "cv-chip-mini widget", `◈ ${node.widget.title || node.widget.lang}`));
      card.append(foot);

      // Drag card to reposition OR drag into chat input
      card.addEventListener("dragstart", (ev) => {
        ev.dataTransfer?.setData("text/plain", `[${node.id}]`);
      });

      card.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0) return;
        ev.stopPropagation();
        const startX = ev.clientX, startY = ev.clientY;
        const origX = p.x, origY = p.y;
        let moved = false;
        const onMove = (mv) => {
          const dx = (mv.clientX - startX) / pan.scale;
          const dy = (mv.clientY - startY) / pan.scale;
          if (!moved && Math.hypot(dx, dy) < 5) return;
          moved = true;
          node.pos = { x: Math.round(origX + dx), y: Math.round(origY + dy) };
          card.style.left = `${node.pos.x}px`;
          card.style.top = `${node.pos.y}px`;
        };
        const onUp = () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          if (moved && node.pos) {
            savePos(node.id, node.pos.x, node.pos.y);
            renderAll();
          } else {
            selectedId = selectedId === node.id ? null : node.id;
            renderAll();
          }
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
      });

      world.appendChild(card);
    }

    board.appendChild(world);

    // Empty state
    if (!nodes.length) {
      const empty = el("div", "cv-empty");
      empty.append(
        el("h4", null, "Research Canvas"),
        el("p", null, "Ask hollow to research a topic or launch a Swarm. Questions, evidence-backed claims, sources, and living reports appear here live."),
      );
      const acts = el("div", "cv-empty-actions");
      const qBtn = el("button", "cv-btn primary", "+ Add Question");
      qBtn.type = "button";
      qBtn.onclick = () => { addBarOpen = true; renderAll(); const inp = $(".cv-add-bar input", pane); if (inp) { inp.value = "? "; inp.focus(); } };
      const sBtn = el("button", "cv-btn", "Start Research Prompt");
      sBtn.type = "button";
      sBtn.onclick = () => bridge()?.compose("Research this topic deeply using the Research Canvas and Swarm (scouts + diver + skeptic + synthesizer): ");
      acts.append(qBtn, sBtn);
      empty.append(acts);
      board.appendChild(empty);
    }

    // Pan & Zoom handlers
    board.addEventListener("pointerdown", (e) => {
      if (e.target !== board && e.target !== world) return;
      board.classList.add("panning");
      const sx = e.clientX, sy = e.clientY;
      const ox = pan.x, oy = pan.y;
      const onMove = (ev) => {
        pan.x = ox + (ev.clientX - sx);
        pan.y = oy + (ev.clientY - sy);
        world.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${pan.scale})`;
      };
      const onUp = () => {
        board.classList.remove("panning");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });
    board.addEventListener("dblclick", (e) => {
      if (e.target !== board && e.target !== world) return;
      addBarOpen = true;
      renderAll();
      $(".cv-add-bar input", pane)?.focus();
    });
    board.addEventListener("wheel", (e) => {
      e.preventDefault();
      const rect = board.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      const next = Math.max(0.35, Math.min(1.6, pan.scale * factor));
      pan.x = mx - (mx - pan.x) * (next / pan.scale);
      pan.y = my - (my - pan.y) * (next / pan.scale);
      pan.scale = next;
      world.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${pan.scale})`;
      board.classList.toggle("lod-pill", pan.scale < 0.58);
      board.classList.toggle("lod-mid", pan.scale >= 0.58 && pan.scale < 0.95);
      board.classList.toggle("lod-full", pan.scale >= 0.95);
    }, { passive: false });

    // Floating board controls
    const tools = el("div", "cv-board-tools");
    const mkTool = (label, title, fn, active = false) => {
      const b = el("button", "cv-btn" + (active ? " active" : ""), label);
      b.type = "button";
      b.title = title;
      b.onclick = fn;
      return b;
    };
    tools.append(
      mkTool("−", "Zoom out", () => { pan.scale = Math.max(0.35, pan.scale * 0.85); renderAll(); }),
      mkTool("+", "Zoom in", () => { pan.scale = Math.min(1.6, pan.scale * 1.18); renderAll(); }),
      mkTool("Fit", "Fit all cards", () => { fitBoard(); renderAll(); }),
      mkTool("Auto", "Reset manual drag positions", resetLayout),
      mkTool("Follow", "Pan to live swarm edits", () => { followLive = !followLive; renderAll(); }, followLive),
    );
    board.appendChild(tools);

    const ticker = el("div", "cv-ticker" + (tickerText ? " show" : ""), tickerText);
    board.appendChild(ticker);
    container.appendChild(board);

    // Inspector drawer for selected node
    if (selectedId && canvas.nodes[selectedId] && !canvas.nodes[selectedId].removed) {
      container.appendChild(renderInspector(canvas.nodes[selectedId], canvas));
    }
  }

  function renderInspector(node, canvas) {
    const ins = el("div", "cv-inspector show");
    const head = el("div", "cv-ins-head");
    const statusLabel = node.kind === "claim" ? node.status : node.kind;
    head.append(
      el("span", "cv-id", node.id),
      el("span", `cv-st ${statusLabel}`, statusLabel),
      el("span", "cv-rev", `by ${node.author} · r${node.updatedRev}`),
      el("span", "cv-head-grow"),
    );
    const close = el("button", "cv-btn", "Close");
    close.type = "button";
    close.onclick = () => { selectedId = null; renderAll(); };
    head.append(close);
    ins.append(head);

    // Action toolbar
    const acts = el("div", "cv-ins-actions");
    const addAct = (label, fn, primary = false) => {
      const b = el("button", "cv-btn" + (primary ? " primary" : ""), label);
      b.type = "button";
      b.onclick = fn;
      acts.append(b);
    };
    addAct("Dig deeper", () => {
      bridge()?.compose(`Dig deeper on [${node.id}] ("${node.title}") — gather stronger primary evidence and verify details on the Canvas.`);
    }, true);
    addAct("Challenge", () => {
      bridge()?.compose(`Act as a Skeptic and try to falsify [${node.id}] ("${node.title}") — find counterexamples, edge cases, or refuting evidence and record them on the Canvas.`);
    });
    addAct("Mount RAM", () => {
      window.hollowRam?.mutate({ action: "mount_canvas", ids: [node.id], depth: 1, pinned: false });
    });
    addAct("Pin Snapshot", () => {
      window.hollowRam?.mutate({ action: "mount_canvas", ids: [node.id], depth: 1, pinned: true });
    });
    addAct("Cite", () => {
      bridge()?.compose(`[${node.id}]`, { append: true });
    });
    if (node.widget) {
      addAct(`Open ${node.widget.title || node.widget.lang}`, () => {
        bridge()?.openWidgetModal?.(node.widget.lang, node.widget.code);
      });
    }
    if (node.kind === "claim" && node.status === "contested") {
      addAct("Resolve ✓", async () => {
        const rationale = prompt("Rationale for resolving as SUPPORTED:");
        if (rationale?.trim()) await applyOps([{ op: "resolve", claim: node.id, status: "supported", rationale: rationale.trim() }]);
      });
      addAct("Resolve ✗", async () => {
        const rationale = prompt("Rationale for resolving as REFUTED:");
        if (rationale?.trim()) await applyOps([{ op: "resolve", claim: node.id, status: "refuted", rationale: rationale.trim() }]);
      });
    }
    addAct("Remove", async () => {
      if (!confirm(`Remove ${node.id} from Canvas?`)) return;
      await applyOps([{ op: "remove", id: node.id }]);
      selectedId = null;
      renderAll();
    });
    ins.append(acts);

    // Inline editor
    const field = el("div", "cv-ins-field");
    const tIn = el("input");
    tIn.value = node.title || "";
    const bIn = el("textarea");
    bIn.placeholder = "Notes / summary…";
    bIn.value = node.body || "";
    const saveBtn = el("button", "cv-btn", "Save edit");
    saveBtn.type = "button";
    saveBtn.style.alignSelf = "flex-start";
    saveBtn.onclick = () => applyOps([{ op: "update", id: node.id, title: tIn.value, body: bIn.value }]);
    field.append(tIn, bIn, saveBtn);
    ins.append(field);

    // Source details
    if (node.kind === "source") {
      if (node.url) {
        const a = el("a", null, node.url);
        a.href = node.url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.style.fontSize = "12px";
        ins.append(a);
      }
      if (node.path) ins.append(el("div", "cv-ev-meta", `path: ${node.path}`));
      if (node.quote) ins.append(el("div", "cv-ev-item", `"${node.quote}"`));
    }

    // Evidence & verdicts for Claim
    if (node.kind === "claim") {
      if (node.evidence?.length) {
        const evList = el("div", "cv-ev-list");
        for (const ev of node.evidence) {
          const item = el("div", "cv-ev-item");
          item.dataset.stance = ev.stance;
          item.append(el("div", null, ev.text));
          const meta = el("div", "cv-ev-meta");
          meta.append(el("span", null, `${ev.id} · ${ev.stance}`));
          if (ev.source) {
            const sBtn = el("button", "cv-cite", ev.source);
            sBtn.type = "button";
            sBtn.dataset.kind = "source";
            sBtn.onclick = () => focusNode(ev.source);
            meta.append(sBtn);
          }
          if (ev.locator) meta.append(el("span", null, `@ ${ev.locator}`));
          meta.append(el("span", null, ev.author));
          item.append(meta);
          evList.append(item);
        }
        ins.append(evList);
      }
      if (node.verdicts?.length) {
        const vList = el("div", "cv-ev-list");
        for (const v of node.verdicts) {
          const row = el("div", "cv-ev-item", `${v.author} → ${v.verdict.toUpperCase()} (${v.evidence.join(",")}): ${v.rationale}`);
          vList.append(row);
        }
        ins.append(vList);
      }
      if (node.resolution) {
        ins.append(el("div", "cv-ev-item", `Resolved (${node.resolution.status}) by ${node.resolution.author}: ${node.resolution.rationale}`));
      }
    }

    // Comments
    const cmForm = el("form", "cv-ins-head");
    const cmIn = el("input");
    cmIn.placeholder = "Leave a comment / direction for agents on this card…";
    cmIn.style.cssText = "flex:1;padding:5px 8px;border:1px solid var(--border);border-radius:7px;background:var(--bg);font-size:12px";
    const cmBtn = el("button", "cv-btn", "Comment");
    cmBtn.type = "submit";
    cmForm.append(cmIn, cmBtn);
    cmForm.onsubmit = async (e) => {
      e.preventDefault();
      if (!cmIn.value.trim()) return;
      await applyOps([{ op: "comment", node: node.id, text: cmIn.value.trim() }]);
    };
    ins.append(cmForm);

    for (const cm of node.comments || []) {
      const row = el("div", "cv-ins-head");
      const txt = el("span", null, `${cm.resolved ? "✓ " : "✋ "}${cm.author}: ${cm.text}`);
      txt.style.cssText = `font-size:12px;flex:1;${cm.resolved ? "text-decoration:line-through;opacity:.6" : ""}`;
      const tog = el("button", "cv-btn", cm.resolved ? "Reopen" : "Resolve");
      tog.type = "button";
      tog.onclick = () => applyOps([{ op: "comment", node: node.id, commentId: cm.id, resolved: !cm.resolved }]);
      row.append(txt, tog);
      ins.append(row);
    }

    return ins;
  }

  function renderReport(container, canvas) {
    const wrap = el("div", "cv-report");
    const sections = canvas.report || [];
    if (!sections.length) {
      const box = el("div", "cv-section");
      box.append(
        el("h3", null, "Living Research Report"),
        el("p", null, "No report sections written yet. Ask hollow (or a Synthesizer worker) to synthesize the Canvas into report sections citing [C#] and [S#]."),
      );
      const btn = el("button", "cv-btn primary", "Synthesize Report");
      btn.type = "button";
      btn.onclick = () => bridge()?.compose("Synthesize the verified findings on the Research Canvas into structured Living Report sections citing [C#] and [S#].");
      box.append(btn);
      wrap.append(box);
    } else {
      for (const sec of sections) {
        const stale = isSectionStale(canvas, sec);
        const box = el("article", "cv-section");
        const head = el("div", "cv-section-head");
        head.append(el("span", "cv-id", sec.id), el("h3", null, sec.heading));
        if (stale) {
          head.append(el("span", "cv-stale", "Stale"));
          const refBtn = el("button", "cv-btn", "Refresh section");
          refBtn.type = "button";
          refBtn.onclick = () => bridge()?.compose(`Update stale report section ${sec.id} ("${sec.heading}") to reflect the latest Canvas evidence and verdicts.`);
          head.append(refBtn);
        }
        if (sec.widget) {
          const wBtn = el("button", "cv-btn", `◈ ${sec.widget.title || sec.widget.lang}`);
          wBtn.type = "button";
          wBtn.onclick = () => bridge()?.openWidgetModal?.(sec.widget.lang, sec.widget.code);
          head.append(wBtn);
        }
        box.append(head);

        const body = el("div", "cv-section-body");
        const md = bridge()?.renderMarkdown;
        body.innerHTML = md ? md(sec.body || "") : (sec.body || "");
        // Upgrade [Q1]/[C12]/[S4] text into clickable citation chips
        const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
        const textNodes = [];
        let cur;
        while ((cur = walker.nextNode())) {
          if (/\[[QCSN]\d+\]/.test(cur.nodeValue || "")) textNodes.push(cur);
        }
        for (const tn of textNodes) {
          const frag = document.createDocumentFragment();
          const parts = (tn.nodeValue || "").split(/(\[[QCSN]\d+\])/g);
          for (const part of parts) {
            const m = part.match(/^\[([QCSN]\d+)\]$/);
            if (m && canvas.nodes[m[1]]) {
              const target = canvas.nodes[m[1]];
              const chip = el("button", "cv-cite", m[1]);
              chip.type = "button";
              chip.dataset.kind = target.kind;
              if (target.kind === "claim") chip.dataset.status = target.status || "open";
              chip.title = `${target.id}: ${target.title}`;
              chip.onclick = () => focusNode(target.id);
              frag.appendChild(chip);
            } else {
              frag.appendChild(document.createTextNode(part));
            }
          }
          tn.parentNode?.replaceChild(frag, tn);
        }
        box.append(body);
        wrap.append(box);
      }
    }

    // Auto Bibliography
    const sources = activeNodes(canvas).filter((n) => n.kind === "source");
    if (sources.length) {
      const bib = el("section", "cv-section");
      bib.append(el("h3", null, `Sources (${sources.length})`));
      const list = el("div", "cv-ev-list");
      for (const s of sources) {
        const row = el("div", "cv-ev-item");
        const chip = el("button", "cv-cite", s.id);
        chip.type = "button";
        chip.dataset.kind = "source";
        chip.onclick = () => focusNode(s.id);
        row.append(chip, document.createTextNode(` ${s.title}`));
        if (s.url || s.path) row.append(el("div", "cv-ev-meta", s.url || s.path));
        list.append(row);
      }
      bib.append(list);
      wrap.append(bib);
    }
    container.appendChild(wrap);
  }

  function renderMatrix(container, canvas) {
    const wrap = el("div", "cv-matrix-wrap");
    const nodes = activeNodes(canvas);
    const claims = nodes.filter((n) => n.kind === "claim");
    const sources = nodes.filter((n) => n.kind === "source");

    const bar = el("div", "cv-matrix-bar");
    bar.append(el("span", null, `${claims.length} claims × ${sources.length} sources · Sort:`));
    for (const [key, label] of [["contested", "Contested first"], ["status", "Status"], ["id", "ID"]]) {
      const b = el("button", "cv-btn" + (matrixSort === key ? " active" : ""), label);
      b.type = "button";
      b.onclick = () => { matrixSort = key; renderAll(); };
      bar.append(b);
    }
    wrap.append(bar);

    if (!claims.length) {
      wrap.append(el("div", "cv-section", "No claims on the Canvas yet. Claims and their supporting/refuting sources populate this matrix automatically."));
      container.appendChild(wrap);
      return;
    }

    const order = { contested: 0, open: 1, refuted: 2, supported: 3 };
    const sorted = [...claims].sort((a, b) => {
      if (matrixSort === "contested") {
        const diff = (order[a.status] ?? 9) - (order[b.status] ?? 9);
        if (diff !== 0) return diff;
      } else if (matrixSort === "status") {
        if (a.status !== b.status) return a.status.localeCompare(b.status);
      }
      return a.id.localeCompare(b.id, undefined, { numeric: true });
    });

    const table = el("table", "cv-matrix");
    const thead = el("thead");
    const hrow = el("tr");
    hrow.append(el("th", null, "Claim"), el("th", null, "Status"));
    for (const s of sources) {
      const th = el("th", null, s.id);
      th.title = `${s.title}${s.url ? ` — ${s.url}` : ""}`;
      th.style.cursor = "pointer";
      th.onclick = () => focusNode(s.id);
      hrow.append(th);
    }
    hrow.append(el("th", null, "Other"));
    thead.append(hrow);
    table.append(thead);

    const tbody = el("tbody");
    for (const c of sorted) {
      const tr = el("tr");
      const titleTd = el("td", "cv-matrix-claim");
      titleTd.append(el("strong", null, `${c.id} `), document.createTextNode(c.title));
      titleTd.onclick = () => focusNode(c.id);
      const stTd = el("td");
      stTd.append(el("span", `cv-st ${c.status}`, c.status));
      tr.append(titleTd, stTd);

      const cellFor = (items) => {
        const td = el("td", "cell");
        if (!items.length) {
          td.textContent = "·";
          td.style.color = "var(--faint)";
          return td;
        }
        const sup = items.filter((e) => e.stance === "supports").length;
        const ref = items.filter((e) => e.stance === "refutes").length;
        if (sup && ref) { td.classList.add("mix"); td.textContent = `+${sup}/−${ref}`; }
        else if (sup) { td.classList.add("sup"); td.textContent = sup > 1 ? `✓×${sup}` : "✓"; }
        else if (ref) { td.classList.add("ref"); td.textContent = ref > 1 ? `✗×${ref}` : "✗"; }
        else { td.classList.add("ctx"); td.textContent = "~"; }
        td.title = items.map((e) => `[${e.stance}] ${e.text}`).join("\n");
        td.onclick = () => focusNode(c.id);
        return td;
      };

      for (const s of sources) {
        tr.append(cellFor((c.evidence || []).filter((e) => e.source === s.id)));
      }
      tr.append(cellFor((c.evidence || []).filter((e) => !e.source)));
      tbody.append(tr);
    }
    table.append(tbody);
    wrap.append(table);
    container.appendChild(wrap);
  }

  // Global shortcut Ctrl/Cmd + \
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
      e.preventDefault();
      setOpen(!isOpen(), true);
    }
  });

  window.hollowCanvas = {
    update(state) {
      currentState = state;
      renderAll();
    },
    onOp(event, state) {
      currentState = state;
      const color = authorColor(event.author);
      const until = Date.now() + 2400;
      for (const id of event.touched || []) pulsing.set(id, { color, until });
      tickerText = `${event.author?.id || "agent"} · ${event.summary || `rev=${event.rev}`}`;
      // Auto-open canvas the very first time an agent populates nodes in this session
      const nodeCount = activeNodes(state.canvas).length;
      if (!isOpen() && nodeCount > 0 && localStorage.getItem("hollow-canvas-open") !== "0") {
        setOpen(true, true);
      } else {
        renderAll();
      }
      if (followLive && isOpen() && tab === "board" && event.touched?.length) {
        const last = event.touched[event.touched.length - 1];
        const coords = computeLayout(state.canvas);
        const p = coords.get(last);
        const board = $(".cv-board", pane);
        if (p && board) {
          pan.x = Math.round(board.clientWidth / 2 - (p.x + 124) * pan.scale);
          pan.y = Math.round(board.clientHeight / 2 - (p.y + 50) * pan.scale);
          const world = $(".cv-world", board);
          if (world) world.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${pan.scale})`;
        }
      }
      setTimeout(() => {
        const now = Date.now();
        for (const [k, v] of pulsing) if (v.until <= now) pulsing.delete(k);
      }, 2600);
    },
    toggle: () => setOpen(!isOpen(), true),
    open: () => setOpen(true, true),
    focusNode,
  };

  if (localStorage.getItem("hollow-canvas-open") === "1") {
    setOpen(true, false);
  }
  if (window.hollowApp?.getState?.()) {
    window.hollowCanvas.update(window.hollowApp.getState());
  }
})();
