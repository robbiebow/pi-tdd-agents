---
description: Review the current diff with the reviewer agent
argument-hint: "[focus]"
---

Use the subagent tool to run the "reviewer" agent. Ask it to review the current uncommitted changes: staged, unstaged, and untracked files. Also give it the base commit from the TDD gate report when one exists.

Pass the original request as `spec` when you know it. Ask the reviewer to run the full test suite and review the diff, including deleted or weakened tests. Ask it to report findings by severity: critical, warnings, suggestions. Focus: ${1:-correctness, test quality, security, and maintainability}.

If the reviewer reports critical findings, present them and offer to fix them with the "builder" agent.
