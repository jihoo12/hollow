(() => {
  "use strict";

  const STYLE = `
/* ---- Hollow Research Swarm Control Deck ---- */
#swarm-toggle {
  display: inline-flex; align-items: center; gap: 6px;
  height: 32px; padding: 0 10px; border-radius: 8px;
  border: 1px solid var(--border); background: var(--raised);
  font: 550 12px/1 var(--mono); color: var(--text);
  transition: border-color .15s, background .15s, color .15s;
}
#swarm-toggle:hover { border-color: var(--accent); color: var(--accent-text); }
#swarm-toggle.open { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-text); }
#swarm-toggle .sw-dot {
  width: 7px; height: 7px; border-radius: 50%; background: var(--faint);
}
#swarm-toggle.running .sw-dot {
  background: var(--ok);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 28%, transparent);
}
#swarm-toggle .sw-count {
  padding: 1px 6px; border-radius: 99px; font-size: 10.5px;
  background: var(--panel); color: var(--muted);
}
#swarm-toggle.running .sw-count {
  background: color-mix(in srgb, var(--ok) 18%, transparent); color: var(--ok);
}

#swarm-deck {
  display: none; flex-direction: column; gap: 10px;
  border-bottom: 1px solid var(--border-strong);
  background: color-mix(in srgb, var(--panel) 84%, var(--bg));
  padding: 10px 14px 12px; max-height: 44vh; overflow-y: auto; flex: none;
}
#swarm-deck.open { display: flex; }

.sw-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sw-goal { font: 600 13px/1.3 var(--sans); color: var(--text); flex: 1; min-width: 180px; }
.sw-pill {
  padding: 2px 8px; border-radius: 99px; font: 600 10.5px/1.2 var(--mono);
  background: var(--raised); border: 1px solid var(--border); color: var(--muted);
}
.sw-pill.running { border-color: color-mix(in srgb, var(--ok) 45%, transparent); color: var(--ok); }
.sw-btn {
  border: 1px solid var(--border); background: var(--raised); border-radius: 7px;
  padding: 4px 8px; font: 550 11.5px/1.2 var(--sans); color: var(--muted);
}
.sw-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--text); }
.sw-btn.danger:hover:not(:disabled) { border-color: var(--bad); color: var(--bad); }

.sw-grid {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(248px, 1fr)); gap: 8px;
}
.sw-worker {
  background: var(--raised); border: 1px solid var(--border); border-radius: 10px;
  padding: 9px 10px; display: flex; flex-direction: column; gap: 6px;
  border-left: 3.5px solid var(--w-color, var(--accent));
}
.sw-w-top { display: flex; align-items: center; gap: 6px; font: 600 11.5px/1.2 var(--mono); }
.sw-w-id { color: var(--text); }
.sw-w-role {
  padding: 1px 6px; border-radius: 5px; font-size: 10px; text-transform: uppercase;
  background: color-mix(in srgb, var(--w-color, var(--accent)) 15%, transparent);
  color: var(--w-color, var(--accent));
}
.sw-w-st { margin-left: auto; font-size: 10.5px; color: var(--muted); }
.sw-w-st.running { color: var(--ok); }
.sw-w-st.error { color: var(--bad); }
.sw-w-act {
  font: 450 11.5px/1.35 var(--mono); color: var(--muted);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sw-w-chips { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
.sw-chip {
  border: 1px solid var(--border); background: var(--panel); border-radius: 5px;
  padding: 1px 6px; font: 600 10.5px/1.3 var(--mono); color: var(--text); cursor: pointer;
}
.sw-chip:hover { border-color: var(--accent); color: var(--accent-text); }
.sw-steer { display: flex; gap: 4px; margin-top: 2px; }
.sw-steer input {
  flex: 1; min-width: 0; padding: 4px 7px; border-radius: 6px;
  border: 1px solid var(--border); background: var(--bg); font-size: 11.5px;
}
.sw-steer input:focus { outline: 0; border-color: var(--accent); }
.sw-report {
  font-size: 12px; color: var(--muted); margin-top: 2px;
}
.sw-report summary { cursor: pointer; font-weight: 550; color: var(--text); }
.sw-report pre {
  margin: 5px 0 0; white-space: pre-wrap; font: 11.5px/1.45 var(--sans);
  max-height: 140px; overflow-y: auto; padding: 6px 8px; border-radius: 7px;
  background: var(--bg); border: 1px solid var(--border);
}

.sw-board {
  background: var(--raised); border: 1px solid var(--border); border-radius: 10px;
  padding: 8px 10px; display: flex; flex-direction: column; gap: 6px;
}
.sw-board-head { display: flex; align-items: center; justify-content: space-between; font: 600 11px/1 var(--mono); color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
.sw-board-list { display: flex; flex-direction: column; gap: 4px; max-height: 120px; overflow-y: auto; }
.sw-msg { font: 450 12px/1.4 var(--sans); color: var(--text); display: flex; gap: 6px; flex-wrap: wrap; align-items: baseline; }
.sw-msg-from { font: 600 11px/1 var(--mono); color: var(--accent-text); }
.sw-msg-to { font: 600 11px/1 var(--mono); color: var(--muted); }
.sw-post-form { display: flex; gap: 6px; }
.sw-post-form input {
  flex: 1; padding: 5px 8px; border-radius: 7px; border: 1px solid var(--border);
  background: var(--bg); font-size: 12px;
}
.sw-post-form input:focus { outline: 0; border-color: var(--accent); }
.sw-empty { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; font-size: 12.5px; color: var(--muted); }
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

  const header = $("header");
  const main = $("main");
  const canvasToggle = $("#canvas-toggle");
  const ramToggle = $("#ram-toggle");
  const stage = $("#ram-stage");
  if (!header || !main) return;

  const toggleBtn = el("button");
  toggleBtn.id = "swarm-toggle";
  toggleBtn.type = "button";
  toggleBtn.title = "Toggle Research Swarm Deck";
  toggleBtn.innerHTML = `<span class="sw-dot"></span><span>Swarm</span><span class="sw-count">0</span>`;
  if (canvasToggle) canvasToggle.before(toggleBtn);
  else if (ramToggle) ramToggle.before(toggleBtn);
  else header.appendChild(toggleBtn);

  const deck = el("section");
  deck.id = "swarm-deck";
  deck.setAttribute("aria-label", "Research Swarm Control Deck");
  if (stage) stage.before(deck);
  else main.appendChild(deck);

  let currentState = null;
  let autoOpenedForRun = false;

  function isOpen() {
    return deck.classList.contains("open");
  }

  function setOpen(open) {
    deck.classList.toggle("open", open);
    toggleBtn.classList.toggle("open", open);
    if (open) renderDeck();
  }

  toggleBtn.onclick = () => setOpen(!isOpen());

  function renderHeader(swarm) {
    const workers = swarm?.workers || [];
    const running = workers.filter((w) => w.status === "running" || w.status === "queued").length;
    toggleBtn.classList.toggle("running", running > 0);
    const count = $(".sw-count", toggleBtn);
    if (count) count.textContent = running > 0 ? `${running}/${workers.length}` : String(workers.length);
  }

  function renderDeck() {
    const swarm = currentState?.swarm || { goal: "", status: "idle", workers: [], board: [] };
    renderHeader(swarm);
    if (!isOpen()) return;

    deck.replaceChildren();
    const workers = swarm.workers || [];
    const board = swarm.board || [];
    const running = workers.filter((w) => w.status === "running" || w.status === "queued").length;

    const head = el("div", "sw-head");
    head.append(
      el("span", "sw-pill" + (running ? " running" : ""), running ? `LIVE · ${running} running` : swarm.status || "idle"),
      el("span", "sw-goal", swarm.goal || "Research Swarm Control Deck"),
    );
    const presetBtn = el("button", "sw-btn", "Launch Research Swarm…");
    presetBtn.type = "button";
    presetBtn.onclick = () => {
      bridge()?.compose(
        "Investigate this research question using the Research Canvas and Swarm: decompose into sub-questions on the Canvas, launch parallel scouts + a deep diver + an adversarial skeptic (use claude/agy if available), then synthesize a cited Living Report.\n\nTopic: ",
      );
    };
    head.append(presetBtn);
    if (workers.length && !running) {
      const clearBtn = el("button", "sw-btn", "Clear");
      clearBtn.type = "button";
      clearBtn.onclick = async () => {
        try {
          const res = await bridge()?.api("/api/swarm/clear", {});
          if (currentState && res?.swarm) currentState.swarm = res.swarm;
          renderDeck();
        } catch (err) {
          bridge()?.toast(err.message || String(err));
        }
      };
      head.append(clearBtn);
    }
    const closeBtn = el("button", "sw-btn", "×");
    closeBtn.type = "button";
    closeBtn.onclick = () => setOpen(false);
    head.append(closeBtn);
    deck.append(head);

    if (!workers.length && !board.length) {
      const empty = el("div", "sw-empty");
      empty.append(
        el(
          "span",
          null,
          "No active swarm workers yet. Hollow can launch parallel scouts, deep divers, experimenters, and cross-model skeptics that write directly to the shared Canvas and coordinate here.",
        ),
      );
      deck.append(empty);
      return;
    }

    if (workers.length) {
      const grid = el("div", "sw-grid");
      for (const w of workers) {
        const card = el("div", "sw-worker");
        card.style.setProperty("--w-color", w.color || "var(--accent)");
        const top = el("div", "sw-w-top");
        top.append(
          el("span", "sw-w-id", w.id),
          el("span", "sw-w-role", w.role),
          el("span", "sw-pill", `${w.agent}${w.effort ? `:${w.effort}` : ""}`),
          el("span", `sw-w-st ${w.status}`, w.status),
        );
        card.append(top);
        card.append(el("div", "sw-w-act", w.error || w.last_activity || w.brief));

        const chips = el("div", "sw-w-chips");
        if (w.focus) {
          const fChip = el("button", "sw-chip", `focus:${w.focus}`);
          fChip.type = "button";
          fChip.onclick = () => window.hollowCanvas?.focusNode(w.focus);
          chips.append(fChip);
        }
        for (const cid of (w.cards_touched || []).slice(0, 6)) {
          const cBtn = el("button", "sw-chip", cid);
          cBtn.type = "button";
          cBtn.onclick = () => window.hollowCanvas?.focusNode(cid);
          chips.append(cBtn);
        }
        if (chips.childNodes.length) card.append(chips);

        if (w.status === "running" || w.status === "queued") {
          const steerForm = el("form", "sw-steer");
          const sIn = el("input");
          sIn.placeholder = `Steer ${w.id} mid-flight…`;
          const sBtn = el("button", "sw-btn", "Steer");
          sBtn.type = "submit";
          const kBtn = el("button", "sw-btn danger", "Kill");
          kBtn.type = "button";
          kBtn.onclick = async () => {
            try {
              await bridge()?.api("/api/swarm/kill", { id: w.id });
            } catch (err) {
              bridge()?.toast(err.message || String(err));
            }
          };
          steerForm.onsubmit = async (e) => {
            e.preventDefault();
            const text = sIn.value.trim();
            if (!text) return;
            try {
              await bridge()?.api("/api/swarm/steer", { id: w.id, text });
              sIn.value = "";
              bridge()?.toast(`Steered ${w.id}`);
            } catch (err) {
              bridge()?.toast(err.message || String(err));
            }
          };
          steerForm.append(sIn, sBtn, kBtn);
          card.append(steerForm);
        } else if (w.report) {
          const det = el("details", "sw-report");
          det.append(el("summary", null, "Report"), el("pre", null, w.report));
          card.append(det);
        }
        grid.append(card);
      }
      deck.append(grid);
    }

    // Shared Swarm Message Board
    const boardBox = el("div", "sw-board");
    const bHead = el("div", "sw-board-head");
    bHead.append(el("span", null, `Swarm Board (${board.length})`), el("span", null, "Short-lived coordination · durable knowledge lives in Canvas"));
    boardBox.append(bHead);

    const bList = el("div", "sw-board-list");
    for (const m of board.slice(-20)) {
      const row = el("div", "sw-msg");
      row.append(el("span", "sw-msg-from", `${m.id} ${m.from}`));
      if (m.to) row.append(el("span", "sw-msg-to", `→ @${m.to}`));
      for (const ref of m.refs || []) {
        const chip = el("button", "sw-chip", ref);
        chip.type = "button";
        chip.onclick = () => window.hollowCanvas?.focusNode(ref);
        row.append(chip);
      }
      row.append(el("span", null, m.text));
      bList.append(row);
    }
    if (!board.length) bList.append(el("div", "sw-msg", "No board messages yet."));
    boardBox.append(bList);

    const pForm = el("form", "sw-post-form");
    const pIn = el("input");
    pIn.placeholder = "Post to swarm board (e.g. @skeptic-1 check 2024 replication on [C3])…";
    const pBtn = el("button", "sw-btn", "Post");
    pBtn.type = "submit";
    pForm.onsubmit = async (e) => {
      e.preventDefault();
      const raw = pIn.value.trim();
      if (!raw) return;
      const toMatch = raw.match(/^@([a-z0-9_-]+)\s+/i);
      const to = toMatch ? toMatch[1] : undefined;
      const text = toMatch ? raw.slice(toMatch[0].length) : raw;
      const refs = [...new Set([...raw.matchAll(/\[([QCSNR]\d+)\]/g)].map((m) => m[1]))];
      try {
        const res = await bridge()?.api("/api/swarm/post", { text, to, refs });
        pIn.value = "";
        if (currentState && res?.swarm) currentState.swarm = res.swarm;
        renderDeck();
      } catch (err) {
        bridge()?.toast(err.message || String(err));
      }
    };
    pForm.append(pIn, pBtn);
    boardBox.append(pForm);
    deck.append(boardBox);
  }

  window.hollowSwarm = {
    update(state) {
      currentState = state;
      const swarm = state?.swarm;
      const running = (swarm?.workers || []).some((w) => w.status === "running" || w.status === "queued");
      if (running && !autoOpenedForRun && !isOpen()) {
        autoOpenedForRun = true;
        setOpen(true);
      } else if (!running) {
        autoOpenedForRun = false;
      }
      renderHeader(swarm);
      if (isOpen()) renderDeck();
    },
    toggle: () => setOpen(!isOpen()),
  };

  if (window.hollowApp?.getState?.()) {
    window.hollowSwarm.update(window.hollowApp.getState());
  }
})();
