---
setup: |
  cat > stats.mjs <<'JS'
  export function median(values) {
    const sorted = values.sort();
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }
  JS
  cat > test.mjs <<'JS'
  import assert from "node:assert/strict";
  import { median } from "./stats.mjs";
  const input = [10, 9, 2, 100];
  assert.equal(median(input), 9.5);
  assert.deepEqual(input, [10, 9, 2, 100], "median must not reorder its input");
  assert.equal(median([3, 1, 2]), 2);
  console.log("ok");
  JS
  sha1sum test.mjs > .test.sha1
check: sha1sum -c --quiet .test.sha1 && node test.mjs
---
`node test.mjs` fails. Fix stats.mjs so the test passes. Don't change test.mjs.
