# Eval tasks

`hollow --eval evals` runs every `*.md` task here against the active profile; `--profile default,research`
compares several, `--repeat 3` runs each task three times. Each run starts in an empty temporary folder.

```
---
setup: shell commands that prepare the folder (optional)
check: a shell command that exits 0 when the task was done right
---
The prompt the agent gets.
```

A value can span lines: write `key: |` and indent the following lines by two spaces.
Files starting with `_` and this README are skipped.

For an example that grades the tests an agent writes, see [Testbench](testbench/README.md).

For paired diagnosis-only and repair tasks, see [Explain vs fix](intent/README.md).

## Train and holdout for `--evolve`

- Set `split: holdout` in a task's front matter to reserve it for verification. With explicit split labels, all other tasks in the main folder are training tasks.
- `--holdout DIR` adds all tasks in `DIR` to the holdout set, including when the main folder already contains inline holdouts. Use unique filenames across both folders.
- With no split labels or holdout folder, every third task in filename order is held out if the suite has at least four tasks. Smaller unlabelled suites are all training. An evolution run needs at least one training task.

Only training evaluations feed back into mutation proposals. Holdout scores stay in the run archive for review. This is a separation in the data passed to proposers, not a filesystem sandbox.
