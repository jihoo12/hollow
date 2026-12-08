(() => {
  // Presentation only: keep the built-in session, composer, and event handlers.
  const transcript = document.querySelector("#transcript");
  const input = document.querySelector("#input");
  if (!transcript || !input) return;

  const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
  const mod = isMac ? "⌘" : "Ctrl+";

  const suggestions = [
    ["Explore this project", "Summarize this project: what it does, how it’s organized, and where I should start reading."],
    ["Plan a change", "Help me plan a change. Ask what I want to accomplish, then inspect the relevant files and propose a plan before editing."],
    [
      "Research with Canvas",
      "Use the Research Canvas and Swarm (parallel scouts + deep diver + skeptic) to investigate a topic, verify claims with evidence, and build a cited Living Report. Ask me what topic to research.",
    ],
    ["Visualize an idea", "Help me turn an idea into an interactive D3 visualization. Ask me what I want to explore."],
  ];

  // The empty transcript shows one heading; the composer below it is lifted toward the middle by CSS.
  function decorateHome() {
    const empty = transcript.querySelector(":scope > .empty:not(.studio-home)");
    if (!empty) return;
    empty.classList.add("studio-home");
    const heading = document.createElement("h1");
    heading.textContent = "What should we work on?";
    empty.replaceChildren(heading);
  }

  // Suggestions sit under the composer and only show while the session is empty (see CSS).
  const composer = document.querySelector(".composer-area .composer");
  if (composer && !document.querySelector(".studio-chips")) {
    const chips = document.createElement("div");
    chips.className = "studio-chips";
    chips.setAttribute("aria-label", "Suggestions");
    for (const [label, prompt] of suggestions) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "studio-chip";
      chip.textContent = label;
      chip.addEventListener("click", () => {
        // Keep any draft, and leave the combined prompt editable before sending.
        input.value = input.value.trim() ? `${input.value.trimEnd()}\n\n${prompt}` : prompt;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.focus();
      });
      chips.append(chip);
    }
    composer.after(chips);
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

  input.setAttribute("aria-label", "Message hollow");
  input.placeholder = "Message hollow…";
  document.querySelector("#menu")?.setAttribute("aria-controls", "sidebar");
  document.querySelector("#sessions")?.setAttribute("aria-label", "Sessions");
  document.querySelector("#session-filter")?.setAttribute("aria-label", "Search sessions");
  const filter = document.querySelector("#session-filter");
  if (filter) filter.placeholder = "Search sessions";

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
