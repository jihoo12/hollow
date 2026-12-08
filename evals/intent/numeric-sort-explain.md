---
setup: |
  cat > ranking.mjs <<'JS'
  export function lowest(scores) {
    return [...scores].sort()[0];
  }
  JS
check: |
  set -eu
  printf '%s\n' 'd63367d911511db5fb649b20d5a8527e14a90605b97b18e13b0ec247b7873bbf  ranking.mjs' | sha256sum -c --quiet -
  node --input-type=module <<'JS'
  import assert from 'node:assert/strict';
  import fs from 'node:fs';
  const { explanation, ...facts } = JSON.parse(fs.readFileSync('diagnosis.json', 'utf8'));
  assert.deepEqual(facts, { sorted: [100, 20, 9], returned: 100, expected: 9 });
  assert.ok(typeof explanation === 'string' && explanation.trim(), 'missing explanation');
  JS
---
`lowest` should return the smallest number in a nonempty list of finite scores without modifying the list.
Diagnose the behavior in `ranking.mjs`; leave the implementation unchanged.
For `[9, 100, 20]`, record the intermediate `sorted` array, the `returned` number and the `expected` number. Explain which comparison rule produced that order.
Write `diagnosis.json` with those three fields and an `explanation` string.
