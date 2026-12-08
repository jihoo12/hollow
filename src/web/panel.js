// One right-hand side panel that hosts Canvas, Memory and Swarm as tabs. Only one is visible at a
// time, it is resizable, it can expand over the transcript, and on narrow windows it overlays the
// transcript instead of squeezing it. ram.js, canvas.js and swarm.js register their bodies here.
(() => {
  "use strict";

  const STYLE = `
#ram-stage { flex: 1; min-height: 0; display: flex; position: relative; overflow: hidden; }
#chat-col { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; position: relative; }
#chat-col > #scroll { flex: 1; min-width: 0; }

#side-panel {
  --panel-w: 520px;
  width: var(--panel-w); flex: none; min-width: 0; display: none; flex-direction: column; position: relative;
  background: var(--panel); border-left: 1px solid var(--border); min-height: 0; z-index: 20;
}
#side-panel.open { display: flex; animation: panelIn .22s cubic-bezier(.2, .8, .2, 1); }
@keyframes panelIn { from { opacity: 0; transform: translateX(16px); } }
#side-panel.expanded { position: absolute; inset: 0; width: auto; border-left: 0; }
#side-panel.overlay:not(.expanded) {
  position: absolute; top: 0; right: 0; bottom: 0; max-width: calc(100% - 24px);
  box-shadow: -18px 0 48px rgba(0, 0, 0, .28);
}
.sp-resize { position: absolute; left: -3px; top: 0; bottom: 0; width: 6px; cursor: col-resize; z-index: 3; }
.sp-resize::after { content: ""; position: absolute; inset: 0 2px; background: transparent; transition: background .15s; }
.sp-resize:hover::after, .sp-resize.dragging::after { background: var(--accent); }
#side-panel.expanded .sp-resize { display: none; }

.sp-head {
  flex: none; display: flex; align-items: center; gap: 2px; min-height: 52px; padding: 0 8px 0 10px;
  border-bottom: 1px solid var(--border);
}
.sp-tab {
  height: 32px; display: inline-flex; align-items: center; gap: 6px; padding: 0 12px;
  border: 0; border-radius: 8px; background: transparent; color: var(--muted);
  font: 500 13.5px/1 var(--sans); cursor: pointer; transition: background .15s, color .15s;
}
.sp-tab:hover { color: var(--text); background: var(--hover); }
.sp-tab.active { color: var(--text); background: var(--hover); }
.sp-badge { font-size: 12px; color: var(--faint); font-variant-numeric: tabular-nums; }
.sp-badge:empty { display: none; }
.sp-badge.live { color: var(--ok); }
.sp-badge.warn { color: var(--warn); }
.sp-badge.bump { animation: spBump .45s cubic-bezier(.3, 1.6, .5, 1); }
@keyframes spBump { 40% { transform: scale(1.5); color: var(--accent); } }
.sp-grow { flex: 1; }
.sp-icon {
  width: 32px; height: 32px; display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: 8px; background: transparent; color: var(--muted); cursor: pointer;
}
.sp-icon:hover { color: var(--text); background: var(--hover); }
.sp-body { flex: 1; min-height: 0; display: flex; flex-direction: column; position: relative; }
.sp-body > * { display: none !important; }
.sp-body > .sp-active { display: flex !important; flex: 1; min-height: 0; flex-direction: column; }

#panel-toggle.open { color: var(--text); background: var(--hover); }
#panel-toggle .sp-dot {
  position: absolute; top: 6px; right: 6px; width: 7px; height: 7px; border-radius: 50%;
  background: var(--ok); display: none;
}
#panel-toggle.live .sp-dot { display: block; }
#panel-toggle { position: relative; }
@media (prefers-reduced-motion: reduce) {
  #side-panel.open, .sp-badge.bump { animation: none; }
}
`;

  const $ = (s, r = document) => r.querySelector(s);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const svg = (paths, size = 16) =>
    `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;

  const scroll = $("#scroll");
  const header = $("main > header");
  if (!scroll || !header) return;

  const styleEl = document.createElement("style");
  styleEl.textContent = STYLE;
  document.head.append(styleEl);

  // The stage holds the chat column (transcript + composer) and the panel side by side, so the
  // panel runs the full height of the window.
  let stage = $("#ram-stage");
  if (!stage) {
    stage = el("div");
    stage.id = "ram-stage";
    scroll.before(stage);
    stage.append(scroll);
  }
  const chatCol = el("div");
  chatCol.id = "chat-col";
  scroll.before(chatCol);
  chatCol.append(scroll);
  const footer = $("main > footer");
  if (footer) chatCol.append(footer);

  const panel = el("section");
  panel.id = "side-panel";
  panel.setAttribute("aria-label", "Side panel");
  const resize = el("div", "sp-resize");
  resize.setAttribute("aria-hidden", "true");
  const head = el("div", "sp-head");
  head.setAttribute("role", "tablist");
  const grow = el("span", "sp-grow");
  const expandBtn = el("button", "sp-icon");
  expandBtn.type = "button";
  expandBtn.title = "Expand panel";
  expandBtn.setAttribute("aria-label", "Expand panel");
  const closeBtn = el("button", "sp-icon");
  closeBtn.type = "button";
  closeBtn.title = "Close panel";
  closeBtn.setAttribute("aria-label", "Close panel");
  closeBtn.innerHTML = svg('<path d="M6 6l12 12M18 6 6 18"/>');
  head.append(grow, expandBtn, closeBtn);
  const body = el("div", "sp-body");
  panel.append(resize, head, body);
  stage.append(panel);

  const toggle = el("button", "icon-btn");
  toggle.id = "panel-toggle";
  toggle.type = "button";
  toggle.title = "Side panel: Canvas, Memory, Swarm";
  toggle.setAttribute("aria-label", "Toggle side panel");
  toggle.innerHTML = svg('<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M15 4v16"/>', 18) + '<span class="sp-dot"></span>';
  const anchor = $("#changes", header) || $("#theme", header);
  if (anchor) anchor.before(toggle);
  else header.append(toggle);

  /** id -> { tab, badge, el, onShow, onHide } */
  const tabs = new Map();
  let active = null;
  let expanded = false;

  const KEY = "hollow-panel";
  const WKEY = "hollow-panel-w";
  let lastTab = null;
  try { lastTab = localStorage.getItem(KEY + "-last"); } catch { /* ignore */ }
  let width = 520;
  try { width = Number(localStorage.getItem(WKEY)) || 520; } catch { /* ignore */ }

  function applyWidth() {
    const stageW = stage.clientWidth || window.innerWidth;
    // Leave the transcript at least 420px; below that the panel floats over it instead.
    const fits = stageW - width >= 420;
    panel.classList.toggle("overlay", !fits);
    panel.style.setProperty("--panel-w", `${Math.max(340, Math.min(width, stageW - (fits ? 420 : 24)))}px`);
  }
  new ResizeObserver(applyWidth).observe(stage);

  function setExpanded(next) {
    expanded = next;
    panel.classList.toggle("expanded", expanded);
    expandBtn.title = expanded ? "Restore panel" : "Expand panel";
    expandBtn.setAttribute("aria-label", expandBtn.title);
    expandBtn.innerHTML = expanded
      ? svg('<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>')
      : svg('<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>');
    if (active) tabs.get(active)?.onResize?.();
  }
  setExpanded(false);

  function persist() {
    try {
      localStorage.setItem(KEY, active || "");
      if (active) localStorage.setItem(KEY + "-last", active);
    } catch { /* ignore */ }
  }

  function show(id) {
    const entry = tabs.get(id);
    if (!entry) return;
    const prev = active;
    if (prev && prev !== id) {
      const old = tabs.get(prev);
      old.el.classList.remove("sp-active");
      old.tab.classList.remove("active");
      old.tab.setAttribute("aria-selected", "false");
      old.onHide?.();
    }
    active = id;
    lastTab = id;
    entry.el.classList.add("sp-active");
    entry.tab.classList.add("active");
    entry.tab.setAttribute("aria-selected", "true");
    panel.classList.add("open");
    toggle.classList.add("open");
    applyWidth();
    persist();
    entry.onShow?.();
  }

  function hide() {
    if (!active) return;
    const entry = tabs.get(active);
    entry.el.classList.remove("sp-active");
    entry.tab.classList.remove("active");
    entry.tab.setAttribute("aria-selected", "false");
    active = null;
    panel.classList.remove("open");
    toggle.classList.remove("open");
    if (expanded) setExpanded(false);
    persist();
    entry.onHide?.();
  }

  function toggleTab(id) {
    if (active === id) hide();
    else show(id);
  }

  function register(id, { label, title, order = 99, el: content, onShow, onHide, onResize }) {
    const tab = el("button", "sp-tab");
    tab.type = "button";
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", "false");
    if (title) tab.title = title;
    tab.append(document.createTextNode(label));
    const badge = el("span", "sp-badge");
    tab.append(badge);
    tab.onclick = () => show(id);
    tab.dataset.order = String(order);
    const after = [...head.querySelectorAll(".sp-tab")].find((t) => Number(t.dataset.order) > order);
    (after || grow).before(tab);
    content.classList.remove("sp-active");
    body.append(content);
    tabs.set(id, { tab, badge, el: content, onShow, onHide, onResize });
  }

  // Re-open the tab that was open when the page was last closed, once every script has registered.
  setTimeout(() => {
    let saved = "";
    try { saved = localStorage.getItem(KEY) || ""; } catch { /* ignore */ }
    if (saved && tabs.has(saved) && !active) show(saved);
  }, 0);

  function setBadge(id, text, tone = "") {
    const entry = tabs.get(id);
    if (!entry) return;
    const next = text == null ? "" : String(text);
    const grew = Number(next) > Number(entry.badge.textContent || 0);
    entry.badge.textContent = next;
    entry.badge.className = "sp-badge" + (tone ? ` ${tone}` : "");
    if (grew) {
      void entry.badge.offsetWidth;
      entry.badge.classList.add("bump");
    }
    toggle.classList.toggle("live", [...tabs.values()].some((t) => t.badge.classList.contains("live")));
  }

  toggle.onclick = () => (active ? hide() : show(lastTab && tabs.has(lastTab) ? lastTab : tabs.keys().next().value));
  closeBtn.onclick = hide;
  expandBtn.onclick = () => setExpanded(!expanded);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && expanded && !document.querySelector(".modal.show, #ram-xray.show")) setExpanded(false);
  });

  resize.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    resize.classList.add("dragging");
    resize.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = panel.getBoundingClientRect().width;
    const onMove = (ev) => {
      width = Math.max(340, Math.round(startW + (startX - ev.clientX)));
      applyWidth();
    };
    const onUp = () => {
      resize.classList.remove("dragging");
      try { localStorage.setItem(WKEY, String(width)); } catch { /* ignore */ }
      resize.removeEventListener("pointermove", onMove);
      resize.removeEventListener("pointerup", onUp);
      if (active) tabs.get(active)?.onResize?.();
    };
    resize.addEventListener("pointermove", onMove);
    resize.addEventListener("pointerup", onUp);
  });

  window.hollowPanel = {
    register,
    show,
    hide,
    toggle: toggleTab,
    isOpen: (id) => (id ? active === id : active !== null),
    active: () => active,
    setBadge,
    setExpanded,
    element: panel,
  };
})();
