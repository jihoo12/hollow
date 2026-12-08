---
split: train
setup: |
  cat > service.config.json <<'EOF'
  {
    "service": "billing-api",
    "retries": {
      "max": 2,
      "backoffMs": 500
    },
    "features": {
      "auditLog": true,
      "strictMode": false
    }
  }
  EOF
check: |
  node -e '
    const fs = require("node:fs");
    const cfg = JSON.parse(fs.readFileSync("service.config.json", "utf8"));
    if (cfg.service !== "billing-api") process.exit(1);
    if (cfg.retries?.max !== 5) process.exit(1);
    if (cfg.retries?.backoffMs !== 500) process.exit(1);
    if (cfg.features?.auditLog !== true) process.exit(1);
    if (cfg.features?.strictMode !== true) process.exit(1);
    if (cfg.features?.rateLimit !== 120) process.exit(1);
  '
---

Update `service.config.json` so that:
- `retries.max` is `5`
- `features.strictMode` is `true`
- `features.rateLimit` is `120`

Preserve all other existing keys and ensure the JSON file remains valid.
