# Explain vs fix

Each pair starts from the same buggy module and contract: `numeric-sort` ranks numbers as strings; `zero-default` replaces a valid zero delay. Only the requested action changes. Run all four tasks from the repository root with a configured model:

```sh
node src/main.ts --eval evals/intent --profile default --repeat 3
```

Read the per-task pass counts together: passing a fix but failing its explanation can indicate an unsolicited edit or an incorrect diagnosis. Inspect `check_output`, `answer`, and `trace` in the reported `.hollow/evals/*.json` to tell them apart.

The runner checks workspace files, not chat text. Explain prompts therefore request `diagnosis.json`: the check compares the predicted intermediate, actual and expected values, requires nonempty explanation text, and verifies the original module's SHA-256. It does not judge prose quality. Fix checks instead import the module and exercise the contract on multiple inputs, including mutation or fallback edge cases.

Verify the fixture checks without a model (requires Bash, `sha256sum`, and the project's Node runtime):

```sh
node --test evals/intent/checks.test.mjs
```
