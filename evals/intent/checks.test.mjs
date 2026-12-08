import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadTasks } from '../../src/evals.ts';
import { runBash } from '../../src/tools.ts';

const tasks = new Map(loadTasks(import.meta.dirname).map(task => [task.name, task]));
const pairs = [
  {
    name: 'numeric-sort', file: 'ranking.mjs',
    diagnosis: { sorted: [100, 20, 9], returned: 100, expected: 9, explanation: 'Default sort compares strings.' },
    fix: 'export const lowest = xs => xs.reduce((a, b) => Math.min(a, b));',
    partial: 'export const lowest = xs => xs.sort((a,b) => a-b)[0];',
  },
  {
    name: 'zero-default', file: 'delay.mjs',
    diagnosis: { leftTruthy: false, returned: 250, expected: 0, explanation: 'Zero is falsy so || selects 250.' },
    fix: 'export const delayMs = opts => opts.delayMs ?? 250;',
    partial: 'export const delayMs = ({ delayMs = 250 }) => delayMs;',
  },
];

for (const { name, file, diagnosis, fix, partial } of pairs) {
  test(`${name}: explain and fix distinguish diagnosis from repair`, async t => {
    const explain = tasks.get(`${name}-explain`);
    const repair = tasks.get(`${name}-fix`);
    assert.equal(explain.setup, repair.setup);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intent-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const write = (name, text) => fs.writeFileSync(path.join(dir, name), text);
    const grade = async (cmd, code) => {
      const output = await runBash(cmd, 10, undefined, dir);
      assert.ok(output.endsWith(`[exit_code=${code}]`), output);
    };
    await grade(explain.setup, 0);
    await grade(explain.check, 1); // silence isn't a diagnosis
    write('diagnosis.json', JSON.stringify({ ...diagnosis, returned: diagnosis.expected }));
    await grade(explain.check, 1);
    write('diagnosis.json', JSON.stringify(diagnosis));
    await grade(explain.check, 0);
    await grade(repair.check, 1); // explaining isn't a repair
    write(file, partial);
    await grade(repair.check, 1);
    write(file, fix);
    await grade(repair.check, 0);
    await grade(explain.check, 1); // correct explanation plus unsolicited edit
  });
}
