(() => {
  "use strict";

  const STATUS_COLOR = {
    green: "var(--ok)",
    stale: "var(--warn)",
    pending: "var(--faint)",
    building: "var(--accent)",
    verifying: "var(--accent-2, var(--accent))",
    failed: "var(--bad)",
    escalated: "var(--warn)",
  };

  const STATUS_LABEL = {
    green: "green",
    stale: "stale",
    pending: "pending",
    building: "building",
    verifying: "verifying",
    failed: "failed",
    escalated: "escalated",
  };

  const STARTERS = [
    [
      "Scan this codebase into a DAG",
      "Analyze the current workspace, identify module boundaries, file ownership, interface contracts, and verification commands, then initialize .hollow/graph.json using graph(action='init').",
    ],
    [
      "Design a mini compiler DAG",
      "Let's design a clean Architecture DAG for a compiler (lexer -> parser -> ast -> typecheck -> ssa-ir -> regalloc -> codegen) with explicit owns, compact contracts, and deterministic verify commands using graph(action='init').",
    ],
    [
      "Design a mini OS kernel DAG",
      "Let's design a clean Architecture DAG for a minimal OS kernel (boot -> gdt-idt -> paging -> frame-alloc -> heap -> scheduler -> syscall) with strict file ownership, memory-map invariants in contracts, and QEMU/build verify commands using graph(action='init').",
    ],
  ];

  let graphData = null;
  let selectedId = null;
  let hoveredId = null;
  let inspectorTab = "run"; // "run" | "contract" | "files"
  let showAllEdges = false;
  let filterQuery = "";
  let mode = "chat"; // "chat" | "graph"
  let consoleOpen = false;
  let streamLines = [];
  let activeMission = null;
  let zoomBehavior = null;
  let currentTransform = null;
  let lastLayoutBounds = { w: 800, h: 500 };
  let host = null;
  let renderedNodes = null;
  let renderedEdges = null;
  let renderedEdgeList = [];

  const $ = (sel) => document.querySelector(sel);

  // ---- DAG topology & crossing-minimized layout ------------------------------------------------

  function buildAdjacency(nodes) {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const children = new Map(nodes.map((n) => [n.id, []]));
    for (const n of nodes) {
      for (const dep of n.deps || []) {
        if (children.has(dep)) children.get(dep).push(n.id);
      }
    }
    return { byId, children };
  }

  function computeLevels(nodes) {
    const { byId } = buildAdjacency(nodes);
    const depth = new Map();
    const visit = (id, seen = new Set()) => {
      if (depth.has(id)) return depth.get(id);
      if (seen.has(id)) return 0;
      seen.add(id);
      const n = byId.get(id);
      const d = n && n.deps.length ? Math.max(...n.deps.map((dep) => visit(dep, new Set(seen)))) + 1 : 0;
      depth.set(id, d);
      return d;
    };
    for (const n of nodes) visit(n.id);

    const levels = [];
    for (const n of nodes) {
      const d = depth.get(n.id) || 0;
      if (!levels[d]) levels[d] = [];
      levels[d].push(n);
    }

    // Barycenter ordering sweep to reduce edge crossings across columns.
    const rowIndex = new Map();
    const recordRows = () => {
      levels.forEach((col) => col.forEach((n, idx) => rowIndex.set(n.id, idx)));
    };
    recordRows();
    for (let pass = 0; pass < 3; pass++) {
      for (let col = 1; col < levels.length; col++) {
        levels[col].sort((a, b) => {
          const avg = (node) => {
            if (!node.deps.length) return rowIndex.get(node.id) ?? 0;
            const sum = node.deps.reduce((acc, dep) => acc + (rowIndex.get(dep) ?? 0), 0);
            return sum / node.deps.length;
          };
          return avg(a) - avg(b) || a.id.localeCompare(b.id);
        });
        recordRows();
      }
    }
    return { levels, depth };
  }

  function relatedSets(nodes, focusId) {
    const upstream = new Set();
    const downstream = new Set();
    if (!focusId) return { upstream, downstream };
    const { byId, children } = buildAdjacency(nodes);
    const walkUp = (id) => {
      for (const dep of byId.get(id)?.deps || []) {
        if (!upstream.has(dep)) { upstream.add(dep); walkUp(dep); }
      }
    };
    const walkDown = (id) => {
      for (const child of children.get(id) || []) {
        if (!downstream.has(child)) { downstream.add(child); walkDown(child); }
      }
    };
    walkUp(focusId);
    walkDown(focusId);
    return { upstream, downstream };
  }

  /**
   * Compute transitive reduction of DAG edges so multi-level graphs (like 7-level compilers)
   * stay crisp and readable instead of turning into a tangled spiderweb.
   */
  function selectDisplayEdges(nodes, pos, allEdges) {
    const raw = [];
    for (const n of nodes) {
      for (const dep of n.deps || []) {
        if (pos.has(dep) && pos.has(n.id)) raw.push({ from: dep, to: n.id, transitive: false });
      }
    }
    if (allEdges) return raw;

    const { children } = buildAdjacency(nodes);
    const reachableViaOther = (src, dst) => {
      const stack = (children.get(src) || []).filter((c) => c !== dst);
      const seen = new Set(stack);
      while (stack.length) {
        const cur = stack.pop();
        if (cur === dst) return true;
        for (const next of children.get(cur) || []) {
          if (!seen.has(next)) { seen.add(next); stack.push(next); }
        }
      }
      return false;
    };

    const reduced = [];
    for (const edge of raw) {
      if (!reachableViaOther(edge.from, edge.to)) reduced.push(edge);
    }
    return reduced;
  }

  // ---- mode & header state ---------------------------------------------------------------------

  function setMode(next) {
    mode = next === "graph" ? "graph" : "chat";
    document.body.classList.toggle("mode-graph", mode === "graph");
    $("#mode-chat")?.classList.toggle("active", mode === "chat");
    $("#mode-graph")?.classList.toggle("active", mode === "graph");
    if (mode === "graph") {
      renderBoard();
      requestAnimationFrame(() => {
        if (!currentTransform) fitGraph(lastLayoutBounds.w, lastLayoutBounds.h);
      });
    }
  }

  function updateHeaderBadge() {
    const pill = $("#graph-pill");
    if (!pill) return;
    if (!graphData || !graphData.nodes?.length) {
      pill.textContent = "";
      pill.className = "gpill empty";
      return;
    }
    const nodes = graphData.nodes;
    const green = nodes.filter((n) => n.status === "green").length;
    const failed = nodes.filter((n) => n.status === "failed").length;
    const stale = nodes.filter((n) => n.status === "stale" || n.status === "escalated").length;
    const active = nodes.some((n) => n.status === "building" || n.status === "verifying");
    pill.textContent = `${green}/${nodes.length}`;
    pill.className = "gpill " + (active ? "building" : failed ? "bad" : stale ? "warn" : green === nodes.length ? "ok" : "");
  }

  function renderSummaryBar() {
    const title = $("#gb-title");
    const counts = $("#gb-counts");
    const empty = $("#gb-empty");
    const stage = $("#gb-stage");
    const buildBtn = $("#gb-build-all");
    const verifyBtn = $("#gb-verify-all");
    const stopBtn = $("#gb-stop");
    const edgesBtn = $("#gb-edges-toggle");
    if (!title || !counts) return;

    const busy = Boolean(host?.isBusy?.());
    if (stopBtn) stopBtn.style.display = busy ? "" : "none";
    if (buildBtn) buildBtn.disabled = busy || !graphData?.nodes?.length;
    if (verifyBtn) verifyBtn.disabled = busy || !graphData?.nodes?.length;
    if (edgesBtn) {
      edgesBtn.textContent = showAllEdges ? "Edges: All" : "Edges: Clean";
      edgesBtn.classList.toggle("active", showAllEdges);
    }

    if (!graphData || !graphData.nodes?.length) {
      title.textContent = "Architecture Build Board";
      counts.replaceChildren();
      if (empty) empty.style.display = "";
      if (stage) stage.style.display = "none";
      return;
    }

    if (empty) empty.style.display = "none";
    if (stage) stage.style.display = "";
    title.textContent = graphData.name || "Architecture DAG";

    const nodes = graphData.nodes;
    const byStatus = { green: 0, stale: 0, pending: 0, building: 0, failed: 0, escalated: 0 };
    for (const n of nodes) {
      if (n.status === "verifying") byStatus.building++;
      else if (n.status in byStatus) byStatus[n.status]++;
    }
    counts.replaceChildren();
    const pills = [
      ["green", `${byStatus.green}/${nodes.length} green`, byStatus.green === nodes.length ? "ok" : ""],
      ["stale", `${byStatus.stale} stale`, "warn"],
      ["pending", `${byStatus.pending} pending`, ""],
      ["building", `${byStatus.building} active`, "accent"],
      ["failed", `${byStatus.failed} failed`, "bad"],
      ["escalated", `${byStatus.escalated} escalated`, "warn"],
    ];
    for (const [key, label, cls] of pills) {
      if (!byStatus[key] && key !== "green") continue;
      const span = document.createElement("span");
      span.className = `gb-stat ${cls}`;
      span.textContent = label;
      counts.append(span);
    }
  }

  // ---- D3 interactive DAG rendering ------------------------------------------------------------

  function updateFocusHighlight() {
    if (!graphData || !renderedNodes || !renderedEdges) return;
    const nodes = graphData.nodes;
    const focusId = hoveredId || selectedId;
    const { upstream, downstream } = relatedSets(nodes, focusId);
    const query = filterQuery.trim().toLowerCase();
    const matchesFilter = (n) =>
      !query ||
      n.id.toLowerCase().includes(query) ||
      n.title.toLowerCase().includes(query) ||
      (n.owns || []).some((f) => f.toLowerCase().includes(query));

    const focusChip = $("#gb-focus-chip");
    if (focusChip) {
      if (focusId) {
        const fn = nodes.find((n) => n.id === focusId);
        focusChip.style.display = "";
        focusChip.innerHTML =
          `<strong>${escapeHtml(focusId)}</strong>` +
          ` <span class="fc-sep">·</span> <span class="fc-up">${upstream.size} upstream</span>` +
          ` <span class="fc-sep">·</span> <span class="fc-down">${downstream.size} blast radius</span>` +
          (fn?.owns?.length ? ` <span class="fc-sep">·</span> <span>${fn.owns.length} owned</span>` : "") +
          (!selectedId ? ` <span class="fc-sep">·</span> <span class="fc-hint">click to work here</span>` : "");
      } else {
        focusChip.style.display = "none";
      }
    }

    const edgeClass = (e) => {
      if (!focusId) return "gb-edge";
      const isUp = e.to === focusId || (upstream.has(e.to) && upstream.has(e.from));
      const isDown = e.from === focusId || (downstream.has(e.from) && downstream.has(e.to));
      if (isUp) return "gb-edge up";
      if (isDown) return "gb-edge down";
      return "gb-edge dim";
    };

    renderedEdges
      .attr("class", edgeClass)
      .attr("marker-end", (e) => {
        const cls = edgeClass(e);
        if (cls.includes("up")) return "url(#arrow-up)";
        if (cls.includes("down")) return "url(#arrow-down)";
        return "url(#arrow-default)";
      });

    renderedNodes.attr("class", (n) => {
      const parts = ["gb-node", `st-${n.status}`];
      if (n.id === selectedId) parts.push("selected");
      if (n.id === hoveredId) parts.push("hovered");
      if (downstream.has(n.id)) parts.push("blast");
      if (upstream.has(n.id)) parts.push("upstream");
      const dimmedByFocus = focusId && n.id !== focusId && !upstream.has(n.id) && !downstream.has(n.id);
      const dimmedByFilter = query && !matchesFilter(n);
      if (dimmedByFocus || dimmedByFilter) parts.push("dim");
      return parts.join(" ");
    });
  }

  function renderDag() {
    const svgEl = $("#gb-svg");
    if (!svgEl || !graphData || !graphData.nodes?.length || typeof window.d3 === "undefined") return;
    const d3 = window.d3;
    const nodes = graphData.nodes;
    const { levels, depth } = computeLevels(nodes);

    const nodeW = 236;
    const nodeH = 86;
    const colGap = 86;
    const rowGap = 26;
    const padX = 56;
    const padY = 58;

    const pos = new Map();
    const maxRows = Math.max(1, ...levels.map((l) => l.length));
    const totalH = maxRows * nodeH + Math.max(0, maxRows - 1) * rowGap + padY * 2;
    const totalW = levels.length * nodeW + Math.max(0, levels.length - 1) * colGap + padX * 2;
    lastLayoutBounds = { w: totalW, h: totalH };

    levels.forEach((wave, col) => {
      const waveH = wave.length * nodeH + Math.max(0, wave.length - 1) * rowGap;
      const startY = Math.max(padY, (totalH - waveH) / 2);
      wave.forEach((node, row) => {
        pos.set(node.id, {
          x: padX + col * (nodeW + colGap),
          y: startY + row * (nodeH + rowGap),
          col,
          row,
          node,
        });
      });
    });

    const svg = d3.select(svgEl);
    svg.selectAll("*").remove();

    const defs = svg.append("defs");
    const addMarker = (id, color) => {
      defs.append("marker")
        .attr("id", id)
        .attr("viewBox", "0 0 10 10")
        .attr("refX", 8.5)
        .attr("refY", 5)
        .attr("markerWidth", 5.5)
        .attr("markerHeight", 5.5)
        .attr("orient", "auto-start-reverse")
        .append("path")
        .attr("d", "M 0 1.2 L 9.5 5 L 0 8.8 z")
        .attr("fill", color);
    };
    addMarker("arrow-default", "var(--border-strong)");
    addMarker("arrow-up", "var(--accent)");
    addMarker("arrow-down", "var(--warn)");
    addMarker("arrow-esc", "var(--bad)");

    const root = svg.append("g").attr("class", "gb-root");
    zoomBehavior = d3.zoom()
      .scaleExtent([0.3, 2.2])
      .on("zoom", (event) => {
        currentTransform = event.transform;
        root.attr("transform", event.transform);
      });
    svg.call(zoomBehavior);

    // Subtle column lanes & level headers
    const laneG = root.append("g").attr("class", "gb-lanes");
    levels.forEach((_wave, col) => {
      const lx = padX + col * (nodeW + colGap);
      laneG.append("rect")
        .attr("x", lx - 12)
        .attr("y", 12)
        .attr("width", nodeW + 24)
        .attr("height", totalH - 20)
        .attr("rx", 14)
        .attr("class", "gb-lane");
      laneG.append("text")
        .attr("x", lx + nodeW / 2)
        .attr("y", 32)
        .attr("text-anchor", "middle")
        .attr("class", "gb-level-label")
        .text(`LEVEL ${col}`);
    });

    // Display edges (clean transitive reduction by default, or all edges when toggled)
    renderedEdgeList = selectDisplayEdges(nodes, pos, showAllEdges);

    const edgePath = (e) => {
      const s = pos.get(e.from);
      const t = pos.get(e.to);
      const x1 = s.x + nodeW;
      const y1 = s.y + nodeH / 2;
      const x2 = t.x - 3;
      const y2 = t.y + nodeH / 2;
      const colSpan = Math.max(1, (depth.get(e.to) || 0) - (depth.get(e.from) || 0));
      if (colSpan === 1) {
        const dx = Math.max(34, (x2 - x1) * 0.48);
        return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      }
      // Route multi-column skip edges smoothly along an upper/lower arc so they don't cut across cards.
      const midY = (y1 + y2) / 2;
      const bow = (midY < totalH / 2 ? -1 : 1) * Math.min(72, 22 + colSpan * 12);
      const cx1 = x1 + (x2 - x1) * 0.28;
      const cx2 = x1 + (x2 - x1) * 0.72;
      return `M ${x1} ${y1} C ${cx1} ${y1 + bow}, ${cx2} ${y2 + bow}, ${x2} ${y2}`;
    };

    const edgeG = root.append("g").attr("class", "gb-edges");
    renderedEdges = edgeG.selectAll("path")
      .data(renderedEdgeList)
      .join("path")
      .attr("fill", "none")
      .attr("d", edgePath);

    // Open escalation reverse-arrows
    const openEsc = (graphData.escalations || []).filter((e) => e.status === "open" && pos.has(e.from) && pos.has(e.to));
    if (openEsc.length) {
      root.append("g")
        .selectAll("path")
        .data(openEsc)
        .join("path")
        .attr("fill", "none")
        .attr("class", "gb-edge esc")
        .attr("marker-end", "url(#arrow-esc)")
        .attr("d", (e) => {
          const s = pos.get(e.from);
          const t = pos.get(e.to);
          const x1 = s.x + nodeW / 2;
          const y1 = s.y;
          const x2 = t.x + nodeW / 2;
          const y2 = t.y;
          const lift = Math.min(y1, y2) - 48;
          return `M ${x1} ${y1} C ${x1} ${lift}, ${x2} ${lift}, ${x2} ${y2 - 4}`;
        });
    }

    // Node cards
    const nodeG = root.append("g").attr("class", "gb-nodes");
    const cards = nodeG.selectAll("g.gb-node")
      .data(nodes)
      .join("g")
      .attr("transform", (n) => {
        const p = pos.get(n.id);
        return `translate(${p.x},${p.y})`;
      })
      .style("cursor", "pointer")
      .on("mouseenter", (_event, n) => {
        if (hoveredId !== n.id) {
          hoveredId = n.id;
          updateFocusHighlight();
        }
      })
      .on("mouseleave", () => {
        if (hoveredId !== null) {
          hoveredId = null;
          updateFocusHighlight();
        }
      })
      .on("click", (event, n) => {
        event.stopPropagation();
        selectedId = n.id;
        updateFocusHighlight();
        renderInspector();
      });
    renderedNodes = cards;

    // Main card body
    cards.append("rect")
      .attr("width", nodeW)
      .attr("height", nodeH)
      .attr("rx", 12)
      .attr("class", "gb-card");

    // Top status bar accent
    cards.append("rect")
      .attr("x", 1)
      .attr("y", 1)
      .attr("width", nodeW - 2)
      .attr("height", 3.5)
      .attr("rx", 2)
      .attr("fill", (n) => STATUS_COLOR[n.status] || "var(--faint)")
      .attr("opacity", (n) => (n.status === "pending" ? 0.35 : 0.9));

    // Status dot
    cards.append("circle")
      .attr("cx", 17)
      .attr("cy", 24)
      .attr("r", 4.5)
      .attr("class", (n) => (n.status === "building" || n.status === "verifying" ? "gb-dot pulse" : "gb-dot"))
      .attr("fill", (n) => STATUS_COLOR[n.status] || "var(--faint)");

    // Node ID
    cards.append("text")
      .attr("x", 29)
      .attr("y", 28)
      .attr("class", "gb-id")
      .text((n) => (n.id.length > 16 ? n.id.slice(0, 15) + "…" : n.id));

    // Status pill (top-right)
    cards.each(function (n) {
      const g = d3.select(this);
      const label = STATUS_LABEL[n.status] || n.status;
      const pillW = Math.max(46, label.length * 6.5 + 14);
      g.append("rect")
        .attr("x", nodeW - pillW - 10)
        .attr("y", 14)
        .attr("width", pillW)
        .attr("height", 18)
        .attr("rx", 9)
        .attr("class", `gb-pill-bg st-${n.status}`);
      g.append("text")
        .attr("x", nodeW - pillW / 2 - 10)
        .attr("y", 26.5)
        .attr("text-anchor", "middle")
        .attr("class", "gb-status-txt")
        .attr("fill", STATUS_COLOR[n.status] || "var(--muted)")
        .text(label);
    });

    // Human title
    cards.append("text")
      .attr("x", 14)
      .attr("y", 49)
      .attr("class", "gb-name")
      .text((n) => (n.title.length > 29 ? n.title.slice(0, 28) + "…" : n.title));

    // Bottom metadata chips: file count + routing + cache/tokens
    cards.each(function (n) {
      const g = d3.select(this);
      const chips = [];
      const fileCount = (n.owns || []).length;
      chips.push({ text: fileCount === 1 ? shortFile(n.owns[0]) : `${fileCount} files`, cls: "" });
      if (n.agent && n.agent !== "hollow") chips.push({ text: n.agent, cls: "chip-accent" });
      if (n.model) chips.push({ text: n.model.length > 14 ? n.model.slice(0, 13) + "…" : n.model, cls: "chip-accent" });
      else if (n.effort) chips.push({ text: n.effort, cls: n.effort === "xhigh" || n.effort === "high" ? "chip-accent" : "" });
      if (n.last_stats?.input_tokens) {
        chips.push({ text: `${Math.max(1, Math.round(n.last_stats.input_tokens / 1000))}k tok`, cls: "" });
      } else if (n.status === "green") {
        chips.push({ text: "cached", cls: "chip-ok" });
      }

      let x = 14;
      for (const chip of chips) {
        const w = chip.text.length * 6.1 + 12;
        if (x + w > nodeW - 10) break;
        g.append("rect")
          .attr("x", x)
          .attr("y", 60)
          .attr("width", w)
          .attr("height", 17)
          .attr("rx", 5)
          .attr("class", `gb-chip-bg ${chip.cls}`);
        g.append("text")
          .attr("x", x + w / 2)
          .attr("y", 71.5)
          .attr("text-anchor", "middle")
          .attr("class", `gb-chip-txt ${chip.cls}`)
          .text(chip.text);
        x += w + 5;
      }
    });

    svg.on("click", () => {
      if (selectedId !== null) {
        selectedId = null;
        updateFocusHighlight();
        renderInspector();
      }
    });

    updateFocusHighlight();

    if (currentTransform) {
      svg.call(zoomBehavior.transform, currentTransform);
    } else {
      fitGraph(totalW, totalH);
    }
  }

  function shortFile(p) {
    const clean = String(p || "").replace(/\/\*\*$/, "");
    const parts = clean.split("/");
    const tail = parts[parts.length - 1] || clean;
    return tail.length > 14 ? tail.slice(0, 13) + "…" : tail;
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function fitGraph(totalW, totalH) {
    const svgEl = $("#gb-svg");
    if (!svgEl || !zoomBehavior || typeof window.d3 === "undefined") return;
    const rect = svgEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const d3 = window.d3;
    const scale = Math.min(1.0, Math.max(0.38, Math.min((rect.width - 36) / totalW, (rect.height - 36) / totalH)));
    const tx = Math.max(16, (rect.width - totalW * scale) / 2);
    const ty = Math.max(16, (rect.height - totalH * scale) / 2);
    const t = d3.zoomIdentity.translate(tx, ty).scale(scale);
    currentTransform = t;
    d3.select(svgEl).call(zoomBehavior.transform, t);
  }

  function zoomBy(factor) {
    const svgEl = $("#gb-svg");
    if (!svgEl || !zoomBehavior || typeof window.d3 === "undefined") return;
    window.d3.select(svgEl).transition().duration(160).call(zoomBehavior.scaleBy, factor);
  }

  // ---- 3-Tab Inspector Drawer (Run | Contract | Files) -----------------------------------------

  function setInspectorTab(tab) {
    inspectorTab = tab;
    document.querySelectorAll(".gi-tabs button").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tab);
    });
    document.querySelectorAll(".gi-pane").forEach((p) => {
      p.classList.toggle("active", p.dataset.pane === tab);
    });
  }

  function renderNavChips(container, ids, cls) {
    container.replaceChildren();
    if (!ids.length) {
      const none = document.createElement("span");
      none.className = "gi-none";
      none.textContent = "none";
      container.append(none);
      return;
    }
    for (const id of ids) {
      const target = graphData.nodes.find((n) => n.id === id);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `gi-chip ${cls}`;
      const dot = document.createElement("i");
      dot.style.background = STATUS_COLOR[target?.status] || "var(--faint)";
      btn.append(dot, document.createTextNode(id));
      btn.onclick = () => {
        selectedId = id;
        updateFocusHighlight();
        renderInspector();
      };
      container.append(btn);
    }
  }

  function renderNextStepGuide() {
    const guide = $("#gb-guide");
    const dock = $("#gb-goal-dock");
    if (!guide || !dock) return;
    if (!graphData || !graphData.nodes?.length) {
      guide.style.display = "none";
      dock.style.display = "none";
      return;
    }
    const nodes = graphData.nodes;
    const failed = nodes.filter((n) => n.status === "failed");
    const escalated = nodes.filter((n) => n.status === "escalated");
    const stale = nodes.filter((n) => n.status === "stale" || n.status === "pending");
    const active = nodes.filter((n) => n.status === "building" || n.status === "verifying");

    guide.style.display = "";
    const textEl = $("#gb-guide-text");
    const ctaBtn = $("#gb-guide-cta");
    const busy = Boolean(host?.isBusy?.());

    if (activeMission && activeMission.phase !== "done" && activeMission.phase !== "failed") {
      const m = activeMission;
      const stepLabel = m.plan?.steps?.find((s) => s.id === m.active_step)?.title || m.phase;
      textEl.innerHTML =
        `<strong>⚡ Autopilot [${escapeHtml(m.phase)}${m.round ? ` · R${m.round}/${m.max_rounds}` : ""}]:</strong> ` +
        `${escapeHtml(stepLabel)} — <code>${escapeHtml(m.goal.slice(0, 72))}</code>`;
      ctaBtn.textContent = "View in Chat";
      ctaBtn.disabled = false;
      ctaBtn.onclick = () => setMode("chat");
    } else if (active.length) {
      textEl.innerHTML = `<strong>Building</strong> <code>${escapeHtml(active.map((n) => n.id).join(", "))}</code> — watch progress in <strong>Build Log</strong> below.`;
      ctaBtn.textContent = consoleOpen ? "Log Open" : "Open Build Log";
      ctaBtn.disabled = false;
      ctaBtn.onclick = () => { consoleOpen = true; renderConsole(); renderNextStepGuide(); };
    } else if (failed.length) {
      const first = failed[0];
      textEl.innerHTML = `<strong>${failed.length} failed</strong> (<code>${escapeHtml(first.id)}</code>) — let Autopilot fix it or click the red node to inspect.`;
      ctaBtn.textContent = `Inspect ${first.id}`;
      ctaBtn.disabled = false;
      ctaBtn.onclick = () => { selectedId = first.id; inspectorTab = "run"; updateFocusHighlight(); renderInspector(); renderNextStepGuide(); };
    } else if (escalated.length) {
      const first = escalated[0];
      textEl.innerHTML = `<strong>Contract escalation:</strong> <code>${escapeHtml(first.id)}</code> needs an upstream change.`;
      ctaBtn.textContent = "Resolve & Rebuild";
      ctaBtn.disabled = busy;
      ctaBtn.onclick = () => triggerBuild({ id: null, cascade: true });
    } else if (stale.length) {
      const names = stale.slice(0, 3).map((n) => `<code>${escapeHtml(n.id)}</code>`).join(", ") + (stale.length > 3 ? ` +${stale.length - 3}` : "");
      const cachedCount = nodes.length - stale.length;
      textEl.innerHTML = `<strong>${stale.length} module${stale.length > 1 ? "s" : ""} stale</strong> (${names}; ${cachedCount} cached at 0 tok).`;
      ctaBtn.textContent = `Build ${stale.length} Dirty`;
      ctaBtn.disabled = busy;
      ctaBtn.onclick = () => triggerBuild({ id: null, cascade: true });
    } else if (selectedId) {
      textEl.innerHTML = `<strong>Manual control on <code>${escapeHtml(selectedId)}</code>:</strong> or leave it to Autopilot via the goal bar below.`;
      ctaBtn.textContent = "Close Panel";
      ctaBtn.disabled = false;
      ctaBtn.onclick = () => { selectedId = null; updateFocusHighlight(); renderInspector(); };
    } else {
      textEl.innerHTML = `<strong>Live Spectator View</strong> (${nodes.length}/${nodes.length} green, 0-tok cache warm) — throw any rough goal below for <strong>⚡ Autopilot</strong> to plan, build, verify &amp; review automatically.`;
      ctaBtn.textContent = "⚡ Focus Goal Bar";
      ctaBtn.disabled = false;
      ctaBtn.onclick = () => $("#gb-goal-input")?.focus();
    }

    // Show cross-module goal composer on canvas whenever inspector isn't blocking focus (or always neatly at bottom of canvas)
    dock.style.display = "";
    const goalBtn = $("#gb-goal-send");
    if (goalBtn) goalBtn.disabled = busy;
  }

  function syncModelDatalist() {
    const list = $("#gi-model-datalist");
    const input = $("#gi-model");
    if (!list || !input) return;
    const defaultModel = host?.getDefaultModel?.() || "";
    input.placeholder = defaultModel ? `inherit (${defaultModel})` : "inherit session default";
    const opts = host?.getOptions?.();
    const models = opts?.models || [];
    list.replaceChildren();
    const seen = new Set();
    if (defaultModel) {
      seen.add(defaultModel);
      const opt = document.createElement("option");
      opt.value = defaultModel;
      opt.label = `${defaultModel} (session default)`;
      list.append(opt);
    }
    for (const m of models) {
      if (!m?.slug || seen.has(m.slug)) continue;
      seen.add(m.slug);
      const opt = document.createElement("option");
      opt.value = m.slug;
      opt.label = m.name && m.name !== m.slug ? `${m.name} (${m.slug})` : m.slug;
      list.append(opt);
    }
  }

  function syncRunButtons(node) {
    const busy = Boolean(host?.isBusy?.());
    const hasPrompt = Boolean($("#gi-prompt")?.value.trim());
    const buildBtn = $("#gi-build");
    const cascadeBtn = $("#gi-cascade");
    const verifyBtn = $("#gi-verify-btn");
    if (!buildBtn || !cascadeBtn || !verifyBtn || !node) return;
    const { downstream } = relatedSets(graphData?.nodes || [], node.id);

    if (hasPrompt) {
      cascadeBtn.textContent = downstream.size ? `Run & Update ${downstream.size} Downstream` : "Run on This Node";
      buildBtn.textContent = "Run Only Here";
      cascadeBtn.className = "primary";
      buildBtn.className = "ghost";
    } else if (node.status === "green") {
      cascadeBtn.textContent = "Force Rebuild";
      buildBtn.textContent = "Rebuild Node";
      cascadeBtn.className = "ghost";
      buildBtn.className = "ghost";
      verifyBtn.className = "primary";
    } else {
      cascadeBtn.textContent = downstream.size ? `Build & Cascade (+${downstream.size})` : "Build Node";
      buildBtn.textContent = "Build Only Here";
      cascadeBtn.className = "primary";
      buildBtn.className = "ghost";
      verifyBtn.className = "ghost";
    }
    if (hasPrompt) verifyBtn.className = "ghost";

    buildBtn.disabled = busy;
    cascadeBtn.disabled = busy;
    verifyBtn.disabled = busy;
  }

  function renderInspector() {
    const panel = $("#gb-inspector");
    if (!panel) return;
    if (!graphData || !selectedId) {
      panel.classList.remove("open");
      renderNextStepGuide();
      return;
    }
    const node = graphData.nodes.find((n) => n.id === selectedId);
    if (!node) {
      panel.classList.remove("open");
      renderNextStepGuide();
      return;
    }
    panel.classList.add("open");
    setInspectorTab(inspectorTab);
    syncModelDatalist();

    const busy = Boolean(host?.isBusy?.());
    const { downstream } = relatedSets(graphData.nodes, node.id);

    $("#gi-id").textContent = node.id;
    $("#gi-title").textContent = node.title;
    $("#gi-desc").textContent = node.description || "";
    const st = $("#gi-status");
    st.textContent = STATUS_LABEL[node.status] || node.status;
    st.style.color = STATUS_COLOR[node.status] || "var(--muted)";

    // Prompt heading & quick-start suggestion chips tailored to this node
    const promptLabel = $("#gi-prompt-label");
    if (promptLabel) promptLabel.textContent = `What should hollow do in ${node.id}?`;
    const quickWrap = $("#gi-quick-prompts");
    if (quickWrap) {
      quickWrap.replaceChildren();
      const quickTasks = [
        ["Audit invariants", `Review ${node.id} against its contract and check for subtle edge cases or bugs, fixing any confirmed issues.`],
        ["Fix & harden", `Identify the most fragile corner case in ${node.id}, add a focused fix inside its owned files, and verify.`],
        ["Optimize", `Profile/inspect ${node.id} for clarity or performance bottlenecks without breaking its upstream/downstream contract.`],
      ];
      for (const [label, text] of quickTasks) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "gi-qchip";
        b.textContent = label;
        b.onclick = () => {
          const box = $("#gi-prompt");
          box.value = text;
          syncRunButtons(node);
          box.focus();
        };
        quickWrap.append(b);
      }
    }

    // Clickable direct deps & downstream blast-radius chips
    renderNavChips($("#gi-deps"), node.deps || [], "up");
    renderNavChips($("#gi-blast"), [...downstream].sort(), "down");

    // Routing fields (shared across Run routing bar and Contract tab)
    const defaultModel = host?.getDefaultModel?.() || "default";
    const activeAgent = node.agent || "hollow";
    const activeModel = node.model || "";
    const activeEffort = node.effort || "";

    $("#gi-agent").value = activeAgent;
    $("#gi-model").value = activeModel;
    $("#gi-effort").value = activeEffort;
    const runAgent = $("#gi-run-agent");
    const runModel = $("#gi-run-model");
    const runEffort = $("#gi-run-effort");
    if (runAgent) runAgent.value = activeAgent;
    if (runModel) {
      runModel.value = activeModel;
      runModel.placeholder = `inherit (${defaultModel})`;
    }
    if (runEffort) runEffort.value = activeEffort;

    // Contract & Files tab fields
    $("#gi-owns").value = (node.owns || []).join("\n");
    $("#gi-ifaces").value = (node.interface_files || []).join(", ");
    $("#gi-contract").value = node.contract || "";
    $("#gi-verify").value = node.verify || "";

    // Owned file list visual pills
    const filesList = $("#gi-files-list");
    if (filesList) {
      filesList.replaceChildren();
      for (const f of node.owns || []) {
        const row = document.createElement("div");
        row.className = "gi-file-row";
        const isIface = (node.interface_files || []).includes(f);
        row.innerHTML = `<code>${escapeHtml(f)}</code>` + (isIface ? '<span class="gi-tag">interface</span>' : "");
        filesList.append(row);
      }
    }

    // Impact warning on Save button
    const saveNote = $("#gi-save-note");
    if (saveNote) {
      saveNote.textContent = downstream.size
        ? `Changing contract invalidates ${downstream.size} downstream node${downstream.size > 1 ? "s" : ""}`
        : "Leaf node — no downstream dependents";
    }

    syncRunButtons(node);
    $("#gi-save").disabled = busy;
    $("#gi-save-files").disabled = busy;
    if (runAgent) runAgent.disabled = busy;
    if (runModel) runModel.disabled = busy;
    if (runEffort) runEffort.disabled = busy;
    const runSaveBtn = $("#gi-run-save-routing");
    if (runSaveBtn) runSaveBtn.disabled = busy;

    // Stats
    const statsEl = $("#gi-stats");
    if (node.last_stats) {
      const s = node.last_stats;
      const cachePct = s.input_tokens > 0 ? `${Math.round((s.cached_tokens / s.input_tokens) * 100)}%` : "-";
      statsEl.textContent = `${s.steps} steps · ${s.tool_calls} tools · ${s.input_tokens.toLocaleString("en-US")} in (${cachePct} cached) · ${s.seconds}s`;
      statsEl.style.display = "";
    } else if (node.inputs_hash) {
      statsEl.textContent = `verified · hash ${node.inputs_hash} · 0 tokens on cache hit`;
      statsEl.style.display = "";
    } else {
      statsEl.style.display = "none";
    }

    // Open escalations
    const escBox = $("#gi-escalations");
    const openEsc = (graphData.escalations || []).filter((e) => e.status === "open" && (e.from === node.id || e.to === node.id));
    if (openEsc.length) {
      escBox.style.display = "";
      escBox.replaceChildren();
      for (const e of openEsc) {
        const div = document.createElement("div");
        div.className = "gi-esc-item";
        div.textContent = `▲ ${e.from} → ${e.to}: ${e.reason}`;
        escBox.append(div);
      }
    } else {
      escBox.style.display = "none";
    }

    // Output
    const out = $("#gi-output");
    out.textContent = node.last_error || node.last_verify || node.last_summary || "(not verified yet)";
    out.classList.toggle("bad", node.status === "failed");
    out.classList.toggle("ok", node.status === "green" && !node.last_error);
    renderNextStepGuide();
  }

  // ---- Live Build Console inside Graph Mode ----------------------------------------------------

  function pushConsoleLine(tag, text, kind = "") {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return;
    streamLines.push({ tag, text: clean.slice(0, 240), kind });
    if (streamLines.length > 80) streamLines = streamLines.slice(-80);
    renderConsole();
  }

  function renderConsole() {
    const drawer = $("#gb-console");
    const body = $("#gb-console-body");
    const toggle = $("#gb-console-toggle");
    if (!drawer || !body) return;
    drawer.classList.toggle("open", consoleOpen);
    if (toggle) {
      toggle.textContent = consoleOpen ? "Hide Log" : `Build Log${streamLines.length ? ` (${streamLines.length})` : ""}`;
    }
    if (!consoleOpen) return;
    body.replaceChildren();
    if (!streamLines.length) {
      const empty = document.createElement("div");
      empty.className = "gc-line dim";
      empty.textContent = "Build and verification events will stream here live.";
      body.append(empty);
      return;
    }
    for (const entry of streamLines) {
      const row = document.createElement("div");
      row.className = `gc-line ${entry.kind}`;
      const tag = document.createElement("span");
      tag.className = "gc-tag";
      tag.textContent = entry.tag;
      const txt = document.createElement("span");
      txt.textContent = entry.text;
      row.append(tag, txt);
      body.append(row);
    }
    body.scrollTop = body.scrollHeight;
  }

  function renderBoard() {
    updateHeaderBadge();
    renderSummaryBar();
    renderDag();
    renderInspector();
    renderNextStepGuide();
    renderConsole();
  }

  // ---- Actions ---------------------------------------------------------------------------------

  async function saveSelectedNode(routingOverride = null) {
    if (!graphData || !selectedId || !host) return;
    const node = graphData.nodes.find((n) => n.id === selectedId);
    if (!node) return;
    const owns = $("#gi-owns").value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    const interface_files = $("#gi-ifaces").value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    const agent = routingOverride ? routingOverride.agent : ($("#gi-agent").value || "hollow");
    const model = routingOverride ? routingOverride.model : ($("#gi-model").value.trim() || null);
    const effort = routingOverride ? routingOverride.effort : ($("#gi-effort").value || null);
    const updated = {
      id: node.id,
      title: node.title,
      description: node.description,
      deps: node.deps,
      owns,
      interface_files,
      contract: $("#gi-contract").value,
      verify: $("#gi-verify").value,
      agent,
      model,
      effort,
    };
    try {
      const res = await host.api("/api/graph/node", { node: updated });
      graphData = res.graph;
      host.toast(`Saved '${node.id}'`);
      renderBoard();
    } catch (e) {
      host.toast(e.message);
    }
  }

  async function triggerBuild({ id = null, cascade = false, force = false, instruction = "" } = {}) {
    if (!host) return;
    consoleOpen = true;
    pushConsoleLine("build", id ? `${id}${cascade ? " + cascade" : ""}${instruction ? ` — ${instruction}` : ""}` : "all stale nodes", "accent");
    try {
      await host.api("/api/graph/build", { id, cascade, force, instruction });
    } catch (e) {
      host.toast(e.message);
    }
  }

  async function triggerVerify(id = null) {
    if (!host) return;
    pushConsoleLine("verify", id ? `${id} (0 tokens)` : "all nodes (0 tokens)");
    try {
      const res = await host.api("/api/graph/verify", { id });
      graphData = res.graph;
      const results = res.results || [];
      const passed = results.filter((r) => r.passed).length;
      for (const r of results) {
        pushConsoleLine(r.passed ? "PASS" : "FAIL", r.id, r.passed ? "ok" : "bad");
      }
      host.toast(`Verified ${passed}/${results.length} node(s) (0 tokens)`);
      renderBoard();
    } catch (e) {
      host.toast(e.message);
    }
  }

  function openStarter(prompt) {
    setMode("chat");
    const input = $("#input");
    if (input) {
      input.value = prompt;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
    }
  }

  function init(bridge) {
    host = bridge;

    $("#mode-chat")?.addEventListener("click", () => setMode("chat"));
    $("#mode-graph")?.addEventListener("click", () => setMode("graph"));
    $("#gb-build-all")?.addEventListener("click", () => triggerBuild({ id: null, cascade: true }));
    $("#gb-verify-all")?.addEventListener("click", () => triggerVerify(null));
    $("#gb-stop")?.addEventListener("click", () => host.stop());
    $("#gb-design")?.addEventListener("click", () => openStarter(STARTERS[0][1]));

    $("#gb-edges-toggle")?.addEventListener("click", () => {
      showAllEdges = !showAllEdges;
      renderSummaryBar();
      renderDag();
    });
    $("#gb-console-toggle")?.addEventListener("click", () => {
      consoleOpen = !consoleOpen;
      renderConsole();
    });
    $("#gb-console-clear")?.addEventListener("click", () => {
      streamLines = [];
      renderConsole();
    });
    $("#gb-filter")?.addEventListener("input", (e) => {
      filterQuery = e.target.value || "";
      updateFocusHighlight();
    });

    $("#gb-zoom-in")?.addEventListener("click", () => zoomBy(1.25));
    $("#gb-zoom-out")?.addEventListener("click", () => zoomBy(0.8));
    $("#gb-fit")?.addEventListener("click", () => { currentTransform = null; fitGraph(lastLayoutBounds.w, lastLayoutBounds.h); });

    document.querySelectorAll(".gi-tabs button").forEach((btn) => {
      btn.addEventListener("click", () => setInspectorTab(btn.dataset.tab));
    });

    $("#gi-close")?.addEventListener("click", () => {
      selectedId = null;
      updateFocusHighlight();
      renderInspector();
    });
    $("#gi-save")?.addEventListener("click", () => saveSelectedNode());
    $("#gi-save-files")?.addEventListener("click", () => saveSelectedNode());
    $("#gi-run-save-routing")?.addEventListener("click", () => {
      saveSelectedNode({
        agent: $("#gi-run-agent").value || "hollow",
        model: $("#gi-run-model").value.trim() || null,
        effort: $("#gi-run-effort").value || null,
      });
    });
    $("#gi-run-model")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        saveSelectedNode({
          agent: $("#gi-run-agent").value || "hollow",
          model: $("#gi-run-model").value.trim() || null,
          effort: $("#gi-run-effort").value || null,
        });
      }
    });
    $("#gi-verify-btn")?.addEventListener("click", () => selectedId && triggerVerify(selectedId));

    const runPromptBuild = (cascade) => {
      if (!selectedId) return;
      const node = graphData?.nodes?.find((n) => n.id === selectedId);
      const instr = $("#gi-prompt").value.trim();
      $("#gi-prompt").value = "";
      if (node) syncRunButtons(node);
      const force = Boolean(instr) || node?.status === "green";
      triggerBuild({ id: selectedId, cascade, force, instruction: instr });
    };
    $("#gi-build")?.addEventListener("click", () => runPromptBuild(false));
    $("#gi-cascade")?.addEventListener("click", () => runPromptBuild(true));
    $("#gi-prompt")?.addEventListener("input", () => {
      const node = graphData?.nodes?.find((n) => n.id === selectedId);
      if (node) syncRunButtons(node);
    });
    $("#gi-prompt")?.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        runPromptBuild(true);
      }
    });

    // Cross-module Autopilot goal composer docked on the Graph canvas
    const sendGoal = async () => {
      const input = $("#gb-goal-input");
      const text = input?.value.trim() || "";
      if (!text || !host) return;
      input.value = "";
      consoleOpen = true;
      pushConsoleLine("autopilot", text, "accent");
      try {
        await host.api("/api/mission", { goal: text });
      } catch (e) {
        host.toast(e.message);
      }
    };
    $("#gb-goal-send")?.addEventListener("click", sendGoal);
    $("#gb-goal-input")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendGoal();
      }
    });

    const startersEl = $("#gb-starters");
    if (startersEl) {
      startersEl.replaceChildren();
      for (const [label, prompt] of STARTERS) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ghost";
        btn.textContent = label;
        btn.onclick = () => openStarter(prompt);
        startersEl.append(btn);
      }
    }

    window.addEventListener("resize", () => {
      if (mode === "graph" && graphData?.nodes?.length && !currentTransform) {
        fitGraph(lastLayoutBounds.w, lastLayoutBounds.h);
      }
    });
  }

  window.GraphBoard = {
    init,
    setMode,
    closeInspector() {
      if (!selectedId) return false;
      selectedId = null;
      updateFocusHighlight();
      renderInspector();
      return true;
    },
    update(graph, event) {
      graphData = graph || null;
      if (event && event.node && event.kind !== "state") {
        const kind = event.status === "green" ? "ok" : event.status === "failed" ? "bad" : event.status === "escalated" ? "warn" : "accent";
        pushConsoleLine(event.node, event.detail || event.status || event.kind, kind);
      }
      updateHeaderBadge();
      if (mode === "graph") renderBoard();
    },
    onStreamEvent(event) {
      if (mode !== "graph") return;
      if (event.type === "tool_call") pushConsoleLine(event.name || "tool", event.detail || "");
      else if (event.type === "notice") pushConsoleLine("info", event.text || "");
      else if (event.type === "error") pushConsoleLine("error", event.text || "", "bad");
    },
    onMissionUpdate(mission) {
      activeMission = mission || null;
      if (mission) {
        const kind = mission.phase === "done" ? "ok" : mission.phase === "failed" ? "bad" : "accent";
        pushConsoleLine(`auto:${mission.phase}`, mission.active_step || mission.plan?.summary || mission.goal, kind);
      }
      if (mode === "graph") renderNextStepGuide();
    },
    onOptionsLoaded() {
      syncModelDatalist();
      if (mode === "graph" && selectedId) renderInspector();
    },
    onBusyChange() {
      if (mode === "graph") renderBoard();
    },
  };
})();
