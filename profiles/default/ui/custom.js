(() => {
  // Presentation only: keep the built-in session, composer, and event handlers.
  const transcript = document.querySelector("#transcript");
  const input = document.querySelector("#input");
  if (!transcript || !input) return;

  const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
  const mod = isMac ? "⌘" : "Ctrl+";

  const icon = (paths, size = 18) =>
    `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  const arrow = icon('<path d="M7 17 17 7M7 7h10v10"/>', 15);
  const actions = [
    [
      "Explore this project",
      "Get oriented in the codebase",
      "Summarize this project: what it does, how it’s organized, and where I should start reading.",
      '<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>',
    ],
    [
      "Plan a change",
      "Work out the steps before editing",
      "Help me plan a change. Ask what I want to accomplish, then inspect the relevant files and propose a plan before editing.",
      '<rect x="5" y="4" width="14" height="16" rx="2"/><path d="M9 9h6m-6 3h6m-6 3h3"/>',
    ],
    [
      "Visualize an idea",
      "Build an interactive chart or demo",
      "Help me turn an idea into an interactive D3 visualization. Ask me what I want to explore.",
      '<path d="M4 4v16h16M8 15l4-5 3 2 5-6"/><path d="M17 6h3v3"/>',
    ],
    [
      "Deep research with Swarm",
      "Canvas evidence graph + parallel agents",
      "Use the Research Canvas and Swarm (parallel scouts + deep diver + skeptic) to investigate a topic, verify claims with evidence, and build a cited Living Report. Ask me what topic to research.",
      '<circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.2 10.9 15.8 7.1M8.2 13.1l7.6 3.8"/>',
    ],
    [
      "Interactive concept demo",
      "Fourier transform with math & live widget",
      "Explain the Fourier transform using an intuitive example, math, and a small interactive widget.",
      '<path d="M4 12h3l3-7 4 14 3-7h3"/>',
    ],
  ];

  const home = document.createElement("template");
  home.innerHTML = `
    <section class="studio-hero" aria-labelledby="studio-title">
      <div class="studio-intro">
        <p class="studio-kicker"><span></span> YOUR LOCAL AI WORKSPACE</p>
        <h1 id="studio-title">What should we<br>build <em>today?</em></h1>
        <p class="studio-description">Explore a codebase, sketch an idea, or build something together. Start with a prompt below or write your own.</p>
      </div>
      <div class="studio-art" aria-hidden="true">
        <svg viewBox="0 0 280 240" fill="none">
          <defs>
            <pattern id="studio-grid" width="16" height="16" patternUnits="userSpaceOnUse"><path d="M16 0H0v16" stroke="currentColor" stroke-opacity=".12"/></pattern>
            <radialGradient id="studio-fade"><stop offset=".48" stop-color="white"/><stop offset="1" stop-color="white" stop-opacity="0"/></radialGradient>
            <mask id="studio-grid-mask"><rect width="280" height="240" fill="url(#studio-fade)"/></mask>
            <linearGradient id="studio-ink" x1="63" y1="53" x2="215" y2="205" gradientUnits="userSpaceOnUse"><stop stop-color="var(--accent-2)"/><stop offset=".58" stop-color="var(--accent)"/><stop offset="1" stop-color="var(--accent-text)"/></linearGradient>
          </defs>
          <rect width="280" height="240" fill="url(#studio-grid)" mask="url(#studio-grid-mask)"/>
          <g stroke="currentColor" opacity=".22">
            <path d="M140 20v200M40 120h200" stroke-dasharray="2 5"/>
            <circle cx="140" cy="120" r="91" stroke-dasharray="2 5"/>
            <path d="M47 46h12m-6-6v12M218 190h12m-6-6v12M211 45h12m-6-6v12M52 192h12m-6-6v12"/>
          </g>
          <g stroke="url(#studio-ink)" stroke-width="1.1">
            ${[0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165].map((angle) => `<ellipse cx="140" cy="120" rx="76" ry="38" transform="rotate(${angle} 140 120)"/>`).join("")}
            <circle cx="140" cy="120" r="76" opacity=".45"/>
          </g>
          <circle cx="140" cy="120" r="3" fill="currentColor"/>
          <circle cx="204" cy="79" r="4" fill="currentColor" stroke="var(--bg)" stroke-width="2"/>
          <circle cx="80" cy="167" r="4" fill="currentColor" stroke="var(--bg)" stroke-width="2"/>
        </svg>
      </div>
    </section>
    <section class="studio-starters" aria-labelledby="studio-starter-title">
      <div class="studio-rule"><h2 id="studio-starter-title">START WITH A PROMPT</h2></div>
      <div class="studio-cards"></div>
    </section>`;

  function decorateHome() {
    const empty = transcript.querySelector(":scope > .empty:not(.studio-home)");
    if (!empty) return;
    empty.classList.add("studio-home");
    empty.replaceChildren(home.content.cloneNode(true));
    const cards = empty.querySelector(".studio-cards");
    for (const [title, detail, prompt, path] of actions) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "studio-card";
      button.innerHTML = `<span class="studio-card-icon">${icon(path)}</span><span class="studio-card-copy"></span><span class="studio-card-arrow">${arrow}</span>`;
      const heading = document.createElement("strong");
      heading.textContent = title;
      const caption = document.createElement("small");
      caption.textContent = detail;
      button.querySelector(".studio-card-copy").append(heading, caption);
      button.addEventListener("click", () => {
        // Keep any draft, and leave the combined prompt editable before sending.
        input.value = input.value.trim() ? `${input.value.trimEnd()}\n\n${prompt}` : prompt;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.focus();
      });
      cards.append(button);
    }
  }

  const brand = document.querySelector("#sidebar .brand");
  if (brand && !brand.querySelector(".studio-wordmark")) {
    const name = document.createElement("div");
    name.className = "studio-wordmark";
    name.innerHTML = "<strong>hollow</strong><small>LOCAL WORKSPACE</small>";
    for (const node of brand.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent.trim() === "hollow") {
        node.replaceWith(name);
        break;
      }
    }
  }

  const title = document.querySelector("main > header #title");
  if (title && !title.previousElementSibling?.classList.contains("studio-crumb")) {
    const crumb = document.createElement("span");
    crumb.className = "studio-crumb";
    crumb.innerHTML = 'Workspace <span aria-hidden="true">/</span>';
    title.before(crumb);
  }
  input.setAttribute("aria-label", "Message hollow");
  document.querySelector("#menu")?.setAttribute("aria-controls", "sidebar");
  document.querySelector("#sessions")?.setAttribute("aria-label", "Sessions");
  document.querySelector("#session-filter")?.setAttribute("aria-label", "Filter sessions");

  const hint = document.querySelector(".composer-area .hint");
  if (hint) {
    hint.innerHTML =
      '<span class="studio-status"><i></i> <span>Reconnecting…</span></span>' +
      `<span class="studio-shortcuts"><kbd>↵</kbd> send <span class="studio-hint-divider">·</span> <kbd>⇧ ↵</kbd> new line` +
      `<span class="studio-shortcuts-extra"> <span class="studio-hint-divider">·</span> <kbd>${mod}B</kbd> sidebar <span class="studio-hint-divider">·</span> <kbd>${mod}K</kbd> model</span>` +
      ` <span class="studio-hint-divider">·</span> <kbd>/</kbd> commands</span>`;
  }
  const connection = document.querySelector("#conn");
  const status = hint?.querySelector(".studio-status span");
  if (connection && status) {
    const updateStatus = () => {
      status.textContent = connection.classList.contains("live") ? "Connected locally" : "Reconnecting…";
    };
    new MutationObserver(updateStatus).observe(connection, { attributes: true, attributeFilter: ["class"] });
    updateStatus();
  }

  // A session switch or first live turn replaces the built-in transcript children.
  new MutationObserver(decorateHome).observe(transcript, { childList: true });
  decorateHome();
})();
