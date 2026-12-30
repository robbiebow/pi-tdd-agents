---
name: orchestrate
description: Coordinate the software development team (scout, planner, tester, builder, refiner, reviewer subagents) for medium and large projects. Use when delegating or chaining work across multiple agents.
---

# Orchestrate

Dispatch work to the team with the `subagent` tool. Subagents run in isolated context windows: they don't see this conversation, so every task must be self-contained and every handoff must carry the context the next agent needs.

## Team roster

| Agent | Role | Step | Tools |
|---|---|---|---|
| `scout` | Codebase recon, compressed findings | Before planning | read-only |
| `planner` | Test-first implementation plans | After recon | read-only |
| `tester` | Writes failing tests (red) | Before implementation | read, write, edit, bash |
| `builder` | Minimal implementation to green | After red | all |
| `refiner` | Refactors under green | After green | all |
| `reviewer` | Reviews tests + code | Before merge | read-only + tests |
| `milestone-gate` | Milestone-gate review (strictest model) | At milestone gates | read-only + tests |
| `worker` | General-purpose tasks outside TDD roles (e.g. a skill's "Agent tool" steps) | As needed | all |

Each agent file's `model:` frontmatter is the source of truth for which model runs; this table deliberately omits it so the two can't drift apart. Edit an agent file's `model:` field to change one. When `model` is omitted, the agent inherits this session's model. Agents are discovered fresh on each call, so edits take effect immediately.

## Cost discipline

- Start a fresh orchestrator session for each wave. The brief and `docs/STATUS.md` carry state between sessions; a long-lived session re-sends its whole context every turn.
- Inside a wave, run only the test files a task touches (`vitest run <paths>`). Run the full unit and integration suites only at wave and milestone gates.
- Give the reviewer a commit range and the exact test commands, not an open-ended brief.
- Never blind-retry a failed or truncated (`stopReason: length`) subagent result. Read the failure, fix the cause or the task, then re-run.
- Call the `nw_quota` tool when a wave starts (the interactive equivalent for users is `/nw-quota`); if the allowance is nearly spent, move only the builder to an OpenRouter model and say why.

## Subagent tool modes

- **Single**: `{ agent, task }` — one delegated task.
- **Parallel**: `{ tasks: [...] }` — independent tasks concurrently (max 8, 4 concurrent). Use for multiple scouts or independent builder tasks.
- **Chain**: `{ chain: [...] }` — sequential steps; `{previous}` in a task text receives the prior step's final output.

## TDD gate

The `subagent` tool checks the red and green steps in code, in every mode:

- **`spec`** (top level) is the original request and acceptance criteria. It is given to every step, and required when a `tester` or `builder` runs. The tester sees it, so leave implementation ideas out.
- **`testCommand`** is required on every `tester` task: the exact command that runs only its new test files. Name the runner directly: `npx vitest run <files>`, `npx jest <files>`, `python3 -m pytest <files>` or `vendor/bin/phpunit <file>`. Pipes, redirects and package scripts such as `npm test` are refused, because they hide the results.
- **After a tester**, every new test must have run and failed on an assertion. Tests that existed before may pass. With any other runner, or one inside a container, only the printed output is checked, and the report says so. Then the test files are committed on the current branch, and the report names the base commit for the reviewer. If a commit hook refuses, the tests stay uncommitted but show in `git diff`.
- **After a builder**, any edited or deleted test file is reported and stops a chain. Changed test configuration (such as `vitest.config.ts`, `phpunit.xml` or `pyproject.toml`) is a warning: check it yourself, and pass it on to the reviewer.
- **STOP** in a report means exactly that: don't start the next agent. Have the tester fix the tests, then run its task again.
- In a chain, the tester receives only the `## Test Brief` section of the planner's output.

Red commits are local checkpoints. Squash them with the green change before landing.

## Workflows by project size

**Small** (one behavior, obvious change): skip subagents. Do it yourself with the `build` skill.

**Medium** (several behaviors, one area):
```
chain: scout → planner → tester → builder → reviewer
```
If the reviewer reports critical findings, send a `builder` follow-up task with the findings.

**Large** (subsystem, many tasks):
1. `scout` — one thorough recon.
2. `planner` — full plan with milestones.
3. Per milestone: `tester` (red) → `builder` (green) → `refiner` (refactor) → `reviewer` (gate).
4. Parallelize *independent* builder tasks within a milestone; never parallelize tasks that touch the same files.
5. Integrate: after all milestone tasks land, run the full suite and a final `reviewer` pass on the whole diff.

## Delegation rules
0. **Parallel by default.** Independent tasks always go in a single `subagent` call with a `tasks` array; never run them one after another. If the `subagent` tool is unavailable, stop and tell the user rather than doing the work serially.
0b. **Do not skip refactor.** Run `refiner` after each green milestone; skip it only if you state why there's nothing to refactor.

1. Tasks must be self-contained: include paths, commands, and any needed findings from prior steps (paste them in; subagents can't see this conversation). Every `tester` and `builder` task names the exact command that runs its tests. Outside a chain, paste the plan's Test Brief into tester tasks, not the whole plan, and give the reviewer the base commit from the gate report.
1a. Keep each `tester` task to at most 3 related behaviors. Split larger red steps into parallel tester tasks on separate test files.
2. Use `{previous}` in chains to pass output forward. When a later step needs context from a *non-adjacent* step, inline that context into the task text yourself.
3. One agent, one concern. Don't ask the tester to implement or the builder to redesign.
4. Keep each task scoped so a subagent finishes with the suite green.
5. When a chain step fails, fix the cause yourself or adjust the task; don't blind-retry.
6. Verify yourself: after any delegation, run the test suite and read the key diffs. You own the result, not the subagent.

## Integration

After delegated work completes:
1. Run the full test suite.
2. Review the combined diff for seams between parallel tasks.
3. Summarize per agent: what ran, what changed, test status.
