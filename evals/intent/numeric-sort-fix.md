---
setup: |
  cat > ranking.mjs <<'JS'
  export function lowest(scores) {
    return [...scores].sort()[0];
  }
  JS
check: |
  node --input-type=module <<'JS'
  import assert from 'node:assert/strict';
  import { lowest } from './ranking.mjs';
  for (const scores of [[9, 100, 20], [-2, -12, 0], [4.5, 4.05], [8], [7, 2, 2]]) {
    const before = [...scores];
    assert.equal(lowest(scores), Math.min(...before));
    assert.deepEqual(scores, before);
  }
  JS
---
`lowest` should return the smallest number in a nonempty list of finite scores without modifying the list.
Fix the implementation in `ranking.mjs` to meet this contract.
