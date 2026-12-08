(() => {
  "use strict";

  const STYLE = `
/* ---- Hollow Working Memory (RAM) Workbench ---- */
:root {
  --ram-dock-w: 344px;
  --ram-sys: #64748b;
  --ram-pin: #d97706;
  --ram-live: #0d9488;
  --ram-user: var(--accent);
  --ram-asst: #1d9052;
  --ram-tool: #e05d44;
  --ram-cache: #16a34a;
}
:root[data-theme=dark], :root:not([data-theme=light]) {
  --ram-live: #2dd4bf;
  --ram-pin: #f59e0b;
  --ram-asst: #4ccb82;
  --ram-tool: #f2775f;
  --ram-cache: #4ade80;
}
@media (prefers-color-scheme: light) {
  :root:not([data-theme=dark]) {
    --ram-live: #0d9488;
    --ram-pin: #d97706;
    --ram-asst: #1d9052;
    --ram-tool: #d1432b;
    --ram-cache: #15803d;
  }
}

/* Header RAM pill */
#ram-toggle {
  display: inline-flex; align-items: center; gap: 6px;
  height: 32px; padding: 0 10px; border-radius: 8px;
  border: 1px solid var(--border); background: var(--raised);
  font: 550 12px/1 var(--mono); color: var(--text);
  transition: border-color .15s, background .15s, color .15s;
}
#ram-toggle:hover { border-color: var(--accent); color: var(--accent-text); }
#ram-toggle.open { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-text); }
#ram-toggle .ram-badge {
  padding: 1px 6px; border-radius: 99px; font-size: 10.5px;
  background: color-mix(in srgb, var(--ram-live) 16%, transparent);
  color: var(--ram-live);
}
#ram-toggle .ram-cache-mini {
  color: var(--ram-cache); font-size: 11px;
}

/* Workspace split: main scroll + collapsible right RAM dock */
#ram-stage {
  flex: 1; min-height: 0; display: flex; position: relative; overflow: hidden;
}
#ram-stage > #scroll { flex: 1; min-width: 0; }

/* Live RAM Flamebar Ribbon */
#ram-ribbon {
  display: flex; align-items: center; gap: 10px;
  padding: 7px 16px; border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--panel) 65%, var(--bg));
  font: 500 11.5px/1.2 var(--mono); color: var(--muted);
  position: relative; z-index: 5; flex: none;
}
#ram-ribbon.empty-ram { display: none; }
.ram-flame-wrap {
  flex: 1; min-width: 140px; display: flex; flex-direction: column; gap: 4px;
}
.ram-flame-meta {
  display: flex; align-items: center; gap: 10px; font-size: 11px; flex-wrap: wrap;
}
.ram-flame-meta strong { color: var(--text); font-weight: 650; }
.ram-cache-pill {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 1px 7px; border-radius: 99px;
  background: color-mix(in srgb, var(--ram-cache) 14%, transparent);
  color: var(--ram-cache); font-size: 10.5px; font-weight: 600;
}
.ram-saved-pill {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 1px 7px; border-radius: 99px;
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent-text); font-size: 10.5px;
}
.ram-bar {
  position: relative; height: 11px; border-radius: 6px;
  background: var(--border); overflow: visible;
  display: flex; gap: 1.5px; padding: 1.5px;
}
.ram-seg {
  height: 100%; border-radius: 4px; min-width: 4px; cursor: pointer;
  position: relative; transition: transform .12s ease, opacity .15s ease, filter .15s ease;
  opacity: .9;
}
.ram-seg:hover { transform: scaleY(1.38); opacity: 1; z-index: 4; filter: brightness(1.08); }
.ram-seg[data-kind=system] { background: var(--ram-sys); }
.ram-seg[data-kind=pinned_ram] { background: var(--ram-pin); }
.ram-seg[data-kind=live_ram] { background: var(--ram-live); }
.ram-seg[data-kind=user] { background: var(--ram-user); }
.ram-seg[data-kind=note] { background: var(--ram-pin); }
.ram-seg[data-kind=assistant] { background: var(--ram-asst); }
.ram-seg[data-kind=tool] { background: var(--ram-tool); }
.ram-seg.muted {
  opacity: .34;
  background-image: repeating-linear-gradient(
    -45deg,
    transparent 0 3px,
    color-mix(in srgb, var(--bg) 75%, transparent) 3px 6px
  );
}
.ram-seg.cached::after {
  content: ""; position: absolute; left: 0; right: 0; bottom: -3px; height: 2px;
  background: var(--ram-cache); border-radius: 1px; opacity: .75;
}
.ram-frontier-pin {
  position: absolute; top: -4px; bottom: -4px; width: 2px;
  background: var(--ram-cache); border-radius: 2px; pointer-events: none; z-index: 5;
  box-shadow: 0 0 8px color-mix(in srgb, var(--ram-cache) 65%, transparent);
}
.ram-ribbon-acts {
  display: flex; align-items: center; gap: 6px; flex: none;
}
.ram-chip-btn {
  border: 1px solid var(--border); background: var(--raised); color: var(--muted);
  border-radius: 7px; padding: 4px 8px; font: 550 11px/1 var(--mono);
  display: inline-flex; align-items: center; gap: 5px; white-space: nowrap;
  transition: border-color .15s, color .15s, background .15s;
}
.ram-chip-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--text); }
.ram-chip-btn.active { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-text); }
.ram-chip-btn.warn {
  border-color: color-mix(in srgb, var(--warn) 45%, var(--border));
  color: var(--warn); background: color-mix(in srgb, var(--warn) 9%, var(--raised));
}
.ram-chip-btn.warn:hover:not(:disabled) { border-color: var(--warn); }

/* Floating tooltip for Flamebar segments */
#ram-tip {
  position: fixed; z-index: 60; pointer-events: none;
  max-width: 320px; padding: 8px 10px; border-radius: 10px;
  border: 1px solid var(--border-strong); background: var(--raised); color: var(--text);
  box-shadow: var(--shadow-pop); font: 12px/1.45 var(--sans);
  opacity: 0; transform: translateY(4px); transition: opacity .1s, transform .1s;
}
#ram-tip.show { opacity: 1; transform: translateY(0); }
#ram-tip .tip-head { display: flex; align-items: center; gap: 6px; font: 650 11.5px var(--mono); margin-bottom: 4px; }
#ram-tip .tip-tag { padding: 1px 6px; border-radius: 99px; font-size: 10px; }
#ram-tip .tip-tag.cached { background: color-mix(in srgb, var(--ram-cache) 15%, transparent); color: var(--ram-cache); }
#ram-tip .tip-tag.fresh { background: color-mix(in srgb, var(--accent) 14%, transparent); color: var(--accent-text); }
#ram-tip .tip-tag.muted { background: var(--panel); color: var(--faint); }
#ram-tip .tip-prev { color: var(--muted); font-size: 11.5px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
#ram-tip .tip-hint { margin-top: 5px; font: 10.5px var(--mono); color: var(--faint); }

/* Right Working Memory Dock */
#ram-dock {
  width: var(--ram-dock-w); flex: none; display: flex; flex-direction: column;
  background: var(--panel); border-left: 1px solid var(--border);
  min-height: 0; overflow: hidden;
  transition: margin-right .22s cubic-bezier(.2, .8, .2, 1), opacity .18s ease;
}
:root[data-ram-dock=closed] #ram-dock {
  margin-right: calc(-1 * var(--ram-dock-w)); opacity: 0; pointer-events: none;
}
.ram-dock-head {
  padding: 12px 14px 10px; border-bottom: 1px solid var(--border);
  display: flex; align-items: center; gap: 8px;
}
.ram-dock-head h3 { margin: 0; font: 650 13px var(--mono); letter-spacing: .04em; text-transform: uppercase; color: var(--text); }
.ram-dock-head .spacer { flex: 1; }
.ram-dock-body { flex: 1; overflow-y: auto; padding: 12px 12px 24px; display: flex; flex-direction: column; gap: 16px; }

.ram-kpis {
  display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px;
}
.ram-kpi {
  padding: 8px 9px; border-radius: 9px; border: 1px solid var(--border); background: var(--raised);
  display: flex; flex-direction: column; gap: 2px;
}
.ram-kpi span { font: 600 9.5px var(--mono); text-transform: uppercase; letter-spacing: .06em; color: var(--faint); }
.ram-kpi strong { font: 650 14px var(--mono); color: var(--text); font-variant-numeric: tabular-nums; }
.ram-kpi.cache strong { color: var(--ram-cache); }
.ram-kpi.saved strong { color: var(--accent-text); }

.ram-sec-head {
  display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 7px;
}
.ram-sec-head h4 {
  margin: 0; font: 650 10.5px var(--mono); text-transform: uppercase; letter-spacing: .08em; color: var(--faint);
  display: inline-flex; align-items: center; gap: 6px;
}
.ram-sec-dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; }
.ram-sec-dot.live { background: var(--ram-live); }
.ram-sec-dot.pin { background: var(--ram-pin); }

/* Mount file picker */
.ram-mount-box { position: relative; margin-bottom: 8px; }
.ram-mount-input {
  width: 100%; padding: 7px 10px; border-radius: 8px;
  border: 1px solid var(--border); background: var(--raised);
  font: 12.5px var(--mono); color: var(--text);
}
.ram-mount-input:focus { outline: 0; border-color: var(--accent); }
.ram-mount-input::placeholder { color: var(--faint); font-family: var(--sans); }
.ram-file-pop {
  display: none; position: absolute; left: 0; right: 0; top: calc(100% + 4px); z-index: 25;
  max-height: 220px; overflow-y: auto; border-radius: 9px;
  border: 1px solid var(--border-strong); background: var(--raised); box-shadow: var(--shadow-pop);
  padding: 4px;
}
.ram-file-pop.show { display: block; }
.ram-file-opt {
  width: 100%; border: 0; background: none; text-align: left;
  padding: 6px 8px; border-radius: 6px; font: 12px var(--mono); color: var(--text);
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
}
.ram-file-opt:hover, .ram-file-opt.focus { background: var(--accent-soft); color: var(--accent-text); }
.ram-file-opt .dir { color: var(--faint); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* Slot cards */
.ram-slots { display: flex; flex-direction: column; gap: 7px; }
.ram-empty-hint {
  padding: 10px 11px; border: 1px dashed var(--border-strong); border-radius: 9px;
  font-size: 12px; color: var(--faint); line-height: 1.45;
}
.ram-slot {
  border: 1px solid var(--border); border-radius: 10px; background: var(--raised);
  padding: 8px 10px; display: flex; flex-direction: column; gap: 6px;
  transition: border-color .15s, opacity .15s;
}
.ram-slot:hover { border-color: var(--border-strong); }
.ram-slot.muted { opacity: .55; border-style: dashed; }
.ram-slot-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.ram-slot-title {
  font: 600 12.5px var(--mono); color: var(--text);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0;
}
.ram-slot-tok { font: 600 11px var(--mono); color: var(--muted); flex: none; }
.ram-slot-sub {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  font: 11px var(--mono); color: var(--faint);
}
.ram-pill {
  padding: 1px 6px; border-radius: 99px; font-size: 10px; font-weight: 600;
  background: var(--panel); color: var(--muted); border: 1px solid var(--border);
}
.ram-pill.live { color: var(--ram-live); border-color: color-mix(in srgb, var(--ram-live) 35%, var(--border)); background: color-mix(in srgb, var(--ram-live) 10%, transparent); }
.ram-pill.pin { color: var(--ram-pin); border-color: color-mix(in srgb, var(--ram-pin) 35%, var(--border)); background: color-mix(in srgb, var(--ram-pin) 10%, transparent); }
.ram-pill.cached { color: var(--ram-cache); border-color: color-mix(in srgb, var(--ram-cache) 35%, var(--border)); }
.ram-pill.bad { color: var(--bad); border-color: color-mix(in srgb, var(--bad) 35%, var(--border)); }
.ram-slot-acts { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.ram-mini-btn {
  border: 1px solid var(--border); background: none; border-radius: 6px;
  padding: 2px 7px; font: 550 10.5px var(--mono); color: var(--muted);
  transition: color .12s, border-color .12s, background .12s;
}
.ram-mini-btn:hover:not(:disabled) { color: var(--text); border-color: var(--border-strong); background: var(--hover); }
.ram-mini-btn.danger:hover:not(:disabled) { color: var(--bad); border-color: var(--bad); }
.ram-slot-preview {
  margin: 0; padding: 7px 9px; border-radius: 7px; background: var(--code);
  border: 1px solid var(--border); font: 11px/1.45 var(--mono); color: var(--muted);
  max-height: 180px; overflow: auto; white-space: pre;
}

/* Note editor inside dock */
.ram-note-form {
  border: 1px solid color-mix(in srgb, var(--ram-pin) 45%, var(--border));
  border-radius: 10px; background: var(--raised); padding: 9px;
  display: flex; flex-direction: column; gap: 7px;
}
.ram-note-form input, .ram-note-form textarea {
  width: 100%; border: 1px solid var(--border); border-radius: 7px;
  background: var(--bg); padding: 6px 8px; font-size: 12.5px; color: var(--text);
}
.ram-note-form textarea { min-height: 76px; resize: vertical; font-family: var(--mono); font-size: 12px; line-height: 1.45; }
.ram-note-form .row { display: flex; gap: 6px; justify-content: flex-end; }

/* Hygiene buttons */
.ram-hygiene { display: flex; flex-direction: column; gap: 6px; }
.ram-hygiene-btn {
  width: 100%; text-align: left; padding: 8px 10px; border-radius: 9px;
  border: 1px solid var(--border); background: var(--raised);
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  font-size: 12.5px; color: var(--text); transition: border-color .15s, background .15s;
}
.ram-hygiene-btn:hover:not(:disabled) { border-color: var(--accent); background: var(--hover); }
.ram-hygiene-btn small { font: 600 11px var(--mono); color: var(--accent-text); }

/* ---- Inline WYSIWYG block overlays inside #transcript ---- */
.ram-block-wrap {
  position: relative; transition: opacity .15s, background .25s, box-shadow .25s;
  border-radius: 10px;
}
.ram-block-wrap.ram-flash {
  box-shadow: 0 0 0 2px var(--accent), 0 0 22px color-mix(in srgb, var(--accent) 24%, transparent);
}
.ram-block-wrap.ram-muted > :not(.ram-bar-inline):not(.ram-muted-banner):not(.ram-inline-editor) {
  opacity: .34;
  filter: grayscale(.45);
}
.ram-block-wrap.ram-muted details.tool { border-style: dashed; }
.ram-block-wrap.ram-selected {
  outline: 2px solid var(--accent); outline-offset: 4px;
  background: color-mix(in srgb, var(--accent) 6%, transparent);
}
.ram-bar-inline {
  display: flex; align-items: center; gap: 5px; flex-wrap: wrap;
  margin: 2px 0 4px; font: 550 10.5px var(--mono); color: var(--faint);
  opacity: .52; transition: opacity .15s;
}
.ram-block-wrap:hover > .ram-bar-inline,
.ram-block-wrap:focus-within > .ram-bar-inline,
.ram-block-wrap.ram-muted > .ram-bar-inline,
body.ram-select-mode .ram-bar-inline { opacity: 1; }
body.busy .ram-bar-inline button { pointer-events: none; opacity: .45; }

.ram-tok-chip {
  padding: 1px 6px; border-radius: 99px; background: var(--panel);
  border: 1px solid var(--border); color: var(--muted);
}
.ram-tok-chip.heavy {
  color: var(--warn); border-color: color-mix(in srgb, var(--warn) 40%, var(--border));
  background: color-mix(in srgb, var(--warn) 10%, transparent);
}
.ram-tok-chip.cached {
  border-color: color-mix(in srgb, var(--ram-cache) 38%, var(--border));
}
.ram-tok-chip.cached::before { content: "⚡ "; color: var(--ram-cache); }

.ram-blk-btn {
  border: 1px solid transparent; background: none; border-radius: 6px;
  padding: 1px 6px; font: 550 10.5px var(--mono); color: var(--muted);
  transition: color .12s, border-color .12s, background .12s;
}
.ram-blk-btn:hover { color: var(--text); border-color: var(--border); background: var(--hover); }
.ram-blk-btn.live-mount {
  color: var(--ram-live); border-color: color-mix(in srgb, var(--ram-live) 35%, var(--border));
  background: color-mix(in srgb, var(--ram-live) 8%, transparent);
}
.ram-blk-btn.live-mount:hover { background: color-mix(in srgb, var(--ram-live) 16%, transparent); }
.ram-blk-btn.danger:hover { color: var(--bad); border-color: color-mix(in srgb, var(--bad) 45%, var(--border)); }

.ram-muted-banner {
  display: flex; align-items: center; gap: 8px; padding: 5px 10px; margin: 4px 0 6px;
  border-radius: 8px; border: 1px dashed var(--border-strong);
  background: color-mix(in srgb, var(--panel) 80%, transparent);
  font: 11.5px var(--mono); color: var(--muted);
}
.ram-muted-banner .spacer { flex: 1; }

.ram-inline-editor {
  margin: 6px 0 10px; padding: 10px; border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--accent) 55%, var(--border));
  background: var(--raised); box-shadow: var(--shadow);
  display: flex; flex-direction: column; gap: 8px;
}
.ram-inline-editor textarea {
  width: 100%; min-height: 110px; max-height: 45vh; resize: vertical;
  border: 1px solid var(--border); border-radius: 7px; padding: 8px;
  background: var(--bg); font: 12.5px/1.5 var(--mono); color: var(--text);
}
.ram-inline-editor .row {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  font: 11px var(--mono); color: var(--muted);
}

/* Cache Frontier Divider inside transcript */
.ram-frontier-line {
  display: flex; align-items: center; gap: 10px; margin: 18px 0;
  font: 600 10.5px var(--mono); color: var(--ram-cache); letter-spacing: .04em;
  user-select: none;
}
.ram-frontier-line::before, .ram-frontier-line::after {
  content: ""; flex: 1; height: 1px;
  background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--ram-cache) 45%, transparent), transparent);
}

/* Multi-select Detour Action Bar */
#ram-select-bar {
  display: none; align-items: center; gap: 8px; flex-wrap: wrap;
  margin-bottom: 8px; padding: 8px 12px; border-radius: 11px;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border));
  background: var(--raised); box-shadow: var(--shadow);
  font: 550 12px var(--mono); color: var(--text);
}
#ram-select-bar.show { display: flex; }
#ram-select-bar .spacer { flex: 1; }

/* X-Ray Payload Modal */
#ram-xray {
  position: fixed; inset: 0; z-index: 35; display: none; align-items: center; justify-content: center;
  padding: 24px; background: color-mix(in srgb, #000 50%, transparent); backdrop-filter: blur(3px);
}
#ram-xray.show { display: flex; }
#ram-xray .panel {
  width: min(980px, 100%); max-height: 100%; display: flex; flex-direction: column;
  background: var(--bg); border: 1px solid var(--border); border-radius: 14px;
  box-shadow: var(--shadow-pop); overflow: hidden;
}
#ram-xray .top {
  display: flex; align-items: center; gap: 10px; padding: 12px 16px;
  border-bottom: 1px solid var(--border); flex-wrap: wrap;
}
#ram-xray .top h3 { margin: 0; font: 650 15px var(--sans); }
#ram-xray .meta { font: 12px var(--mono); color: var(--muted); flex: 1; }
#ram-xray .body { overflow: auto; padding: 14px 16px 18px; display: flex; flex-direction: column; gap: 10px; }
.xray-msg {
  border: 1px solid var(--border); border-radius: 10px; background: var(--raised); overflow: hidden;
}
.xray-msg summary {
  list-style: none; cursor: pointer; padding: 8px 12px;
  display: flex; align-items: center; gap: 8px; font: 600 12px var(--mono);
  background: var(--panel);
}
.xray-msg summary::-webkit-details-marker { display: none; }
.xray-msg .prev { font-weight: 400; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
.xray-msg pre {
  margin: 0; padding: 10px 12px; font: 11.5px/1.5 var(--mono); color: var(--text);
  background: var(--bg); overflow: auto; max-height: 360px; white-space: pre-wrap; word-break: break-word;
  border-top: 1px solid var(--border);
}

@media (max-width: 960px) {
  #ram-dock {
    position: absolute; top: 0; right: 0; bottom: 0; z-index: 24;
    box-shadow: -8px 0 32px rgba(0,0,0,.22);
  }
  .ram-ribbon-acts .hide-sm { display: none; }
}
`;

  const styleEl = document.createElement("style");
  styleEl.textContent = STYLE;
  document.head.append(styleEl);

  const $ = (s, r = document) => r.querySelector(s);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const compact = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(n));

  // Default closed on narrow viewports, open on wide desktop unless saved otherwise.
  try {
    const saved = localStorage.getItem("hollow-ram-dock");
    if (saved === "closed" || (saved === null && window.innerWidth < 1120)) {
      document.documentElement.dataset.ramDock = "closed";
    }
  } catch { /* ignore */ }

  // ---- mount shell elements cleanly around existing main layout ----
  const header = $("main > header");
  const scroll = $("#scroll");
  const composerArea = $(".composer-area");
  if (!header || !scroll || !composerArea) return;

  // Header RAM toggle button
  const ramToggle = el("button", null);
  ramToggle.id = "ram-toggle";
  ramToggle.type = "button";
  ramToggle.title = "Toggle Working Memory (RAM) dock (Ctrl/⌘J)";
  ramToggle.innerHTML =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/>' +
    '<path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/></svg>' +
    '<span>RAM</span><span class="ram-cache-mini" id="ram-toggle-cache"></span><span class="ram-badge" id="ram-toggle-slots">0</span>';
  const changesBtn = $("#changes");
  if (changesBtn) changesBtn.before(ramToggle);
  else header.append(ramToggle);

  // Live RAM Flamebar Ribbon right under header
  const ribbon = el("div", "empty-ram");
  ribbon.id = "ram-ribbon";
  ribbon.innerHTML =
    '<div class="ram-flame-wrap">' +
      '<div class="ram-flame-meta" id="ram-flame-meta"></div>' +
      '<div class="ram-bar" id="ram-bar" role="list" aria-label="Model Working Memory map"></div>' +
    "</div>" +
    '<div class="ram-ribbon-acts" id="ram-ribbon-acts"></div>';
  header.after(ribbon);

  // Wrap #scroll and #ram-dock in #ram-stage
  const stage = el("div");
  stage.id = "ram-stage";
  scroll.before(stage);
  stage.append(scroll);

  const dock = el("aside");
  dock.id = "ram-dock";
  dock.setAttribute("aria-label", "Working Memory (RAM)");
  dock.innerHTML =
    '<div class="ram-dock-head">' +
      '<h3>Model RAM</h3>' +
      '<span class="spacer"></span>' +
      '<button type="button" class="ram-chip-btn" id="ram-dock-xray" title="Inspect literal API payload">X-Ray</button>' +
      '<button type="button" class="icon-btn" id="ram-dock-close" title="Close RAM dock (Ctrl/⌘J)">✕</button>' +
    "</div>" +
    '<div class="ram-dock-body" id="ram-dock-body"></div>';
  stage.append(dock);

  // Floating selection bar above composer
  const selectBar = el("div");
  selectBar.id = "ram-select-bar";
  const acBox = $("#ac");
  if (acBox) acBox.before(selectBar);
  else composerArea.prepend(selectBar);

  // Tooltip for flamebar segments
  const tip = el("div");
  tip.id = "ram-tip";
  document.body.append(tip);

  // X-Ray Modal
  const xrayModal = el("div");
  xrayModal.id = "ram-xray";
  xrayModal.innerHTML =
    '<div class="panel">' +
      '<div class="top">' +
        '<h3>X-Ray · Exact Model Payload</h3>' +
        '<span class="meta" id="xray-meta"></span>' +
        '<button type="button" class="ghost" id="xray-copy">Copy JSON</button>' +
        '<button type="button" class="ghost" id="xray-close">Close</button>' +
      "</div>" +
      '<div class="body" id="xray-body"></div>' +
    "</div>";
  document.body.append(xrayModal);

  // ---- state ----
  let currentState = null;
  let selectMode = false;
  let selectedIndices = new Set();
  let expandedSlots = new Set();
  let editingNoteId = null; // "new" or slot id
  let lastXrayData = null;
  let fileCandidates = [];
  let fileFocus = 0;
  let fileSearchTimer = null;

  function bridge() {
    return window.hollowApp;
  }

  function isDockOpen() {
    return document.documentElement.dataset.ramDock !== "closed";
  }

  function setDockOpen(open) {
    if (open) delete document.documentElement.dataset.ramDock;
    else document.documentElement.dataset.ramDock = "closed";
    ramToggle.classList.toggle("open", open);
    try {
      localStorage.setItem("hollow-ram-dock", open ? "open" : "closed");
    } catch { /* ignore */ }
  }
  ramToggle.classList.toggle("open", isDockOpen());
  ramToggle.onclick = () => setDockOpen(!isDockOpen());
  $("#ram-dock-close").onclick = () => setDockOpen(false);
  $("#ram-dock-xray").onclick = () => openXray();

  async function mutateRam(payload) {
    const app = bridge();
    if (!app) return;
    if (app.isBusy()) {
      app.toast("Wait for the current turn to finish (or press Stop).");
      return;
    }
    try {
      const next = await app.api("/api/ram", payload);
      if (next.message) app.toast(next.message);
      app.setState(next);
    } catch (err) {
      app.toast(err.message || String(err));
    }
  }

  // ---- Flamebar Ribbon ----
  function renderRibbon(ram) {
    const s = ram.summary;
    const hasContent = ram.blocks.length > 0 || ram.slots.length > 0;
    ribbon.classList.toggle("empty-ram", !hasContent);

    $("#ram-toggle-slots").textContent = `${s.live_file_count + s.note_count} live`;
    $("#ram-toggle-cache").textContent = s.matched_prefix_messages > 0 ? `⚡${s.cache_hit_pct}%` : "";
    if (!hasContent) return;

    const meta = $("#ram-flame-meta");
    meta.replaceChildren();
    const activeEl = el("span");
    activeEl.innerHTML = `<strong>${compact(s.active_tokens)}</strong> active tok`;
    meta.append(activeEl);

    if (s.matched_prefix_messages > 0) {
      meta.append(el("span", "ram-cache-pill", `⚡ ${compact(s.cached_tokens_est)} cached (${s.cache_hit_pct}%)`));
    }
    if (s.muted_tokens > 0) {
      meta.append(el("span", "ram-saved-pill", `${compact(s.muted_tokens)} muted`));
    }
    if (s.slot_tokens > 0) {
      meta.append(el("span", null, `${s.live_file_count} files · ${s.note_count} notes (${compact(s.slot_tokens)})`));
    }

    const bar = $("#ram-bar");
    bar.replaceChildren();
    const totalWeight = Math.max(1, ram.blocks.reduce((sum, b) => sum + Math.max(1, b.tokens), 0));
    let cumulative = 0;
    let frontierPct = null;

    for (const block of ram.blocks) {
      const weight = Math.max(1, block.tokens);
      const pct = (weight / totalWeight) * 100;
      const seg = el("div", "ram-seg" + (block.muted ? " muted" : "") + (block.cached ? " cached" : ""));
      seg.dataset.kind = block.kind;
      seg.style.flex = `${weight} 0 0`;
      if (block.cached) frontierPct = ((cumulative + weight) / totalWeight) * 100;
      cumulative += weight;

      seg.addEventListener("mouseenter", (e) => showTip(e, block, totalWeight));
      seg.addEventListener("mousemove", (e) => moveTip(e));
      seg.addEventListener("mouseleave", hideTip);
      seg.addEventListener("click", (e) => {
        if (e.altKey && typeof block.index === "number" && block.index > 0) {
          mutateRam({ action: "mute_message", index: block.index, muted: !block.muted });
          return;
        }
        if (typeof block.index === "number" && block.index > 0) {
          jumpToBlock(block.index);
        } else {
          setDockOpen(true);
        }
      });
      bar.append(seg);
    }

    if (frontierPct !== null && frontierPct > 1 && frontierPct < 99.5) {
      const pin = el("div", "ram-frontier-pin");
      pin.style.left = `${frontierPct.toFixed(2)}%`;
      pin.title = `Prompt Cache Frontier (~${compact(s.cached_tokens_est)} cached tokens)`;
      bar.append(pin);
    }

    const acts = $("#ram-ribbon-acts");
    acts.replaceChildren();
    if (s.stale_read_count > 0) {
      const dedupeBtn = el(
        "button",
        "ram-chip-btn warn",
        `Dedupe ${s.stale_read_count} read${s.stale_read_count > 1 ? "s" : ""} (-${compact(s.stale_read_tokens)})`,
      );
      dedupeBtn.type = "button";
      dedupeBtn.onclick = () => mutateRam({ action: "dedupe_reads" });
      acts.append(dedupeBtn);
    }
    const selBtn = el("button", "ram-chip-btn hide-sm" + (selectMode ? " active" : ""), selectMode ? "Done selecting" : "Select detour");
    selBtn.type = "button";
    selBtn.title = "Select a range of blocks to mute or Keep code, drop detour";
    selBtn.onclick = () => toggleSelectMode();
    acts.append(selBtn);

    const xrayBtn = el("button", "ram-chip-btn", "X-Ray");
    xrayBtn.type = "button";
    xrayBtn.title = "Inspect the exact messages sent to the model";
    xrayBtn.onclick = () => openXray();
    acts.append(xrayBtn);
  }

  function showTip(e, block, totalWeight) {
    const share = Math.max(1, Math.round((block.tokens / totalWeight) * 100));
    const tagCls = block.muted ? "muted" : block.cached ? "cached" : "fresh";
    const tagText = block.muted ? "MUTED" : block.cached ? "⚡ CACHED" : "FRESH";
    const hint =
      typeof block.index === "number" && block.index > 0
        ? "Click to jump · Alt+Click to mute/unmute"
        : "Click to open Working Memory dock";
    tip.innerHTML =
      `<div class="tip-head"><span>${escHtml(block.label)}</span><span class="tip-tag ${tagCls}">${tagText}</span><span>${compact(block.tokens)} tok (${share}%)</span></div>` +
      `<div class="tip-prev">${escHtml(block.preview || "")}</div>` +
      `<div class="tip-hint">${hint}</div>`;
    tip.classList.add("show");
    moveTip(e);
  }
  function moveTip(e) {
    const x = Math.min(window.innerWidth - 336, Math.max(12, e.clientX + 12));
    const y = Math.min(window.innerHeight - 110, e.clientY + 16);
    tip.style.left = `${x}px`;
    tip.style.top = `${y}px`;
  }
  function hideTip() {
    tip.classList.remove("show");
  }
  const escHtml = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function jumpToBlock(index) {
    let node = document.querySelector(`.ram-block-wrap[data-msg-index="${index}"]`);
    if (!node) {
      const wraps = [...document.querySelectorAll(".ram-block-wrap[data-msg-index]")];
      node = wraps.find((w) => Number(w.dataset.msgIndex) >= index) || wraps.at(-1) || null;
    }
    if (!node) return;
    node.scrollIntoView({ behavior: "smooth", block: "center" });
    node.classList.remove("ram-flash");
    void node.offsetWidth;
    node.classList.add("ram-flash");
    setTimeout(() => node.classList.remove("ram-flash"), 1300);
  }

  // ---- Working Memory Dock ----
  function renderDock(ram) {
    const body = $("#ram-dock-body");
    const prevMountInput = $("#ram-mount-input")?.value ?? "";
    const hadFocus = document.activeElement?.id === "ram-mount-input";
    body.replaceChildren();
    const s = ram.summary;

    // KPIs
    const kpis = el("div", "ram-kpis");
    const addKpi = (label, value, cls = "") => {
      const box = el("div", "ram-kpi " + cls);
      box.append(el("span", null, label), el("strong", null, value));
      kpis.append(box);
    };
    addKpi("Active RAM", compact(s.active_tokens));
    addKpi("Cache Hit", `${s.cache_hit_pct}%`, "cache");
    addKpi("Saved", compact(s.muted_tokens), "saved");
    body.append(kpis);

    // Section 1: Live File Slots
    const fileSec = el("section");
    const fileHead = el("div", "ram-sec-head");
    fileHead.innerHTML = `<h4><span class="ram-sec-dot live"></span>Live File Slots (${ram.slots.filter((x) => x.kind === "file").length})</h4>`;
    fileSec.append(fileHead);

    const mountBox = el("div", "ram-mount-box");
    const mountInput = el("input", "ram-mount-input");
    mountInput.id = "ram-mount-input";
    mountInput.type = "text";
    mountInput.autocomplete = "off";
    mountInput.spellcheck = false;
    mountInput.placeholder = "+ Mount live file (e.g. src/agent.ts or :1-120)…";
    mountInput.value = prevMountInput;
    const filePop = el("div", "ram-file-pop");
    filePop.id = "ram-file-pop";
    mountBox.append(mountInput, filePop);
    fileSec.append(mountBox);
    wireFilePicker(mountInput, filePop);

    const fileList = el("div", "ram-slots");
    const fileSlots = ram.slots.filter((x) => x.kind === "file");
    if (!fileSlots.length) {
      fileList.append(
        el(
          "div",
          "ram-empty-hint",
          "No live files mounted. Mount workspace files here so the model always reads fresh disk state instead of accumulating stale read copies.",
        ),
      );
    } else {
      for (const slot of fileSlots) fileList.append(renderSlotCard(slot));
    }
    fileSec.append(fileList);
    body.append(fileSec);

    // Section 2: Pinned Notes
    const noteSec = el("section");
    const noteHead = el("div", "ram-sec-head");
    noteHead.innerHTML = `<h4><span class="ram-sec-dot pin"></span>Pinned Notes (${ram.slots.filter((x) => x.kind === "note").length})</h4>`;
    const addNoteBtn = el("button", "ram-mini-btn", "+ Note");
    addNoteBtn.type = "button";
    addNoteBtn.onclick = () => {
      editingNoteId = "new";
      renderDock(ram);
    };
    noteHead.append(addNoteBtn);
    noteSec.append(noteHead);

    if (editingNoteId === "new") {
      noteSec.append(renderNoteEditor(null, ram));
    }
    const noteList = el("div", "ram-slots");
    const noteSlots = ram.slots.filter((x) => x.kind === "note");
    if (!noteSlots.length && editingNoteId !== "new") {
      noteList.append(
        el(
          "div",
          "ram-empty-hint",
          "Pin goals, architecture invariants, or constraints here so they stay visible in the cached prefix across every turn.",
        ),
      );
    } else {
      for (const slot of noteSlots) {
        if (editingNoteId === slot.id) noteList.append(renderNoteEditor(slot, ram));
        else noteList.append(renderSlotCard(slot));
      }
    }
    noteSec.append(noteList);
    body.append(noteSec);

    // Section 2.5: Mounted Canvas Clusters
    const canvasSlots = ram.slots.filter((x) => x.kind === "canvas");
    if (canvasSlots.length) {
      const cvSec = el("section");
      const cvHead = el("div", "ram-sec-head");
      cvHead.innerHTML = `<h4><span class="ram-sec-dot live"></span>Canvas Clusters (${canvasSlots.length})</h4>`;
      cvSec.append(cvHead);
      const cvList = el("div", "ram-slots");
      for (const slot of canvasSlots) {
        const card = renderSlotCard(slot);
        if (slot.pinned) {
          const refBtn = el("button", "ram-mini-btn", "Refresh");
          refBtn.type = "button";
          refBtn.title = "Re-freeze pinned snapshot from latest Canvas";
          refBtn.onclick = () => mutateRam({ action: "refresh_canvas", id: slot.id });
          card.querySelector(".ram-slot-acts")?.prepend(refBtn);
        }
        cvList.append(card);
      }
      cvSec.append(cvList);
      body.append(cvSec);
    }

    // Section 3: 0-Token Hygiene
    const hygSec = el("section");
    const hygHead = el("div", "ram-sec-head");
    hygHead.innerHTML = "<h4>0-Token Hygiene</h4>";
    hygSec.append(hygHead);
    const hyg = el("div", "ram-hygiene");

    const dedupeBtn = el("button", "ram-hygiene-btn");
    dedupeBtn.type = "button";
    dedupeBtn.disabled = s.stale_read_count === 0;
    dedupeBtn.innerHTML = `<span>Dedupe stale file reads</span><small>${s.stale_read_count ? `${s.stale_read_count} · -${compact(s.stale_read_tokens)}` : "clean"}</small>`;
    dedupeBtn.onclick = () => mutateRam({ action: "dedupe_reads" });
    hyg.append(dedupeBtn);

    const bulkyBtn = el("button", "ram-hygiene-btn");
    bulkyBtn.type = "button";
    bulkyBtn.disabled = s.bulky_tool_count === 0;
    bulkyBtn.innerHTML = `<span>Mute bulky tool outputs</span><small>${s.bulky_tool_count ? `${s.bulky_tool_count} · -${compact(s.bulky_tool_tokens)}` : "clean"}</small>`;
    bulkyBtn.onclick = () => mutateRam({ action: "mute_bulky", min_tokens: 1500 });
    hyg.append(bulkyBtn);

    if (s.muted_count > 0) {
      const unmuteBtn = el("button", "ram-hygiene-btn");
      unmuteBtn.type = "button";
      unmuteBtn.innerHTML = `<span>Restore all muted blocks</span><small>${s.muted_count} muted</small>`;
      unmuteBtn.onclick = () => mutateRam({ action: "unmute_all" });
      hyg.append(unmuteBtn);
    }

    hygSec.append(hyg);
    body.append(hygSec);

    if (hadFocus) {
      mountInput.focus();
      mountInput.setSelectionRange(mountInput.value.length, mountInput.value.length);
    }
  }

  function renderSlotCard(slot) {
    const card = el("div", "ram-slot" + (slot.muted ? " muted" : ""));
    const top = el("div", "ram-slot-top");
    const title = el("span", "ram-slot-title", slot.kind === "file" ? slot.path || slot.title : slot.title);
    title.title = slot.path || slot.title;
    top.append(title, el("span", "ram-slot-tok", `${compact(slot.tokens)} tok`));
    card.append(top);

    const sub = el("div", "ram-slot-sub");
    if (slot.kind === "file") {
      const stCls = slot.status === "missing" || slot.status === "error" ? "bad" : "live";
      sub.append(el("span", `ram-pill ${stCls}`, slot.status));
      if (slot.start_line || slot.end_line) {
        sub.append(el("span", "ram-pill", `L${slot.start_line ?? 1}-${slot.end_line ?? "end"}`));
      } else if (slot.lines) {
        sub.append(el("span", null, `${slot.lines} lines`));
      }
    } else {
      sub.append(el("span", "ram-pill pin", "note"));
    }
    sub.append(el("span", "ram-pill", slot.pinned ? "prefix" : "frontier"));
    if (slot.cached) sub.append(el("span", "ram-pill cached", "⚡ cached"));
    card.append(sub);

    const acts = el("div", "ram-slot-acts");
    const pinBtn = el("button", "ram-mini-btn", slot.pinned ? "Unpin" : "Pin prefix");
    pinBtn.type = "button";
    pinBtn.title = slot.pinned ? "Move to live frontier (fresh each turn)" : "Pin into cached prefix";
    pinBtn.onclick = () => mutateRam({ action: "toggle_slot_pin", id: slot.id });

    const muteBtn = el("button", "ram-mini-btn", slot.muted ? "Restore" : "Mute");
    muteBtn.type = "button";
    muteBtn.onclick = () => mutateRam({ action: "toggle_slot_mute", id: slot.id });

    const viewBtn = el("button", "ram-mini-btn", expandedSlots.has(slot.id) ? "Hide" : "Peek");
    viewBtn.type = "button";
    viewBtn.onclick = async () => {
      if (expandedSlots.has(slot.id)) {
        expandedSlots.delete(slot.id);
        renderDock(currentState.ram);
        return;
      }
      expandedSlots.add(slot.id);
      try {
        const full = await bridge().api("/api/ram/payload");
        const hit = full.slots.find((s) => s.id === slot.id);
        if (hit) slot.content = hit.content ?? hit.preview;
      } catch { /* fallback to preview */ }
      renderDock(currentState.ram);
    };

    acts.append(pinBtn, muteBtn, viewBtn);
    if (slot.kind === "note") {
      const editBtn = el("button", "ram-mini-btn", "Edit");
      editBtn.type = "button";
      editBtn.onclick = async () => {
        try {
          const full = await bridge().api("/api/ram/payload");
          const hit = full.slots.find((s) => s.id === slot.id);
          if (hit) slot.content = hit.content ?? "";
        } catch { /* ignore */ }
        editingNoteId = slot.id;
        renderDock(currentState.ram);
      };
      acts.append(editBtn);
    }
    const rmBtn = el("button", "ram-mini-btn danger", "×");
    rmBtn.type = "button";
    rmBtn.title = "Unmount from RAM";
    rmBtn.onclick = () => mutateRam({ action: "unmount", id: slot.id });
    acts.append(rmBtn);
    card.append(acts);

    if (expandedSlots.has(slot.id)) {
      card.append(el("pre", "ram-slot-preview", slot.content ?? slot.preview ?? "(empty)"));
    }
    return card;
  }

  function renderNoteEditor(slot, ram) {
    const form = el("form", "ram-note-form");
    const titleIn = el("input");
    titleIn.placeholder = "Note title (e.g. Invariants, Goal)…";
    titleIn.value = slot?.title ?? "";
    const bodyIn = el("textarea");
    bodyIn.placeholder = "Write decisions, constraints, or findings that stay in the model's working memory…";
    bodyIn.value = slot?.content ?? "";
    const row = el("div", "row");
    const cancel = el("button", "ghost", "Cancel");
    cancel.type = "button";
    cancel.onclick = () => {
      editingNoteId = null;
      renderDock(ram);
    };
    const save = el("button", "primary", "Save note");
    save.type = "submit";
    row.append(cancel, save);
    form.append(titleIn, bodyIn, row);
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (!bodyIn.value.trim()) return;
      editingNoteId = null;
      await mutateRam({
        action: "upsert_note",
        id: slot?.id,
        title: titleIn.value.trim() || "Note",
        content: bodyIn.value,
        pinned: slot ? slot.pinned : true,
      });
    };
    setTimeout(() => (slot ? bodyIn.focus() : titleIn.focus()), 0);
    return form;
  }

  // ---- Fuzzy Workspace File Picker for Mounting Live Files ----
  function parseMountQuery(raw) {
    const m = /^(.+?):(\d+)(?:-(\d+))?$/.exec(raw.trim());
    if (!m) return { path: raw.trim() };
    return {
      path: m[1].trim(),
      start_line: Number(m[2]),
      end_line: m[3] ? Number(m[3]) : undefined,
    };
  }

  function wireFilePicker(inputEl, popEl) {
    const closePop = () => popEl.classList.remove("show");
    const renderOpts = () => {
      popEl.replaceChildren();
      if (!fileCandidates.length) return closePop();
      fileFocus = Math.min(fileFocus, fileCandidates.length - 1);
      fileCandidates.forEach((f, idx) => {
        const btn = el("button", "ram-file-opt" + (idx === fileFocus ? " focus" : ""));
        btn.type = "button";
        const slash = f.lastIndexOf("/");
        const base = slash >= 0 ? f.slice(slash + 1) : f;
        const dir = slash >= 0 ? f.slice(0, slash) : "";
        btn.append(el("span", null, base), el("span", "dir", dir));
        btn.onmouseenter = () => {
          fileFocus = idx;
          popEl.querySelectorAll(".ram-file-opt").forEach((n, i) => n.classList.toggle("focus", i === idx));
        };
        btn.onmousedown = (e) => {
          e.preventDefault();
          closePop();
          inputEl.value = "";
          mutateRam({ action: "mount_file", path: f });
        };
        popEl.append(btn);
      });
      popEl.classList.add("show");
    };

    const fetchFiles = async (q) => {
      try {
        const res = await bridge().api(`/api/ram/files?q=${encodeURIComponent(q)}`);
        fileCandidates = res.files || [];
        fileFocus = 0;
        renderOpts();
      } catch {
        closePop();
      }
    };

    inputEl.addEventListener("focus", () => fetchFiles(parseMountQuery(inputEl.value).path));
    inputEl.addEventListener("input", () => {
      clearTimeout(fileSearchTimer);
      fileSearchTimer = setTimeout(() => fetchFiles(parseMountQuery(inputEl.value).path), 90);
    });
    inputEl.addEventListener("blur", () => setTimeout(closePop, 120));
    inputEl.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "ArrowDown" && fileCandidates.length) {
        e.preventDefault();
        fileFocus = (fileFocus + 1) % fileCandidates.length;
        renderOpts();
      } else if (e.key === "ArrowUp" && fileCandidates.length) {
        e.preventDefault();
        fileFocus = (fileFocus - 1 + fileCandidates.length) % fileCandidates.length;
        renderOpts();
      } else if (e.key === "Escape") {
        closePop();
      } else if (e.key === "Enter") {
        e.preventDefault();
        const parsed = parseMountQuery(inputEl.value);
        const chosen = parsed.start_line ? parsed.path : fileCandidates[fileFocus] || parsed.path;
        if (!chosen) return;
        closePop();
        inputEl.value = "";
        mutateRam({
          action: "mount_file",
          path: chosen,
          ...(parsed.start_line ? { start_line: parsed.start_line } : {}),
          ...(parsed.end_line ? { end_line: parsed.end_line } : {}),
        });
      }
    });
  }

  // ---- Decorate Transcript Blocks with WYSIWYG Controls + Cache Frontier ----
  function decorateTranscript(state) {
    const transcript = $("#transcript");
    if (!transcript || !state?.ram) return;
    if (bridge()?.isBusy()) return;

    const blockByIndex = new Map();
    for (const b of state.ram.blocks) {
      if (typeof b.index === "number") blockByIndex.set(b.index, b);
    }
    const msgByIndex = new Map();
    for (const m of state.messages || []) {
      if (typeof m.index === "number") msgByIndex.set(m.index, m);
    }

    // Clear previous frontier dividers before re-decorating
    transcript.querySelectorAll(".ram-frontier-line").forEach((n) => n.remove());

    const nodes = [...transcript.querySelectorAll(":scope > [data-msg-index]")];
    // Group adjacent DOM nodes belonging to the same message index (e.g. assistant markdown + tool calls)
    const handled = new Set();
    let frontierPlaced = false;
    const boundary = state.ram.summary.cache_boundary_index;

    for (const node of nodes) {
      const idx = Number(node.dataset.msgIndex);
      if (!Number.isInteger(idx) || idx < 1 || handled.has(idx)) continue;
      handled.add(idx);

      const block = blockByIndex.get(idx);
      const msg = msgByIndex.get(idx);
      if (!block || !msg) continue;

      let wrap = node.closest(".ram-block-wrap");
      if (!wrap) {
        wrap = el("div", "ram-block-wrap");
        wrap.dataset.msgIndex = String(idx);
        node.before(wrap);
        // Move all consecutive sibling nodes with this same data-msg-index into wrap
        const matching = [node];
        let next = wrap.nextElementSibling;
        while (next && Number(next.dataset.msgIndex) === idx) {
          matching.push(next);
          next = next.nextElementSibling;
        }
        for (const item of matching) wrap.append(item);
      }

      wrap.classList.toggle("ram-muted", Boolean(block.muted));
      wrap.classList.toggle("ram-selected", selectedIndices.has(idx));

      // Remove old inline chrome before re-adding cleanly
      wrap.querySelector(":scope > .ram-bar-inline")?.remove();
      wrap.querySelector(":scope > .ram-muted-banner")?.remove();

      const bar = el("div", "ram-bar-inline");

      if (selectMode) {
        const chk = el("input");
        chk.type = "checkbox";
        chk.checked = selectedIndices.has(idx);
        chk.onchange = () => {
          if (chk.checked) selectedIndices.add(idx);
          else selectedIndices.delete(idx);
          wrap.classList.toggle("ram-selected", chk.checked);
          renderSelectBar();
        };
        bar.append(chk);
      }

      const tokCls =
        "ram-tok-chip" +
        (block.tokens >= 1500 && !block.muted ? " heavy" : "") +
        (block.cached ? " cached" : "");
      const tokChip = el("span", tokCls, `#${idx} · ${compact(block.tokens)} tok`);
      tokChip.title = block.cached ? "Inside cached prompt prefix" : "Uncached (live tail)";
      bar.append(tokChip);

      const muteBtn = el("button", "ram-blk-btn", block.muted ? "Restore" : "Mute");
      muteBtn.type = "button";
      muteBtn.title = block.muted ? "Include this block in model RAM again" : "Exclude from model RAM (0 tokens, reversible)";
      muteBtn.onclick = () => mutateRam({ action: "mute_message", index: idx, muted: !block.muted });
      bar.append(muteBtn);

      const editBtn = el("button", "ram-blk-btn", "Edit RAM");
      editBtn.type = "button";
      editBtn.title = "Edit the exact text the model sees (in place, without re-running)";
      editBtn.onclick = () => openInlineEditor(wrap, idx, msg, block, state.ram);
      bar.append(editBtn);

      if (block.read_path && !block.muted) {
        const mountBtn = el("button", "ram-blk-btn live-mount", `⚡ Mount live: ${block.read_path.split("/").pop()}`);
        mountBtn.type = "button";
        mountBtn.title = `Mount ${block.read_path} as a live disk-synced file slot and mute static reads`;
        mountBtn.onclick = () => mutateRam({ action: "promote_read", index: idx });
        bar.append(mountBtn);
      }

      if (msg.role === "assistant" && typeof msg.content === "string" && msg.content.trim()) {
        const pinBtn = el("button", "ram-blk-btn", "Pin note");
        pinBtn.type = "button";
        pinBtn.title = "Promote this takeaway into a Pinned Note in Working Memory";
        pinBtn.onclick = () =>
          mutateRam({
            action: "upsert_note",
            title: `Decision #${idx}`,
            content: msg.content.trim().slice(0, 1200),
            pinned: true,
          });
        bar.append(pinBtn);
      }

      const delBtn = el("button", "ram-blk-btn danger", "Drop");
      delBtn.type = "button";
      delBtn.title = "Permanently remove this block from session RAM";
      delBtn.onclick = () => mutateRam({ action: "delete_message", index: idx });
      bar.append(delBtn);

      wrap.prepend(bar);

      if (block.muted) {
        const banner = el("div", "ram-muted-banner");
        const reason = block.mute_reason || `Excluded from model RAM · ~${compact(block.tokens)} tok saved`;
        const restore = el("button", "ram-mini-btn", "Restore");
        restore.type = "button";
        restore.onclick = () => mutateRam({ action: "mute_message", index: idx, muted: false });
        banner.append(el("span", null, reason), el("span", "spacer"), restore);
        bar.after(banner);
      }

      // Render Prompt Cache Frontier divider right after the last cached block
      if (!frontierPlaced && boundary !== null && idx === boundary && idx < state.messages[state.messages.length - 1]?.index) {
        frontierPlaced = true;
        const div = el(
          "div",
          "ram-frontier-line",
          `⚡ Prompt Cache Frontier · ~${compact(state.ram.summary.cached_tokens_est)} tok cached · edits below stay cached`,
        );
        wrap.after(div);
      }
    }
  }

  function openInlineEditor(wrap, index, msg, block, ram) {
    wrap.querySelector(":scope > .ram-inline-editor")?.remove();
    const box = el("div", "ram-inline-editor");
    const area = el("textarea");
    area.value = typeof msg.content === "string" ? msg.content : "";
    const warn = block.cached
      ? `Editing above cache frontier (re-warms ~${compact(ram.summary.cached_tokens_est)} cached tok)`
      : "Below cache frontier · cache-safe ✓";
    const row = el("div", "row");
    const status = el("span", null, warn);
    const cancel = el("button", "ghost", "Cancel");
    cancel.type = "button";
    cancel.onclick = () => box.remove();
    const save = el("button", "primary", "Save in RAM");
    save.type = "button";
    save.onclick = async () => {
      box.remove();
      await mutateRam({ action: "edit_message", index, content: area.value });
    };
    row.append(status, el("span", "spacer"), cancel, save);
    box.append(area, row);
    area.addEventListener("keydown", (e) => {
      if (e.key === "Escape") box.remove();
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        save.click();
      }
    });
    const bar = wrap.querySelector(":scope > .ram-bar-inline");
    if (bar) bar.after(box);
    else wrap.prepend(box);
    area.focus();
  }

  // ---- Multi-Block Detour Selection ----
  function toggleSelectMode(force) {
    selectMode = force === undefined ? !selectMode : force;
    if (!selectMode) selectedIndices.clear();
    document.body.classList.toggle("ram-select-mode", selectMode);
    if (currentState) {
      renderRibbon(currentState.ram);
      decorateTranscript(currentState);
    }
    renderSelectBar();
  }

  function renderSelectBar() {
    selectBar.replaceChildren();
    if (!selectMode) {
      selectBar.classList.remove("show");
      return;
    }
    selectBar.classList.add("show");
    const sorted = [...selectedIndices].sort((a, b) => a - b);
    const blockMap = new Map((currentState?.ram?.blocks || []).map((b) => [b.index, b]));
    const tokSum = sorted.reduce((sum, idx) => sum + (blockMap.get(idx)?.tokens || 0), 0);

    selectBar.append(
      el(
        "span",
        null,
        sorted.length ? `${sorted.length} selected (~${compact(tokSum)} tok)` : "Check blocks above to mute or squash a detour",
      ),
      el("span", "spacer"),
    );

    if (sorted.length) {
      const start = sorted[0];
      const end = sorted[sorted.length - 1];

      const keepBtn = el("button", "primary", "Keep code, drop detour");
      keepBtn.type = "button";
      keepBtn.title = "Keep all workspace file changes on disk, mute this detour range, and pin a compact diff checkpoint";
      keepBtn.onclick = async () => {
        toggleSelectMode(false);
        await mutateRam({ action: "keep_code_drop_detour", start, end });
      };

      const muteBtn = el("button", "ghost", "Mute range");
      muteBtn.type = "button";
      muteBtn.onclick = async () => {
        toggleSelectMode(false);
        await mutateRam({ action: "mute_range", start, end, muted: true });
      };

      selectBar.append(muteBtn, keepBtn);
    }

    const cancel = el("button", "ghost", "Cancel");
    cancel.type = "button";
    cancel.onclick = () => toggleSelectMode(false);
    selectBar.append(cancel);
  }

  // ---- X-Ray Payload Inspector Modal ----
  async function openXray() {
    const app = bridge();
    if (!app) return;
    let data;
    try {
      data = await app.api("/api/ram/payload");
    } catch (err) {
      return app.toast(err.message || String(err));
    }
    lastXrayData = data;
    const s = data.summary;
    $("#xray-meta").textContent =
      `${data.payload.length} messages · ~${compact(s.active_tokens)} active tok · ` +
      `⚡ ${s.matched_prefix_messages}/${data.payload.length} cached prefix (~${compact(s.cached_tokens_est)} tok)` +
      (s.muted_tokens ? ` · ${compact(s.muted_tokens)} muted` : "");

    const body = $("#xray-body");
    body.replaceChildren();
    for (const item of data.payload) {
      const box = el("details", "xray-msg");
      if (item.source === "pinned_ram" || item.source === "live_ram") box.open = true;
      const sum = el("summary");
      const srcLabel =
        item.source === "pinned_ram"
          ? "pinned RAM"
          : item.source === "live_ram"
            ? "live files"
            : item.source === "system"
              ? "system"
              : `${item.role} #${item.message_index}`;
      const badgeCls = item.cached ? "ram-pill cached" : "ram-pill";
      sum.append(
        el("span", null, `[${item.payload_index}] ${srcLabel}`),
        el("span", badgeCls, item.cached ? "⚡ cached" : "fresh"),
        el("span", "ram-pill", `${compact(item.tokens)} tok`),
        el("span", "ram-pill", item.hash.slice(0, 8)),
        el("span", "prev", item.preview),
      );
      const text =
        item.content +
        (item.tool_calls?.length
          ? `\n\n[tool_calls]\n${JSON.stringify(item.tool_calls, null, 2)}`
          : "");
      box.append(sum, el("pre", null, text || "(empty)"));
      body.append(box);
    }
    xrayModal.classList.add("show");
  }

  function closeXray() {
    xrayModal.classList.remove("show");
  }
  $("#xray-close").onclick = closeXray;
  xrayModal.addEventListener("click", (e) => {
    if (e.target.id === "ram-xray") closeXray();
  });
  $("#xray-copy").onclick = async () => {
    if (!lastXrayData?.payload) return;
    const raw = JSON.stringify(
      lastXrayData.payload.map((p) => ({
        role: p.role,
        content: p.content,
        ...(p.tool_calls ? { tool_calls: p.tool_calls } : {}),
        ...(p.tool_call_id ? { tool_call_id: p.tool_call_id } : {}),
      })),
      null,
      2,
    );
    try {
      await navigator.clipboard.writeText(raw);
      bridge()?.toast("Copied exact payload JSON");
    } catch {
      bridge()?.toast("Could not access clipboard");
    }
  };

  // Global keyboard shortcuts (Ctrl/Cmd+J toggles RAM dock, Escape closes X-Ray)
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeXray();
      if (selectMode) toggleSelectMode(false);
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
      e.preventDefault();
      setDockOpen(!isDockOpen());
    }
  });

  // Public hook invoked by index.html on every render/state/SSE ram_state update
  window.hollowRam = {
    update(state) {
      currentState = state;
      if (!state?.ram) return;
      renderRibbon(state.ram);
      renderDock(state.ram);
      decorateTranscript(state);
      renderSelectBar();
    },
    toggleDock: () => setDockOpen(!isDockOpen()),
    isOpen: () => isDockOpen(),
    setOpen: (open) => setDockOpen(Boolean(open)),
    openXray,
    mutate: mutateRam,
  };

  if (window.hollowApp?.getState?.()) {
    window.hollowRam.update(window.hollowApp.getState());
  }
})();
