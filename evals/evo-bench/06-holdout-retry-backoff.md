---
split: holdout
setup: |
  cat > retry.mjs <<'EOF'
  export async function withRetry(fn, maxAttempts = 3) {
    let lastErr;
    for (let i = 0; i <= maxAttempts; i++) {
      try {
        return await fn(i);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  }
  EOF
check: |
  node -e '
    import("./retry.mjs").then(async ({ withRetry }) => {
      let calls = 0;
      const val = await withRetry(async (attempt) => {
        calls++;
        if (attempt < 2) throw new Error("boom");
        return "ok:" + attempt;
      }, 3);
      if (val !== "ok:2" || calls !== 2) process.exit(1);
      let failCalls = 0;
      let threw = false;
      try {
        await withRetry(async () => { failCalls++; throw new Error("nope"); }, 1);
      } catch (e) {
        threw = e.message === "nope";
      }
      if (!threw || failCalls !== 1) process.exit(1);
    }).catch(() => process.exit(1));
  '
---

Fix `withRetry(fn, maxAttempts = 3)` in `retry.mjs`:
- `maxAttempts` is the exact maximum number of attempts (1-indexed `attempt` passed to `fn`, starting at `1`, clamped to at least `1`).
- Re-throw the last error if all attempts fail.
