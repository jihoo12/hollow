(() => {
  // Presentation only: keep the built-in session, composer, and event handlers.
  const transcript = document.querySelector("#transcript");
  const input = document.querySelector("#input");
  if (!transcript || !input) return;

  const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
  const mod = isMac ? "⌘" : "Ctrl+";

  const icon = (paths, size = 18) =>
    `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  const arrow = icon('<path d="M5 12h14M13 6l6 6-6 6"/>', 16);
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
      <span class="studio-orb" aria-hidden="true"><span></span></span>
      <p class="studio-kicker"><i></i>Local AI workspace</p>
      <h1 id="studio-title">What should we<br><em>build today?</em></h1>
      <p class="studio-description">Explore a codebase, sketch an idea, or build something together. Pick a starting point or write your own.</p>
    </section>
    <section class="studio-starters" aria-label="Starter prompts">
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
      // Pointer-following spotlight and gradient border (see .studio-card::before/::after).
      button.addEventListener("pointermove", (event) => {
        const box = button.getBoundingClientRect();
        button.style.setProperty("--mx", `${event.clientX - box.left}px`);
        button.style.setProperty("--my", `${event.clientY - box.top}px`);
      });
      cards.append(button);
    }
  }

  const brand = document.querySelector("#sidebar .brand");
  if (brand && !brand.querySelector(".studio-wordmark")) {
    const name = document.createElement("div");
    name.className = "studio-wordmark";
    name.innerHTML = "<strong>hollow</strong>";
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
  const theme = document.querySelector("main > header #theme");
  if (theme && !theme.previousElementSibling?.classList.contains("studio-sep")) {
    const sep = document.createElement("span");
    sep.className = "studio-sep";
    sep.setAttribute("aria-hidden", "true");
    theme.before(sep);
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
