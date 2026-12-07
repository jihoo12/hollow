# Testbench

`testbench` is a hollow profile for writing and verifying tests. Switch with
`/profile testbench` in the REPL, or run:

```sh
node src/main.ts --profile testbench "Add regression tests for this bug"
```

To compare it with `default` on the same task (requires a configured model):

```sh
node src/main.ts --eval evals/testbench --profile default,testbench --repeat 3
```

The shipping task grades the tests the model writes. They must pass against
unchanged production code and fail against four deliberately broken variants.
Each eval run starts in a fresh directory; variants run in a separate copy.

Verify the grader itself without a model or API credentials:

```sh
node --test test/testbench.test.ts
```
