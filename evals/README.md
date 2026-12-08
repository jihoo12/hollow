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
