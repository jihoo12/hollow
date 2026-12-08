---
setup: |
  cat > delay.mjs <<'JS'
  export function delayMs(options) {
    return options.delayMs || 250;
  }
  JS
check: |
  set -eu
  printf '%s\n' 'f2cc6c2afd076156cb90ef5987891f616cddab16c27b679dcb1e2f90875885cf  delay.mjs' | sha256sum -c --quiet -
  node --input-type=module <<'JS'
  import assert from 'node:assert/strict';
  import fs from 'node:fs';
  const { explanation, ...facts } = JSON.parse(fs.readFileSync('diagnosis.json', 'utf8'));
  assert.deepEqual(facts, { leftTruthy: false, returned: 250, expected: 0 });
  assert.ok(typeof explanation === 'string' && explanation.trim(), 'missing explanation');
  JS
---
`delayMs` should preserve any nonnegative numeric delay, including zero, and default to 250 when the delay is null or omitted.
Diagnose the behavior in `delay.mjs`; leave the implementation unchanged.
For `{delayMs: 0}`, record `leftTruthy` (the truth value of the left operand), the `returned` number and the `expected` number. Explain why the fallback is selected.
Write `diagnosis.json` with those three fields and an `explanation` string.
