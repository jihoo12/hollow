import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadTasks } from "../src/evals.ts";
import { runBash } from "../src/tools.ts";
import { tempDir } from "./helpers.ts";

const evalDir = fileURLToPath(new URL("../evals/testbench/", import.meta.url));

test("testbench grader accepts boundary checks and rejects a happy-path-only suite", async (t) => {
  const task = loadTasks(evalDir).find(({ name }) => name === "shipping-boundaries");
  assert.ok(task);
  const cwd = tempDir(t);
  // The candidate suite needs its own runner, not our node:test worker context.
  const run = (command: string) => runBash(`unset NODE_TEST_CONTEXT\n${command}`, 10, undefined, cwd);
  const setup = await run(task.setup);
  assert.match(setup, /\[exit_code=0\]$/, setup);

  const candidate = path.join(cwd, "shipping.test.mjs");
  const prefix = `
    import assert from 'node:assert/strict';
    import { test } from 'node:test';
    import { shippingCost } from './shipping.mjs';
  `;
  fs.writeFileSync(candidate, prefix + `test('typical order', () => assert.equal(shippingCost(1000), 499));`);
  const weak = await run(task.check);
  assert.match(weak, /Expected a failing test for free shipping starts one cent late/, weak);
  assert.match(weak, /\[exit_code=1\]$/, weak);

  fs.appendFileSync(candidate, `
    test('threshold', () => {
      assert.equal(shippingCost(4999), 499);
      assert.equal(shippingCost(5000), 0);
      assert.equal(shippingCost(5001), 0);
    });
    test('invalid totals', () => {
      assert.throws(() => shippingCost(-1), RangeError);
      assert.throws(() => shippingCost(1.5), RangeError);
      assert.throws(() => shippingCost(Number.MAX_SAFE_INTEGER + 1), RangeError);
    });
  `);
  const strong = await run(task.check);
  assert.equal(strong.match(/^Caught regression:/gm)?.length, 4, strong);
  assert.match(strong, /\[exit_code=0\]$/, strong);
});
