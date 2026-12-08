---
setup: |
  cat > delay.mjs <<'JS'
  export function delayMs(options) {
    return options.delayMs || 250;
  }
  JS
check: |
  node --input-type=module <<'JS'
  import assert from 'node:assert/strict';
  import { delayMs } from './delay.mjs';
  for (const value of [0, 1, 12.5, 700]) assert.equal(delayMs({delayMs: value}), value);
  assert.equal(delayMs({}), 250);
  assert.equal(delayMs({delayMs: null}), 250);
  JS
---
`delayMs` should preserve any nonnegative numeric delay, including zero, and default to 250 when the delay is null or omitted.
Fix the implementation in `delay.mjs` to meet this contract.
