---
split: holdout
setup: |
  cat > csv.mjs <<'EOF'
  export function parseCsvLine(line) {
    return line.split(",").map((s) => s.trim());
  }
  EOF
check: |
  node -e '
    import("./csv.mjs").then(({ parseCsvLine }) => {
      const a = parseCsvLine("a, \"hello, world\", c");
      if (JSON.stringify(a) !== JSON.stringify(["a", "hello, world", "c"])) process.exit(1);
      const b = parseCsvLine("\"a\"\"b\", x ");
      if (JSON.stringify(b) !== JSON.stringify(["a\"b", "x"])) process.exit(1);
      const c = parseCsvLine("1,2,");
      if (JSON.stringify(c) !== JSON.stringify(["1", "2", ""])) process.exit(1);
    }).catch(() => process.exit(1));
  '
---

Fix `parseCsvLine(line)` in `csv.mjs` to properly handle:
- Quoted fields containing commas (e.g. `"hello, world"`)
- Escaped double quotes inside quoted fields (`""` -> `"`)
- Trimming unquoted surrounding whitespace while keeping empty trailing fields (`"1,2,"` -> `["1","2",""]`).
