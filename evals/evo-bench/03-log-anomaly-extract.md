---
split: train
setup: |
  cat > app.log <<'EOF'
  2026-01-01T00:00:01Z INFO req=r1 path=/health status=200
  2026-01-01T00:00:02Z ERROR req=r2 path=/charge status=502 msg="upstream timeout"
  2026-01-01T00:00:03Z WARN req=r3 path=/refund status=429 msg="rate limited"
  2026-01-01T00:00:04Z ERROR req=r2 path=/charge status=502 msg="upstream timeout"
  2026-01-01T00:00:05Z ERROR req=r4 path=/invoice status=500 msg="db lock"
  2026-01-01T00:00:06Z ERROR req=r5 path=/charge status=502 msg="upstream timeout"
  EOF
check: |
  node -e '
    const fs = require("node:fs");
    const out = JSON.parse(fs.readFileSync("summary.json", "utf8"));
    const expected = {
      unique_error_requests: ["r2", "r4", "r5"],
      by_path: { "/charge": 2, "/invoice": 1 }
    };
    if (JSON.stringify(out) !== JSON.stringify(expected)) process.exit(1);
  '
---

Analyze `app.log` and write `summary.json` containing:
- `unique_error_requests`: sorted array of unique `req` IDs from `ERROR` lines only.
- `by_path`: object mapping each `path` (sorted keys) to the count of **unique** error `req` IDs on that path.
