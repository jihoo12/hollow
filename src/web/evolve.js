// Autopoietic Evolution Workbench: top-level mode switcher (Evolution Lab | Sandbox),
// interactive D3 Phylogenetic Tree, live Pareto Frontier (Train/Holdout),
// 4-Layer Genome Diff & Trace Autopsy Inspector, Genome Promotion, and Trace-to-Eval Distiller.
(() => {
  "use strict";

  const OP_META = {
    seed:     { label: "SEED",     color: "#71717a", bg: "rgba(113,113,122,.16)" },
    hook:     { label: "HOOK",     color: "#8b5cf6", bg: "rgba(139,92,246,.16)" },
    tool:     { label: "TOOL",     color: "#06b6d4", bg: "rgba(6,182,212,.16)" },
    prompt:   { label: "PROMPT",   color: "#f59e0b", bg: "rgba(245,158,11,.16)" },
    policy:   { label: "POLICY",   color: "#14b8a6", bg: "rgba(20,184,166,.16)" },
    compress: { label: "COMPRESS", color: "#10b981", bg: "rgba(16,185,129,.16)" },
  };

  const STYLE = `
/* ---- Top-Level Mode Switcher & Distill Button ---- */
.evo-mode-switch {
  display: inline-flex; align-items: center; gap: 2px; padding: 3px;
  border-radius: 10px; border: 1px solid var(--border); background: var(--panel);
  margin-left: 4px; flex: none;
}
.evo-mode-btn {
  border: 0; background: transparent; color: var(--muted); height: 26px; padding: 0 11px;
  border-radius: 7px; font: 600 12.5px/1 var(--sans); display: inline-flex; align-items: center; gap: 6px;
  transition: background .15s, color .15s, box-shadow .15s;
}
.evo-mode-btn:hover { color: var(--text); }
.evo-mode-btn.active {
  background: var(--raised); color: var(--text); box-shadow: var(--shadow-sm);
}
.evo-live-dot {
  width: 7px; height: 7px; border-radius: 50%; background: var(--ok); display: none;
  box-shadow: 0 0 0 0 color-mix(in srgb, var(--ok) 60%, transparent);
  animation: evoPulse 1.6s infinite;
}
.evo-live-dot.on { display: inline-block; }
@keyframes evoPulse {
  0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--ok) 65%, transparent); }
  70% { box-shadow: 0 0 0 6px transparent; }
  100% { box-shadow: 0 0 0 0 transparent; }
}
body.evo-lab-mode #ram-stage { display: none !important; }
body.evo-lab-mode #evo-lab { display: flex; }

/* ---- Full-Viewport Evolution Workbench ---- */
#evo-lab {
  display: none; flex: 1; min-height: 0; flex-direction: column; overflow: hidden;
  background: var(--bg); color: var(--text);
}

/* Control & Telemetry Strip */
.evo-top {
  flex: none; border-bottom: 1px solid var(--border); background: var(--panel);
  padding: 10px 14px; display: flex; flex-direction: column; gap: 10px;
}
.evo-controls {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
}
.evo-field {
  display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--muted);
  background: var(--raised); border: 1px solid var(--border); border-radius: 8px; padding: 3px 8px;
}
.evo-field label { font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--faint); }
.evo-field select, .evo-field input {
  border: 0; background: transparent; color: var(--text); font: 550 12.5px var(--sans); outline: 0;
}
.evo-field input[type=number] { width: 40px; text-align: center; font-family: var(--mono); }
.evo-run-select { max-width: 240px; }
.evo-btn {
  height: 30px; padding: 0 12px; border-radius: 8px; border: 1px solid var(--border);
  background: var(--raised); color: var(--text); font: 600 12.5px/1 var(--sans);
  display: inline-flex; align-items: center; gap: 6px; transition: border-color .15s, background .15s;
}
.evo-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent-text); }
.evo-btn.primary {
  background: linear-gradient(135deg, var(--accent), var(--accent-2));
  border-color: transparent; color: #fff;
}
.evo-btn.primary:hover:not(:disabled) { filter: brightness(1.08); color: #fff; }
.evo-btn.danger {
  background: color-mix(in srgb, var(--bad) 15%, var(--raised));
  border-color: color-mix(in srgb, var(--bad) 55%, var(--border)); color: var(--bad);
}
.evo-grow { flex: 1; }

/* 4 KPI Telemetry Cards */
.evo-kpis {
  display: grid; grid-template-columns: repeat(4, minmax(150px, 1fr)); gap: 8px;
}
.evo-kpi {
  background: var(--raised); border: 1px solid var(--border); border-radius: 10px;
  padding: 8px 11px; display: flex; flex-direction: column; gap: 2px;
}
.evo-kpi .k-lbl { font: 650 10.5px/1.2 var(--sans); text-transform: uppercase; letter-spacing: .06em; color: var(--faint); }
.evo-kpi .k-row { display: flex; align-items: baseline; gap: 7px; }
.evo-kpi .k-val { font: 700 19px/1.15 var(--mono); color: var(--text); font-variant-numeric: tabular-nums; }
.evo-kpi .k-delta { font: 650 11.5px var(--mono); padding: 1px 6px; border-radius: 99px; }
.evo-kpi .k-delta.good { color: var(--ok); background: color-mix(in srgb, var(--ok) 14%, transparent); }
.evo-kpi .k-delta.bad { color: var(--bad); background: color-mix(in srgb, var(--bad) 14%, transparent); }
.evo-kpi .k-delta.flat { color: var(--muted); background: var(--hover); }
.evo-kpi .k-sub { font: 500 11px var(--mono); color: var(--muted); }

/* Main 2-Column Split */
.evo-body {
  flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(420px, 1.32fr) minmax(360px, 1fr);
  overflow: hidden;
}
.evo-viz-col {
  display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--border); overflow: hidden;
}
.evo-card {
  display: flex; flex-direction: column; min-height: 0; position: relative;
}
.evo-card + .evo-card { border-top: 1px solid var(--border); }
.evo-card.tree-card { flex: 1.05; }
.evo-card.pareto-card { flex: 1; }
.evo-card-head {
  flex: none; display: flex; align-items: center; gap: 8px; padding: 7px 12px;
  border-bottom: 1px solid var(--border); background: color-mix(in srgb, var(--panel) 55%, var(--bg));
}
.evo-card-head h3 {
  margin: 0; font: 650 12px/1 var(--sans); text-transform: uppercase; letter-spacing: .06em; color: var(--muted);
}
.evo-legend { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-left: auto; font-size: 11px; color: var(--muted); }
.evo-legend-item { display: inline-flex; align-items: center; gap: 4px; }
.evo-swatch { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
.evo-seg {
  display: inline-flex; padding: 2px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg); gap: 2px;
}
.evo-seg button {
  border: 0; background: transparent; color: var(--muted); font: 600 11px var(--sans); padding: 2px 8px; border-radius: 5px;
}
.evo-seg button.active { background: var(--raised); color: var(--text); box-shadow: var(--shadow-sm); }
.evo-svg-wrap { flex: 1; min-height: 0; position: relative; overflow: hidden; }
.evo-svg-wrap svg { width: 100%; height: 100%; display: block; }
.evo-empty-viz {
  position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center;
  text-align: center; padding: 24px; color: var(--muted); gap: 8px;
}
.evo-empty-viz strong { font-size: 15px; color: var(--text); }
.evo-empty-viz p { margin: 0; max-width: 420px; font-size: 13px; line-height: 1.5; }

/* Live Ticker Footer */
.evo-ticker {
  flex: none; padding: 6px 12px; border-top: 1px solid var(--border); background: var(--panel);
  font: 500 12px/1.3 var(--mono); color: var(--muted); display: flex; align-items: center; gap: 8px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.evo-ticker .phase-tag {
  padding: 1px 7px; border-radius: 99px; background: var(--accent-soft); color: var(--accent-text);
  font: 700 10.5px var(--mono); text-transform: uppercase;
}

/* Right Inspector Column */
.evo-inspector {
  display: flex; flex-direction: column; min-height: 0; overflow: hidden; background: var(--bg);
}
.evo-ins-head {
  flex: none; padding: 11px 14px; border-bottom: 1px solid var(--border);
  display: flex; flex-direction: column; gap: 8px; background: var(--panel);
}
.evo-ins-top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.evo-node-id { font: 700 16px var(--mono); color: var(--text); }
.evo-pill {
  display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 99px;
  font: 700 10.5px var(--mono); letter-spacing: .03em; text-transform: uppercase;
}
.evo-pill.pareto { background: rgba(245,158,11,.18); color: #f59e0b; border: 1px solid rgba(245,158,11,.4); }
.evo-pill.stepping { background: rgba(16,185,129,.15); color: var(--ok); }
.evo-pill.rejected { background: rgba(239,68,68,.15); color: var(--bad); }
.evo-pill.clean { background: rgba(16,185,129,.12); color: var(--ok); }
.evo-pill.flagged { background: rgba(239,68,68,.14); color: var(--bad); }

.evo-gene-bar {
  display: flex; height: 7px; border-radius: 99px; overflow: hidden; background: var(--border); gap: 1px;
}
.evo-gene-stats {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font: 500 11.5px var(--mono); color: var(--muted);
}
.evo-hyp-box {
  background: var(--raised); border: 1px solid var(--border); border-radius: 9px; padding: 8px 10px;
  font-size: 12.5px; line-height: 1.45;
}
.evo-hyp-box .h-title { font: 700 11px var(--mono); text-transform: uppercase; color: var(--faint); margin-bottom: 2px; }
.evo-hyp-box .h-diag { color: var(--muted); margin-top: 4px; font-size: 12px; }
.evo-reject-banner {
  background: color-mix(in srgb, var(--bad) 11%, var(--raised));
  border: 1px solid color-mix(in srgb, var(--bad) 45%, var(--border));
  border-radius: 8px; padding: 7px 10px; font: 600 12px var(--mono); color: var(--bad);
}

.evo-ins-tabs {
  flex: none; display: flex; gap: 2px; padding: 6px 12px; border-bottom: 1px solid var(--border); background: var(--bg);
}
.evo-ins-tab {
  border: 0; background: transparent; color: var(--muted); padding: 5px 10px; border-radius: 7px;
  font: 600 12px var(--sans);
}
.evo-ins-tab.active { background: var(--hover); color: var(--text); }
.evo-ins-body { flex: 1; min-height: 0; overflow-y: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }

/* Task Autopsy Cards */
.evo-task-row {
  border: 1px solid var(--border); border-radius: 9px; background: var(--raised); overflow: hidden;
}
.evo-task-head {
  display: flex; align-items: center; gap: 8px; padding: 7px 10px; cursor: pointer; font-size: 12.5px;
}
.evo-task-head:hover { background: var(--hover); }
.evo-task-name { font: 650 12.5px var(--mono); color: var(--text); }
.evo-task-split { font: 600 10px var(--mono); padding: 1px 5px; border-radius: 4px; background: var(--panel); color: var(--faint); text-transform: uppercase; }
.evo-task-stat { margin-left: auto; font: 500 11.5px var(--mono); color: var(--muted); display: flex; align-items: center; gap: 8px; }
.evo-flip-gain { color: var(--ok); font-weight: 700; }
.evo-flip-loss { color: var(--bad); font-weight: 700; }
.evo-task-detail {
  display: none; border-top: 1px solid var(--border); padding: 8px 10px; background: var(--code);
  font: 11.5px/1.45 var(--mono); white-space: pre-wrap; word-break: break-word; color: var(--muted);
}
.evo-task-row.open .evo-task-detail { display: block; }

/* Diff Viewer */
.evo-diff-file {
  border: 1px solid var(--border); border-radius: 9px; overflow: hidden; background: var(--code);
}
.evo-diff-head {
  display: flex; align-items: center; gap: 8px; padding: 6px 10px; background: var(--panel);
  border-bottom: 1px solid var(--border); font: 600 12px var(--mono);
}
.evo-diff-pre { margin: 0; padding: 6px 0; font: 11.5px/1.45 var(--mono); overflow-x: auto; }
.evo-diff-pre div { padding: 0 10px; white-space: pre; min-height: 1.45em; }
.evo-diff-pre .add { background: color-mix(in srgb, var(--ok) 14%, transparent); color: var(--text); }
.evo-diff-pre .del { background: color-mix(in srgb, var(--bad) 14%, transparent); color: var(--text); }
.evo-diff-pre .hunk { color: var(--accent-text); }

/* Tooltip */
#evo-tooltip {
  position: fixed; z-index: 60; pointer-events: none; display: none; max-width: 310px;
  background: var(--raised); border: 1px solid var(--border-strong); border-radius: 10px;
  padding: 8px 10px; box-shadow: var(--shadow-pop); font: 12px/1.4 var(--sans); color: var(--text);
}
#evo-tooltip .tt-id { font: 700 12.5px var(--mono); display: flex; align-items: center; gap: 6px; margin-bottom: 4px; }
#evo-tooltip .tt-metrics { font: 500 11.5px var(--mono); color: var(--muted); margin-bottom: 4px; }
#evo-tooltip .tt-hyp { font-size: 12px; color: var(--text); }

/* Modals (Distill & Promote) */
.evo-modal {
  position: fixed; inset: 0; z-index: 50; display: none; align-items: center; justify-content: center; padding: 20px;
  background: color-mix(in srgb, #000 48%, transparent); backdrop-filter: blur(2px);
}
.evo-modal.show { display: flex; }
.evo-modal-card {
  width: min(640px, 100%); max-height: 90vh; display: flex; flex-direction: column;
  background: var(--bg); border: 1px solid var(--border); border-radius: 14px; box-shadow: var(--shadow-pop); overflow: hidden;
}
.evo-modal-head {
  display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--border); background: var(--panel);
}
.evo-modal-head h3 { margin: 0; font: 650 15px var(--sans); }
.evo-modal-body { padding: 14px 16px; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }
.evo-modal-body textarea, .evo-modal-body input[type=text] {
  width: 100%; border: 1px solid var(--border); border-radius: 9px; background: var(--raised);
  padding: 8px 10px; font: 13px/1.45 var(--sans); color: var(--text);
}
.evo-modal-body pre {
  margin: 0; padding: 10px; border-radius: 9px; border: 1px solid var(--border); background: var(--code);
  font: 11.5px/1.45 var(--mono); overflow-x: auto; max-height: 240px;
}
.evo-modal-foot {
  display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 10px 16px;
  border-top: 1px solid var(--border); background: var(--panel);
}

@media (max-width: 1020px) {
  .evo-body { grid-template-columns: 1fr; overflow-y: auto; }
  .evo-viz-col { border-right: 0; border-bottom: 1px solid var(--border); min-height: 520px; }
  .evo-kpis { grid-template-columns: repeat(2, minmax(130px, 1fr)); }
}
`;

  const $ = (s, r = document) => r.querySelector(s);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const svgIcon = (paths, size = 14) =>
    `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;

  const app = window.hollowApp;
  const header = $("main > header");
  const mainEl = $("main");
  if (!app || !header || !mainEl) return;

  const styleEl = document.createElement("style");
  styleEl.textContent = STYLE;
  document.head.appendChild(styleEl);

  // ---- State ------------------------------------------------------------------------------------
  const MODE_KEY = "hollow-workspace-mode";
  let mode = "sandbox";
  try {
    const saved = localStorage.getItem(MODE_KEY);
    if (saved === "lab" || saved === "sandbox") mode = saved;
  } catch { /* ignore */ }

  let meta = { runs: [], suites: [], profiles: ["default"], activeProfile: "default", running: false, activeId: null };
  let archive = null;
  let selectedNodeId = null;
  let paretoSplit = "train"; // "train" | "holdout"
  let inspectorTab = "autopsy"; // "autopsy" | "diff" | "log"

  // ---- Header Mode Switcher & Distill Button ----------------------------------------------------
  const modeSwitch = el("div", "evo-mode-switch");
  modeSwitch.setAttribute("role", "tablist");
  const labBtn = el("button", "evo-mode-btn");
  labBtn.type = "button";
  labBtn.innerHTML =
    svgIcon('<path d="M9 3v2m6-2v2M9 19v2m6-2v2M5 9H3m2 6H3m18-6h-2m2 6h-2M7 19h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2z"/><circle cx="12" cy="12" r="2.5"/>', 14) +
    '<span>Evolution Lab</span><span class="evo-live-dot" id="evo-header-dot"></span>';
  const sandboxBtn = el("button", "evo-mode-btn");
  sandboxBtn.type = "button";
  sandboxBtn.innerHTML =
    svgIcon('<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>', 13) +
    "<span>Sandbox</span>";
  modeSwitch.append(labBtn, sandboxBtn);

  const titleEl = $("#title", header);
  if (titleEl) titleEl.after(modeSwitch);
  else header.prepend(modeSwitch);

  const distillHeaderBtn = el("button", "ghost");
  distillHeaderBtn.id = "evo-distill-btn";
  distillHeaderBtn.type = "button";
  distillHeaderBtn.title = "Distill current session failure into a verified regression eval";
  distillHeaderBtn.innerHTML =
    svgIcon('<path d="M10 2v7.31L4.72 18.6A2 2 0 0 0 6.45 21.5h11.1a2 2 0 0 0 1.73-2.9L14 9.31V2"/><path d="M8.5 2h7"/>', 13) +
    "<span>Distill</span>";
  const changesBtn = $("#changes", header);
  if (changesBtn) changesBtn.before(distillHeaderBtn);
  else header.append(distillHeaderBtn);

  // ---- Build Evolution Workbench DOM ------------------------------------------------------------
  const lab = el("section");
  lab.id = "evo-lab";
  lab.setAttribute("aria-label", "Autopoietic Evolution Workbench");
  lab.innerHTML = `
    <div class="evo-top">
      <div class="evo-controls">
        <div class="evo-field">
          <label for="evo-run-sel">Run</label>
          <select id="evo-run-sel" class="evo-run-select"></select>
        </div>
        <div class="evo-field">
          <label for="evo-suite-sel">Suite</label>
          <select id="evo-suite-sel"></select>
        </div>
        <div class="evo-field">
          <label for="evo-prof-sel">Seed</label>
          <select id="evo-prof-sel"></select>
        </div>
        <div class="evo-field">
          <label for="evo-mode-sel">Mode</label>
          <select id="evo-mode-sel">
            <option value="full">full (4-Gene)</option>
            <option value="prompt-only">prompt-only (DSPy)</option>
            <option value="prompt-tool">prompt+tool</option>
            <option value="no-archive">no-archive (greedy)</option>
          </select>
        </div>
        <div class="evo-field">
          <label for="evo-critic-sel">Critic</label>
          <select id="evo-critic-sel">
            <option value="hollow">hollow</option>
            <option value="claude">claude</option>
            <option value="agy">agy</option>
          </select>
        </div>
        <div class="evo-field" title="Generations">
          <label for="evo-gens">Gen</label>
          <input id="evo-gens" type="number" min="1" max="20" value="3">
        </div>
        <div class="evo-field" title="Candidate branches per generation">
          <label for="evo-branches">Br</label>
          <input id="evo-branches" type="number" min="1" max="6" value="2">
        </div>
        <span class="evo-grow"></span>
        <button type="button" class="evo-btn" id="evo-distill-lab-btn">Distill Session</button>
        <button type="button" class="evo-btn primary" id="evo-start-btn">▶ Evolve</button>
        <button type="button" class="evo-btn danger" id="evo-stop-btn" style="display:none">■ Stop</button>
      </div>
      <div class="evo-kpis" id="evo-kpis"></div>
    </div>

    <div class="evo-body">
      <div class="evo-viz-col">
        <div class="evo-card tree-card">
          <div class="evo-card-head">
            <h3>Phylogenetic Genome Tree</h3>
            <div class="evo-legend">
              ${Object.entries(OP_META)
                .map(([k, v]) => `<span class="evo-legend-item"><span class="evo-swatch" style="background:${v.color}"></span>${k}</span>`)
                .join("")}
              <span class="evo-legend-item">★ Pareto</span>
            </div>
          </div>
          <div class="evo-svg-wrap" id="evo-tree-wrap">
            <svg id="evo-tree-svg"></svg>
          </div>
        </div>
        <div class="evo-card pareto-card">
          <div class="evo-card-head">
            <h3>Pareto Frontier (Pass Rate vs. KV-Cache Cost)</h3>
            <div class="evo-seg" id="evo-split-seg">
              <button type="button" data-split="train" class="active">Train</button>
              <button type="button" data-split="holdout">Holdout</button>
            </div>
            <span class="evo-grow"></span>
            <span style="font:500 11px var(--mono);color:var(--faint)">bubble size = prompt tokens</span>
          </div>
          <div class="evo-svg-wrap" id="evo-pareto-wrap">
            <svg id="evo-pareto-svg"></svg>
          </div>
        </div>
        <div class="evo-ticker" id="evo-ticker">
          <span class="phase-tag" id="evo-phase-tag">READY</span>
          <span id="evo-phase-text">Select an eval suite and start closed-loop autopoietic evolution.</span>
        </div>
      </div>

      <div class="evo-inspector" id="evo-inspector">
        <div class="evo-ins-head" id="evo-ins-head"></div>
        <div class="evo-ins-tabs" id="evo-ins-tabs">
          <button type="button" class="evo-ins-tab active" data-tab="autopsy">Eval Autopsy</button>
          <button type="button" class="evo-ins-tab" data-tab="diff">Genome Diff</button>
          <button type="button" class="evo-ins-tab" data-tab="log">Evolution Log</button>
        </div>
        <div class="evo-ins-body" id="evo-ins-body"></div>
      </div>
    </div>
  `;
  mainEl.appendChild(lab);

  const tooltip = el("div");
  tooltip.id = "evo-tooltip";
  document.body.appendChild(tooltip);

  // ---- Distill Modal ----------------------------------------------------------------------------
  const distillModal = el("div", "evo-modal");
  distillModal.id = "evo-distill-modal";
  distillModal.innerHTML = `
    <div class="evo-modal-card">
      <div class="evo-modal-head">
        <h3>Trace-to-Eval Failure Distiller</h3>
        <span class="evo-grow"></span>
        <button type="button" class="evo-btn" id="evo-distill-close">Close</button>
      </div>
      <div class="evo-modal-body">
        <div style="font-size:13px;color:var(--muted)">
          Distill the current Sandbox session's failure trace into a minimal, sandboxed regression eval with an automated <strong>Validity Gate</strong> (verifies <code>setup</code> succeeds and <code>check</code> fails on untouched setup).
        </div>
        <div>
          <label style="display:block;font:600 12px var(--sans);margin-bottom:4px">Critique / Desired Behavior (optional)</label>
          <textarea id="evo-distill-note" rows="3" placeholder="e.g., Agent edited the wrong JSON key without validating syntax, or looped on failing grep commands…"></textarea>
        </div>
        <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;font-size:12.5px">
          <label style="display:inline-flex;align-items:center;gap:6px">
            Split:
            <select id="evo-distill-split" style="border:1px solid var(--border);border-radius:6px;background:var(--raised);padding:3px 7px">
              <option value="train">train</option>
              <option value="holdout">holdout</option>
            </select>
          </label>
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer">
            <input type="checkbox" id="evo-distill-verify"> Run baseline profile check (slower)
          </label>
        </div>
        <div id="evo-distill-out"></div>
      </div>
      <div class="evo-modal-foot">
        <button type="button" class="evo-btn" id="evo-distill-open-lab" style="display:none">Open in Evolution Lab →</button>
        <button type="button" class="evo-btn primary" id="evo-distill-run">Distill & Verify</button>
      </div>
    </div>
  `;
  document.body.appendChild(distillModal);

  // ---- Promote Modal ----------------------------------------------------------------------------
  const promoteModal = el("div", "evo-modal");
  promoteModal.id = "evo-promote-modal";
  promoteModal.innerHTML = `
    <div class="evo-modal-card" style="width:min(480px,100%)">
      <div class="evo-modal-head">
        <h3 id="evo-promote-title">Promote Evolved Genome</h3>
        <span class="evo-grow"></span>
        <button type="button" class="evo-btn" id="evo-promote-close">Close</button>
      </div>
      <div class="evo-modal-body">
        <div style="font-size:13px;color:var(--muted)">
          Copies this 4-layer genome (<code>PROMPT.md</code>, <code>tools/</code>, <code>hooks/</code>, <code>config.json</code>) into a live profile. Existing profiles are automatically checkpointed so <code>/undo</code> stays safe.
        </div>
        <div>
          <label style="display:block;font:600 12px var(--sans);margin-bottom:4px">Target Profile Name</label>
          <input type="text" id="evo-promote-name" placeholder="e.g. default or evolved-v1">
        </div>
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;cursor:pointer">
          <input type="checkbox" id="evo-promote-activate" checked> Switch Sandbox to this profile immediately
        </label>
      </div>
      <div class="evo-modal-foot">
        <button type="button" class="evo-btn primary" id="evo-promote-confirm">Promote Genome</button>
      </div>
    </div>
  `;
  document.body.appendChild(promoteModal);

  // ---- Mode switching ---------------------------------------------------------------------------
  function setMode(next) {
    mode = next === "lab" ? "lab" : "sandbox";
    document.body.classList.toggle("evo-lab-mode", mode === "lab");
    labBtn.classList.toggle("active", mode === "lab");
    sandboxBtn.classList.toggle("active", mode === "sandbox");
    try { localStorage.setItem(MODE_KEY, mode); } catch { /* ignore */ }
    if (mode === "lab") {
      refreshRuns().then(() => {
        renderVisuals();
      });
    }
  }
  labBtn.onclick = () => setMode("lab");
  sandboxBtn.onclick = () => setMode("sandbox");
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "e") {
      e.preventDefault();
      setMode(mode === "lab" ? "sandbox" : "lab");
    }
  });

  // ---- API & Data Refresh -----------------------------------------------------------------------
  async function refreshRuns(selectId = null) {
    try {
      meta = await app.api("/api/evolve/runs");
    } catch (e) {
      app.toast(e.message);
      return;
    }
    syncHeaderLive();
    renderSelectors();
    const targetId = selectId || archive?.id || meta.activeId || meta.runs[0]?.id || null;
    if (targetId) {
      await loadRun(targetId);
    } else {
      archive = null;
      selectedNodeId = null;
      renderAll();
    }
  }

  async function loadRun(id) {
    try {
      const res = await app.api(`/api/evolve/run?id=${encodeURIComponent(id)}`);
      archive = res.archive;
      if (!selectedNodeId || !archive.nodes.some((n) => n.id === selectedNodeId)) {
        selectedNodeId = archive.bestHoldoutId || archive.bestTrainId || archive.nodes[archive.nodes.length - 1]?.id || null;
      }
      renderAll();
    } catch (e) {
      app.toast(e.message);
    }
  }

  function syncHeaderLive() {
    const running = Boolean(meta.running || archive?.status === "running");
    $("#evo-header-dot")?.classList.toggle("on", running);
    $("#evo-start-btn").style.display = running ? "none" : "inline-flex";
    $("#evo-stop-btn").style.display = running ? "inline-flex" : "none";
  }

  function renderSelectors() {
    const runSel = $("#evo-run-sel");
    const prevRun = archive?.id || runSel.value;
    runSel.replaceChildren();
    if (!meta.runs.length) {
      const opt = el("option", null, "No evolution runs yet");
      opt.value = "";
      runSel.append(opt);
    } else {
      for (const r of meta.runs) {
        const pass = `${Math.round(r.seedPassRate * 100)}%→${Math.round(r.bestTrainPassRate * 100)}%`;
        const opt = el("option", null, `${r.id} (${r.mode} · ${pass})`);
        opt.value = r.id;
        runSel.append(opt);
      }
      if (prevRun && meta.runs.some((r) => r.id === prevRun)) runSel.value = prevRun;
    }

    const suiteSel = $("#evo-suite-sel");
    const prevSuite = suiteSel.value;
    suiteSel.replaceChildren();
    const suites = meta.suites?.length ? meta.suites : [{ path: "evals", label: "evals", taskCount: 0, trainCount: 0, holdoutCount: 0 }];
    for (const s of suites) {
      const opt = el("option", null, `${s.label} (${s.trainCount}T/${s.holdoutCount}H)`);
      opt.value = s.path;
      suiteSel.append(opt);
    }
    if (prevSuite && suites.some((s) => s.path === prevSuite)) suiteSel.value = prevSuite;
    else {
      const preferred = suites.find((s) => s.path.includes("evo-bench")) || suites[0];
      if (preferred) suiteSel.value = preferred.path;
    }

    const profSel = $("#evo-prof-sel");
    const prevProf = profSel.value;
    profSel.replaceChildren();
    const profs = meta.profiles?.length ? meta.profiles : ["default"];
    for (const p of profs) {
      const opt = el("option", null, p);
      opt.value = p;
      profSel.append(opt);
    }
    if (prevProf && profs.includes(prevProf)) profSel.value = prevProf;
    else if (meta.activeProfile && profs.includes(meta.activeProfile)) profSel.value = meta.activeProfile;
  }

  // ---- KPI Telemetry ----------------------------------------------------------------------------
  function fmtPct(v) { return v == null ? "—" : `${Math.round(v * 100)}%`; }
  function fmtNum(v) { return v == null ? "—" : Math.round(v).toLocaleString("en-US"); }

  function renderKpis() {
    const box = $("#evo-kpis");
    box.replaceChildren();
    if (!archive || !archive.nodes.length) {
      const placeholders = [
        ["Best Train Pass", "—", "flat", "No run yet"],
        ["Holdout Generalization", "—", "flat", "Anti-overfitting split"],
        ["Effective Cost (KV-Cache)", "—", "flat", "uncached + 0.1×cache + 4×out"],
        ["Prompt → Code Ratio", "—", "flat", "Prompt-to-Code Compilation"],
      ];
      for (const [lbl, val, cls, sub] of placeholders) {
        const card = el("div", "evo-kpi");
        card.innerHTML = `<div class="k-lbl">${lbl}</div><div class="k-row"><span class="k-val">${val}</span></div><div class="k-sub">${sub}</div>`;
        box.append(card);
      }
      return;
    }

    const seed = archive.nodes[0];
    const best = archive.nodes.find((n) => n.id === (archive.bestHoldoutId || archive.bestTrainId)) || seed;
    const trainDelta = (best.train?.passRate ?? 0) - (seed.train?.passRate ?? 0);
    const holdoutSeed = seed.holdout?.passRate ?? null;
    const holdoutBest = best.holdout?.passRate ?? null;
    const holdoutDelta = holdoutSeed != null && holdoutBest != null ? holdoutBest - holdoutSeed : null;
    const costSeed = seed.train?.effectiveCost ?? 0;
    const costBest = best.train?.effectiveCost ?? 0;
    const costPct = costSeed > 0 ? Math.round(((costBest - costSeed) / costSeed) * 100) : 0;
    const promptDelta = best.complexity.promptTokens - seed.complexity.promptTokens;
    const codePct = Math.round(best.complexity.codeRatio * 100);
    const seedCodePct = Math.round(seed.complexity.codeRatio * 100);

    const items = [
      {
        lbl: `Best Train Pass (${best.id})`,
        val: fmtPct(best.train?.passRate),
        delta: `${trainDelta >= 0 ? "+" : ""}${Math.round(trainDelta * 100)}%`,
        cls: trainDelta > 0.001 ? "good" : trainDelta < -0.001 ? "bad" : "flat",
        sub: `seed ${fmtPct(seed.train?.passRate)} · ${archive.nodes.filter((n) => n.pareto).length} Pareto / ${archive.nodes.length} nodes`,
      },
      {
        lbl: "Holdout Generalization",
        val: holdoutBest != null ? fmtPct(holdoutBest) : "N/A",
        delta: holdoutDelta != null ? `${holdoutDelta >= 0 ? "+" : ""}${Math.round(holdoutDelta * 100)}%` : "no holdout",
        cls: holdoutDelta != null ? (holdoutDelta > 0.001 ? "good" : holdoutDelta < -0.001 ? "bad" : "flat") : "flat",
        sub: holdoutSeed != null ? `seed ${fmtPct(holdoutSeed)} · ${archive.holdoutTasks.length} unseen tasks` : "Add >=4 tasks or split:holdout",
      },
      {
        lbl: "Effective Token Cost",
        val: fmtNum(costBest),
        delta: `${costPct > 0 ? "+" : ""}${costPct}%`,
        cls: costPct < -2 ? "good" : costPct > 5 ? "bad" : "flat",
        sub: `seed ${fmtNum(costSeed)} · cache ${fmtPct(best.train?.cacheHitRate)} · ${best.train?.avgSteps ?? 0} steps`,
      },
      {
        lbl: "Prompt → Code Ratio",
        val: `${codePct}%`,
        delta: `${promptDelta > 0 ? "+" : ""}${promptDelta}t prompt`,
        cls: promptDelta < 0 || codePct > seedCodePct ? "good" : promptDelta > 150 ? "bad" : "flat",
        sub: `prompt ${best.complexity.promptTokens}t · ${best.complexity.hookCount} hooks · ${best.complexity.toolCount} tools`,
      },
    ];

    for (const item of items) {
      const card = el("div", "evo-kpi");
      card.innerHTML =
        `<div class="k-lbl">${item.lbl}</div>` +
        `<div class="k-row"><span class="k-val">${item.val}</span><span class="k-delta ${item.cls}">${item.delta}</span></div>` +
        `<div class="k-sub">${item.sub}</div>`;
      box.append(card);
    }
  }

  // ---- Tooltip Helpers --------------------------------------------------------------------------
  function showTooltip(event, node) {
    const metaOp = OP_META[node.operator] || OP_META.prompt;
    const tr = node.train ? `Train ${fmtPct(node.train.passRate)} · Cost ${fmtNum(node.train.effectiveCost)}` : "Not evaluated";
    const ho = node.holdout ? ` · Holdout ${fmtPct(node.holdout.passRate)}` : "";
    tooltip.innerHTML =
      `<div class="tt-id"><span>${node.id}</span><span class="evo-pill" style="background:${metaOp.bg};color:${metaOp.color}">${metaOp.label}</span>${node.pareto ? '<span style="color:#f59e0b">★ PARETO</span>' : ""}</div>` +
      `<div class="tt-metrics">${tr}${ho} · Prompt ${node.complexity.promptTokens}t</div>` +
      `<div class="tt-hyp">${escapeHtml(node.rejectReason || node.hypothesis || "")}</div>`;
    tooltip.style.display = "block";
    moveTooltip(event);
  }
  function moveTooltip(event) {
    const x = Math.min(window.innerWidth - 330, event.clientX + 14);
    const y = Math.min(window.innerHeight - 140, event.clientY + 14);
    tooltip.style.left = `${Math.max(8, x)}px`;
    tooltip.style.top = `${Math.max(8, y)}px`;
  }
  function hideTooltip() { tooltip.style.display = "none"; }
  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  // ---- D3 Phylogenetic Evolution Tree -----------------------------------------------------------
  function renderTree() {
    const wrap = $("#evo-tree-wrap");
    const svgEl = $("#evo-tree-svg");
    wrap.querySelectorAll(".evo-empty-viz").forEach((n) => n.remove());
    if (!window.d3 || !archive || !archive.nodes.length) {
      svgEl.innerHTML = "";
      const empty = el("div", "evo-empty-viz");
      empty.innerHTML =
        `<strong>Autopoietic Harness Compiler</strong>` +
        `<p>Run closed-loop evolution over an eval suite to watch hollow diagnose failure traces, compile brittle prompt rules into 0-token deterministic <code>hooks/*.ts</code> &amp; <code>tools/*.ts</code>, and push the Pareto frontier forward.</p>`;
      wrap.append(empty);
      return;
    }

    const d3 = window.d3;
    const rect = wrap.getBoundingClientRect();
    const width = Math.max(420, rect.width || 600);
    const height = Math.max(200, rect.height || 260);
    const padX = 54;
    const padY = 28;

    const svg = d3.select(svgEl);
    svg.selectAll("*").remove();
    svg.attr("viewBox", `0 0 ${width} ${height}`);

    // Build hierarchy from archive.nodes
    const byId = new Map(archive.nodes.map((n) => [n.id, { ...n, children: [] }]));
    let rootData = null;
    for (const item of byId.values()) {
      if (item.parentId && byId.has(item.parentId)) byId.get(item.parentId).children.push(item);
      else if (!rootData) rootData = item;
    }
    if (!rootData) return;

    const root = d3.hierarchy(rootData);
    const treeLayout = d3.tree().size([Math.max(120, height - padY * 2), Math.max(160, width - padX * 2)]);
    treeLayout(root);

    const g = svg.append("g").attr("transform", `translate(${padX},${padY})`);
    const linkGen = d3.linkHorizontal().x((d) => d.y).y((d) => d.x);

    g.selectAll("path.evo-link")
      .data(root.links())
      .join("path")
      .attr("class", "evo-link")
      .attr("fill", "none")
      .attr("stroke", (d) => (d.target.data.status === "rejected" ? "var(--border)" : d.target.data.pareto ? "#f59e0b" : "var(--border-strong)"))
      .attr("stroke-width", (d) => (d.target.data.pareto ? 2.2 : 1.5))
      .attr("stroke-dasharray", (d) => (d.target.data.status === "rejected" ? "4 3" : null))
      .attr("d", linkGen);

    const nodes = g.selectAll("g.evo-node")
      .data(root.descendants())
      .join("g")
      .attr("class", "evo-node")
      .attr("transform", (d) => `translate(${d.y},${d.x})`)
      .style("cursor", "pointer")
      .on("click", (_, d) => {
        selectedNodeId = d.data.id;
        renderTree();
        renderPareto();
        renderInspector();
      })
      .on("mouseenter", (ev, d) => showTooltip(ev, d.data))
      .on("mousemove", moveTooltip)
      .on("mouseleave", hideTooltip);

    // Selection halo
    nodes.filter((d) => d.data.id === selectedNodeId)
      .append("circle")
      .attr("r", 20)
      .attr("fill", "none")
      .attr("stroke", "var(--accent)")
      .attr("stroke-width", 2.5)
      .attr("opacity", 0.85);

    // Pareto golden ring
    nodes.filter((d) => d.data.pareto)
      .append("circle")
      .attr("r", 15.5)
      .attr("fill", "none")
      .attr("stroke", "#f59e0b")
      .attr("stroke-width", 2);

    // Main node circle
    nodes.append("circle")
      .attr("r", 12)
      .attr("fill", (d) => {
        const c = (OP_META[d.data.operator] || OP_META.prompt).color;
        return d.data.status === "rejected" ? "var(--panel)" : c;
      })
      .attr("stroke", (d) => (d.data.status === "rejected" ? "var(--bad)" : "var(--bg)"))
      .attr("stroke-width", 2)
      .attr("stroke-dasharray", (d) => (d.data.status === "rejected" ? "3 2" : null));

    // Node ID inside circle
    nodes.append("text")
      .attr("text-anchor", "middle")
      .attr("dy", "0.35em")
      .attr("font-family", "var(--mono)")
      .attr("font-size", "9.5px")
      .attr("font-weight", "700")
      .attr("fill", (d) => (d.data.status === "rejected" ? "var(--bad)" : "#fff"))
      .text((d) => d.data.id);

    // Label below node: pass% + star
    nodes.append("text")
      .attr("text-anchor", "middle")
      .attr("y", 25)
      .attr("font-family", "var(--mono)")
      .attr("font-size", "10.5px")
      .attr("font-weight", "600")
      .attr("fill", (d) => (d.data.status === "rejected" ? "var(--faint)" : "var(--text)"))
      .text((d) => {
        if (d.data.status === "rejected") return "✗ rej";
        const pct = d.data.train ? `${Math.round(d.data.train.passRate * 100)}%` : "…";
        return d.data.pareto ? `★ ${pct}` : pct;
      });
  }

  // ---- D3 Live Pareto Frontier Scatter ----------------------------------------------------------
  function renderPareto() {
    const wrap = $("#evo-pareto-wrap");
    const svgEl = $("#evo-pareto-svg");
    wrap.querySelectorAll(".evo-empty-viz").forEach((n) => n.remove());
    if (!window.d3 || !archive || !archive.nodes.length) {
      svgEl.innerHTML = "";
      return;
    }

    const d3 = window.d3;
    const key = paretoSplit;
    const pts = archive.nodes.filter((n) => n.status !== "rejected" && n[key] != null);
    if (!pts.length) {
      svgEl.innerHTML = "";
      const empty = el("div", "evo-empty-viz");
      empty.innerHTML = `<p>No ${key} evaluations recorded yet${key === "holdout" ? " (holdout runs automatically on Pareto-frontier genomes when >=4 tasks or split:holdout tasks exist)" : ""}.</p>`;
      wrap.append(empty);
      return;
    }

    const rect = wrap.getBoundingClientRect();
    const width = Math.max(420, rect.width || 600);
    const height = Math.max(190, rect.height || 240);
    const m = { top: 18, right: 24, bottom: 34, left: 48 };
    const iw = width - m.left - m.right;
    const ih = height - m.top - m.bottom;

    const svg = d3.select(svgEl);
    svg.selectAll("*").remove();
    svg.attr("viewBox", `0 0 ${width} ${height}`);

    const costs = pts.map((n) => n[key].effectiveCost);
    const minCost = Math.min(...costs);
    const maxCost = Math.max(...costs);
    const costPad = Math.max(50, (maxCost - minCost) * 0.18);
    const x = d3.scaleLinear().domain([Math.max(0, minCost - costPad), maxCost + costPad]).range([0, iw]);
    const y = d3.scaleLinear().domain([0, 105]).range([ih, 0]);
    const promptExtent = d3.extent(pts, (n) => n.complexity.promptTokens);
    const rScale = d3.scaleSqrt().domain([Math.max(1, promptExtent[0] || 1), Math.max(200, promptExtent[1] || 200)]).range([6, 13]);

    const g = svg.append("g").attr("transform", `translate(${m.left},${m.top})`);

    // Subtle gridlines
    g.append("g")
      .attr("stroke", "var(--border)")
      .attr("stroke-opacity", 0.65)
      .selectAll("line")
      .data([0, 25, 50, 75, 100])
      .join("line")
      .attr("x1", 0).attr("x2", iw)
      .attr("y1", (d) => y(d)).attr("y2", (d) => y(d));

    // Axes
    const xAxis = g.append("g").attr("transform", `translate(0,${ih})`).call(d3.axisBottom(x).ticks(5).tickFormat(d3.format("~s")));
    const yAxis = g.append("g").call(d3.axisLeft(y).tickValues([0, 25, 50, 75, 100]).tickFormat((d) => `${d}%`));
    xAxis.selectAll("text").attr("fill", "var(--muted)").attr("font-family", "var(--mono)").attr("font-size", "10.5px");
    yAxis.selectAll("text").attr("fill", "var(--muted)").attr("font-family", "var(--mono)").attr("font-size", "10.5px");
    xAxis.selectAll("path,line").attr("stroke", "var(--border-strong)");
    yAxis.selectAll("path,line").attr("stroke", "var(--border-strong)");

    g.append("text")
      .attr("x", iw / 2).attr("y", ih + 29).attr("text-anchor", "middle")
      .attr("fill", "var(--faint)").attr("font-size", "10.5px").attr("font-family", "var(--mono)")
      .text("← cheaper (Effective Token Cost with KV-Cache)");

    // Compute 2D Pareto frontier curve for this split
    const frontier = pts
      .filter((a) => !pts.some((b) =>
        b.id !== a.id &&
        b[key].passRate >= a[key].passRate - 1e-6 &&
        b[key].effectiveCost <= a[key].effectiveCost + 1 &&
        (b[key].passRate > a[key].passRate + 1e-6 || b[key].effectiveCost < a[key].effectiveCost - 1),
      ))
      .sort((a, b) => a[key].effectiveCost - b[key].effectiveCost);

    if (frontier.length >= 2) {
      const line = d3.line().curve(d3.curveStepAfter).x((d) => x(d[key].effectiveCost)).y((d) => y(d[key].passRate * 100));
      g.append("path")
        .datum(frontier)
        .attr("fill", "none")
        .attr("stroke", "#f59e0b")
        .attr("stroke-width", 2)
        .attr("stroke-dasharray", "5 3")
        .attr("opacity", 0.85)
        .attr("d", line);
    }

    // Parent -> child trajectory vectors
    const byId = new Map(pts.map((n) => [n.id, n]));
    for (const child of pts) {
      const parent = child.parentId ? byId.get(child.parentId) : null;
      if (!parent) continue;
      g.append("line")
        .attr("x1", x(parent[key].effectiveCost))
        .attr("y1", y(parent[key].passRate * 100))
        .attr("x2", x(child[key].effectiveCost))
        .attr("y2", y(child[key].passRate * 100))
        .attr("stroke", "var(--border-strong)")
        .attr("stroke-width", 1.1)
        .attr("opacity", 0.55);
    }

    // Genome bubbles
    const dots = g.selectAll("g.evo-dot")
      .data(pts)
      .join("g")
      .attr("class", "evo-dot")
      .attr("transform", (d) => `translate(${x(d[key].effectiveCost)},${y(d[key].passRate * 100)})`)
      .style("cursor", "pointer")
      .on("click", (_, d) => {
        selectedNodeId = d.id;
        renderTree();
        renderPareto();
        renderInspector();
      })
      .on("mouseenter", (ev, d) => showTooltip(ev, d))
      .on("mousemove", moveTooltip)
      .on("mouseleave", hideTooltip);

    dots.filter((d) => d.id === selectedNodeId)
      .append("circle")
      .attr("r", (d) => rScale(d.complexity.promptTokens) + 5)
      .attr("fill", "none")
      .attr("stroke", "var(--accent)")
      .attr("stroke-width", 2.2);

    dots.append("circle")
      .attr("r", (d) => rScale(d.complexity.promptTokens))
      .attr("fill", (d) => (OP_META[d.operator] || OP_META.prompt).color)
      .attr("fill-opacity", 0.88)
      .attr("stroke", (d) => (d.pareto ? "#f59e0b" : "var(--bg)"))
      .attr("stroke-width", (d) => (d.pareto ? 2.4 : 1.5));

    dots.append("text")
      .attr("x", (d) => rScale(d.complexity.promptTokens) + 4)
      .attr("dy", "0.35em")
      .attr("font-family", "var(--mono)")
      .attr("font-size", "10.5px")
      .attr("font-weight", "650")
      .attr("fill", "var(--text)")
      .text((d) => d.id);
  }

  // ---- Right Inspector Pane ---------------------------------------------------------------------
  function renderInspector() {
    const head = $("#evo-ins-head");
    const body = $("#evo-ins-body");
    head.replaceChildren();
    body.replaceChildren();

    if (!archive || !archive.nodes.length) {
      head.innerHTML = `<div style="font-size:13px;color:var(--muted)">No genome selected. Start an evolution run or select a previous run above.</div>`;
      return;
    }
    const node = archive.nodes.find((n) => n.id === selectedNodeId) || archive.nodes[0];
    const parent = node.parentId ? archive.nodes.find((n) => n.id === node.parentId) : null;
    const op = OP_META[node.operator] || OP_META.prompt;

    const statusPill =
      node.status === "rejected"
        ? `<span class="evo-pill rejected">REJECTED</span>`
        : node.pareto
          ? `<span class="evo-pill pareto">★ PARETO</span>`
          : node.status === "stepping_stone"
            ? `<span class="evo-pill stepping">STEPPING STONE</span>`
            : `<span class="evo-pill" style="background:var(--hover);color:var(--muted)">${node.status.toUpperCase()}</span>`;

    const antiPill = node.antiCheat?.passed
      ? `<span class="evo-pill clean" title="No task hardcoding, check leakage, or prompt bloat detected">✓ Anti-Cheat Clean</span>`
      : `<span class="evo-pill flagged" title="${escapeHtml((node.antiCheat?.flags || []).join("; "))}">⚠ Overfit Flagged</span>`;

    const c = node.complexity;
    const total = Math.max(1, c.totalBytes);
    const pPct = Math.round((Math.max(0, total - c.toolBytes - c.hookBytes - c.policyBytes) / total) * 100);
    const tPct = Math.round((c.toolBytes / total) * 100);
    const hPct = Math.round((c.hookBytes / total) * 100);
    const polPct = Math.max(0, 100 - pPct - tPct - hPct);

    head.innerHTML = `
      <div class="evo-ins-top">
        <span class="evo-node-id">${node.id}</span>
        <span class="evo-pill" style="background:${op.bg};color:${op.color}">${op.label}</span>
        ${statusPill}
        ${antiPill}
        <span class="evo-grow"></span>
        ${node.status !== "rejected" ? `<button type="button" class="evo-btn primary" id="evo-promote-open">Promote</button>` : ""}
      </div>
      <div class="evo-gene-bar" title="Genome byte composition: Prompt (amber) · Tools (cyan) · Hooks (violet) · Policy (teal)">
        <div style="width:${pPct}%;background:#f59e0b"></div>
        <div style="width:${tPct}%;background:#06b6d4"></div>
        <div style="width:${hPct}%;background:#8b5cf6"></div>
        <div style="width:${polPct}%;background:#14b8a6"></div>
      </div>
      <div class="evo-gene-stats">
        <span>gen ${node.generation}${parent ? ` ← ${parent.id}` : ""}</span>
        <span>prompt ${c.promptTokens}t${node.antiCheat?.promptTokenDelta ? ` (${node.antiCheat.promptTokenDelta > 0 ? "+" : ""}${node.antiCheat.promptTokenDelta}t)` : ""}</span>
        <span>${c.hookCount} hooks · ${c.toolCount} tools</span>
        <span>code ${Math.round(c.codeRatio * 100)}%</span>
        <span>critic: ${node.critic}</span>
      </div>
      <div class="evo-hyp-box">
        <div class="h-title">Causal Hypothesis</div>
        <div>${escapeHtml(node.hypothesis || "—")}</div>
        ${node.diagnosis ? `<div class="h-diag"><strong>Diagnosis:</strong> ${escapeHtml(node.diagnosis)}</div>` : ""}
      </div>
      ${node.rejectReason ? `<div class="evo-reject-banner">Rejected: ${escapeHtml(node.rejectReason)}</div>` : ""}
    `;

    const promoteBtn = $("#evo-promote-open", head);
    if (promoteBtn) promoteBtn.onclick = () => openPromoteModal(node);

    // Sub-tab body
    if (inspectorTab === "autopsy") {
      renderAutopsyTab(body, node, parent);
    } else if (inspectorTab === "diff") {
      renderDiffTab(body, node);
    } else {
      renderLogTab(body);
    }
  }

  function renderAutopsyTab(body, node, parent) {
    const sections = [
      { label: "train", summary: node.train, parentSummary: parent?.train || null },
      { label: "holdout", summary: node.holdout, parentSummary: parent?.holdout || null },
    ];
    let any = false;
    for (const sec of sections) {
      if (!sec.summary) continue;
      for (const [taskName, out] of Object.entries(sec.summary.perTask || {})) {
        any = true;
        const prev = sec.parentSummary?.perTask?.[taskName];
        let flip = "";
        if (prev && out.passRate > prev.passRate + 1e-6) flip = `<span class="evo-flip-gain">+GAINED</span>`;
        else if (prev && out.passRate < prev.passRate - 1e-6) flip = `<span class="evo-flip-loss">-LOST</span>`;
        const ok = out.passRate >= 1;
        const row = el("div", "evo-task-row");
        const head = el("div", "evo-task-head");
        head.innerHTML =
          `<span style="color:${ok ? "var(--ok)" : "var(--bad)"};font-weight:700">${ok ? "✓" : "✗"}</span>` +
          `<span class="evo-task-name">${escapeHtml(taskName)}</span>` +
          `<span class="evo-task-split">${sec.label}</span>` +
          flip +
          `<span class="evo-task-stat"><span>${out.passed}/${out.total}</span><span>${out.steps}st</span><span>${fmtNum(out.effectiveCost)}c</span><span>${Math.round(out.cacheHitRate * 100)}%⚡</span></span>`;
        head.onclick = () => row.classList.toggle("open");

        const traceText = (out.trace || [])
          .map((s) => `step ${s.step}: ${(s.tools || []).map((t) => `${t.name}(${t.preview})${t.error ? " [ERR]" : ""}`).join(", ")}`)
          .join("\n");
        const detail = el("div", "evo-task-detail");
        const chunks = [];
        if (out.error) chunks.push(`Error: ${out.error}`);
        if (traceText) chunks.push(`Tool Trace:\n${traceText}`);
        if (out.checkOutput) chunks.push(`Check Output:\n${out.checkOutput}`);
        detail.textContent = chunks.join("\n\n") || "(no trace recorded)";
        row.append(head, detail);
        body.append(row);
      }
    }
    if (!any) {
      body.append(el("div", null, "No evaluation results for this genome (rejected before evaluation or still running)."));
    }
  }

  function renderDiffTab(body, node) {
    if (!node.diff || !node.diff.length) {
      body.append(el("div", null, node.operator === "seed" ? "Seed baseline genome (no parent diff)." : "No file differences."));
      return;
    }
    for (const file of node.diff) {
      const card = el("div", "evo-diff-file");
      const op = OP_META[file.layer] || OP_META.prompt;
      const head = el("div", "evo-diff-head");
      head.innerHTML =
        `<span class="evo-pill" style="background:${op.bg};color:${op.color}">${file.layer}</span>` +
        `<span>${escapeHtml(file.path)}</span>` +
        `<span style="margin-left:auto;color:var(--faint);font-size:11px">${file.status}</span>`;
      const pre = el("pre", "evo-diff-pre");
      for (const line of String(file.diff || "").split("\n")) {
        const d = el("div", null, line);
        if (line.startsWith("+") && !line.startsWith("+++")) d.className = "add";
        else if (line.startsWith("-") && !line.startsWith("---")) d.className = "del";
        else if (line.startsWith("@@")) d.className = "hunk";
        pre.append(d);
      }
      card.append(head, pre);
      body.append(card);
    }
  }

  function renderLogTab(body) {
    const logs = [...(archive?.log || [])].reverse();
    if (!logs.length) {
      body.append(el("div", null, "No log entries yet."));
      return;
    }
    for (const entry of logs) {
      const row = el("div", "evo-hyp-box");
      row.innerHTML =
        `<div class="h-title">gen ${entry.gen} · ${escapeHtml(entry.phase)} · ${new Date(entry.at).toLocaleTimeString()}</div>` +
        `<div>${escapeHtml(entry.text)}</div>`;
      body.append(row);
    }
  }

  function renderTicker() {
    const tag = $("#evo-phase-tag");
    const txt = $("#evo-phase-text");
    const last = archive?.log?.[archive.log.length - 1];
    if (!last) {
      tag.textContent = archive?.status?.toUpperCase() || "READY";
      txt.textContent = "Select an eval suite and press ▶ Evolve to start closed-loop harness compilation.";
      return;
    }
    tag.textContent = `GEN ${last.gen} · ${last.phase}`;
    txt.textContent = last.text;
  }

  function renderVisuals() {
    renderTree();
    renderPareto();
  }

  function renderAll() {
    syncHeaderLive();
    renderKpis();
    renderVisuals();
    renderInspector();
    renderTicker();
  }

  // ---- Wire Controls ----------------------------------------------------------------------------
  $("#evo-run-sel").onchange = (e) => {
    if (e.target.value) loadRun(e.target.value);
  };
  $("#evo-split-seg").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-split]");
    if (!btn) return;
    paretoSplit = btn.dataset.split;
    $("#evo-split-seg").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
    renderPareto();
  });
  $("#evo-ins-tabs").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-tab]");
    if (!btn) return;
    inspectorTab = btn.dataset.tab;
    $("#evo-ins-tabs").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
    renderInspector();
  });

  $("#evo-start-btn").onclick = async () => {
    const payload = {
      evalDir: $("#evo-suite-sel").value || "evals",
      baseProfile: $("#evo-prof-sel").value || "default",
      mode: $("#evo-mode-sel").value || "full",
      critic: $("#evo-critic-sel").value || "hollow",
      generations: Math.max(1, Number($("#evo-gens").value) || 3),
      branches: Math.max(1, Number($("#evo-branches").value) || 2),
      concurrency: 2,
    };
    try {
      await app.api("/api/evolve/start", payload);
      meta.running = true;
      syncHeaderLive();
      app.toast(`Started ${payload.mode} evolution on ${payload.evalDir}`);
    } catch (e) {
      app.toast(e.message);
    }
  };

  $("#evo-stop-btn").onclick = async () => {
    try {
      await app.api("/api/evolve/stop", {});
      app.toast("Stopping evolution run…");
    } catch (e) {
      app.toast(e.message);
    }
  };

  // ---- Promote Modal ----------------------------------------------------------------------------
  let promoteTargetNode = null;
  function openPromoteModal(node) {
    promoteTargetNode = node;
    $("#evo-promote-title").textContent = `Promote ${node.id} (${node.operator})`;
    $("#evo-promote-name").value = `${archive.baseProfile}-evo-${node.id}`;
    promoteModal.classList.add("show");
  }
  $("#evo-promote-close").onclick = () => promoteModal.classList.remove("show");
  promoteModal.onclick = (e) => { if (e.target === promoteModal) promoteModal.classList.remove("show"); };
  $("#evo-promote-confirm").onclick = async () => {
    if (!archive || !promoteTargetNode) return;
    const profile = $("#evo-promote-name").value.trim();
    const activate = $("#evo-promote-activate").checked;
    if (!profile) return app.toast("Enter a target profile name.");
    try {
      const res = await app.api("/api/evolve/promote", {
        runId: archive.id,
        nodeId: promoteTargetNode.id,
        profile,
        activate,
      });
      archive = res.archive;
      if (res.state) app.setState(res.state);
      promoteModal.classList.remove("show");
      await refreshRuns(archive.id);
      app.toast(`Promoted ${promoteTargetNode.id} to profile '${res.profile}'`);
    } catch (e) {
      app.toast(e.message);
    }
  };

  // ---- Distill Modal ----------------------------------------------------------------------------
  function openDistillModal() {
    $("#evo-distill-out").replaceChildren();
    $("#evo-distill-open-lab").style.display = "none";
    distillModal.classList.add("show");
    $("#evo-distill-note").focus();
  }
  distillHeaderBtn.onclick = openDistillModal;
  $("#evo-distill-lab-btn").onclick = openDistillModal;
  $("#evo-distill-close").onclick = () => distillModal.classList.remove("show");
  distillModal.onclick = (e) => { if (e.target === distillModal) distillModal.classList.remove("show"); };
  $("#evo-distill-open-lab").onclick = () => {
    distillModal.classList.remove("show");
    setMode("lab");
  };
  $("#evo-distill-run").onclick = async () => {
    const btn = $("#evo-distill-run");
    const out = $("#evo-distill-out");
    btn.disabled = true;
    btn.textContent = "Distilling & Verifying…";
    out.innerHTML = `<div style="font-size:12.5px;color:var(--muted)">Synthesizing sandbox eval and running Validity Gate…</div>`;
    try {
      const res = await app.api("/api/distill", {
        note: $("#evo-distill-note").value,
        split: $("#evo-distill-split").value,
        verifyBaseline: $("#evo-distill-verify").checked,
      });
      const v = res.validity || {};
      const badge = res.saved
        ? `<span class="evo-pill clean">✓ SAVED: ${escapeHtml(res.file || "")}</span>`
        : `<span class="evo-pill rejected">✗ REJECTED BY VALIDITY GATE</span>`;
      out.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
          ${badge}
          <span class="evo-pill" style="background:var(--hover);color:var(--muted)">setup: ${v.setupOk ? "OK" : "FAIL"}</span>
          <span class="evo-pill" style="background:var(--hover);color:var(--muted)">check fails on base: ${v.checkFailsOnBase ? "YES" : "NO"}</span>
          ${v.baselineTested ? `<span class="evo-pill" style="background:var(--hover);color:var(--muted)">baseline: ${v.baselinePassed ? "PASS" : "FAIL"}</span>` : ""}
        </div>
        ${v.reason ? `<div class="evo-reject-banner" style="margin-bottom:8px">${escapeHtml(v.reason)}</div>` : ""}
        <div style="font-size:12px;color:var(--muted);margin-bottom:6px"><strong>Failure Mode:</strong> ${escapeHtml(res.draft?.failureMode || "")}</div>
        <pre>${escapeHtml(res.markdown || "")}</pre>
      `;
      if (res.saved) {
        $("#evo-distill-open-lab").style.display = "inline-flex";
        await refreshRuns();
      }
    } catch (e) {
      out.innerHTML = `<div class="evo-reject-banner">${escapeHtml(e.message)}</div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = "Distill & Verify";
    }
  };

  // ---- Live SSE Listener ------------------------------------------------------------------------
  window.addEventListener("hollow-sse", (ev) => {
    const data = ev.detail;
    if (!data || data.type !== "evolve_event") return;
    if (data.kind === "error") {
      meta.running = false;
      syncHeaderLive();
      app.toast(`Evolution error: ${data.error}`);
      return;
    }
    if (data.archive) {
      archive = data.archive;
      meta.running = archive.status === "running";
      meta.activeId = meta.running ? archive.id : null;
      if (data.kind === "node" && data.node) selectedNodeId = data.node.id;
      if (data.kind === "start" || data.kind === "done") {
        refreshRuns(archive.id);
      } else {
        renderAll();
      }
    }
  });

  // Re-render responsive D3 SVGs on resize
  const ro = new ResizeObserver(() => {
    if (mode === "lab" && archive) renderVisuals();
  });
  ro.observe(lab);

  // Initial load: honor saved mode, or default to Lab if evolution runs already exist!
  (async () => {
    try {
      meta = await app.api("/api/evolve/runs");
      syncHeaderLive();
      renderSelectors();
      const hasSaved = (() => { try { return Boolean(localStorage.getItem(MODE_KEY)); } catch { return false; } })();
      if (!hasSaved && (meta.running || meta.runs.length > 0)) mode = "lab";
      setMode(mode);
    } catch {
      setMode(mode);
    }
  })();

  window.hollowEvo = { setMode, openDistillModal, refreshRuns };
})();
