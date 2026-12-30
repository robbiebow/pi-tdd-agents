---
description: Decompose a coding task into parallel waves for the TDD subagent team and execute it
argument-hint: "<task or plan>"
---
Use the `parallelize-plan` skill to break down this task into dependency-ordered waves for the TDD subagent team: $@

Show the decomposition and ask the user to confirm before executing.

Then execute wave by wave:
- Run each wave as one parallel `subagent` call with `spec` and `tasks: [{ agent, task }, ...]`; every `tester` task also needs `testCommand`
- Waves run sequentially; each waits for the prior wave
- Paste the findings each wave needs into its task text
- After the last wave, run the full suite and a final `reviewer` pass
