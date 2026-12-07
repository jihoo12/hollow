---
setup: |
  cat > config.json <<'JSON'
  {
    "name": "demo",
    "server": { "port": 8080, "host": "localhost" },
    "features": ["search", "export"]
  }
  JSON
check: |
  node -e '
    const c = JSON.parse(require("fs").readFileSync("config.json", "utf8"));
    const ok = c.name === "demo" && c.server.port === 9090 && c.server.host === "localhost" &&
      JSON.stringify(c.features) === JSON.stringify(["search", "export", "import"]);
    process.exit(ok ? 0 : 1);
  '
---
In config.json, change the server port to 9090 and add "import" to the end of features. Keep everything else as it is.
