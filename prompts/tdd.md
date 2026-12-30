---
description: Pure red-green-refactor cycle for a focused change
argument-hint: "<behavior to add>"
---

Use the subagent tool with the chain parameter to execute this TDD cycle for: $@

Set `spec` to the behavior above, word for word, plus any acceptance criteria the user gave. Set `testCommand` on the tester step to the exact command that runs only the new test file (name the runner directly, such as `npx vitest run <file>`, `python3 -m pytest <file>` or `vendor/bin/phpunit <file>`, not a package script), and name that file in the tester's task.

1. First, use the "tester" agent to write failing tests that specify: $@ (the tests must fail because the behavior is missing; the tool checks this in code, commits the red tests, and stops the chain unless every new test fails on an assertion)
2. Then, use the "builder" agent to write the minimal implementation that makes the tests from the previous step pass (use {previous} placeholder)
3. Finally, use the "refiner" agent to refactor the new code while keeping the suite green (use {previous} placeholder)

Do not let the builder add behavior beyond what the tests specify. If the change touches unfamiliar code, run a "scout" agent first and inline its findings into the tester's task.
