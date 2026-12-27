# agent-models

Model management for the TDD subagent team: strong-reasoning roles on
OpenRouter, everything else on Neuralwatt.

`/agent-models` reviews each subagent's `model:` frontmatter against a role
policy and keeps `~/.pi/agent/settings.json` → `enabledModels` in sync with the
models the team actually uses. Strong-reasoning roles are served by the
`openrouter` provider; all other roles come from `neuralwatt`. No other
provider is ever selected, and no `-flex` variant is ever assigned.

## Commands

```text
/agent-models                    # review only (default)
/agent-models review             # review only
/agent-models sync               # only sync enabledModels
/agent-models apply              # review each proposed change: accept/reject/amend
/agent-models apply --yes        # accept every proposed change without asking
/agent-models apply --project    # also include ./.pi/agents
```

`apply` walks each proposed agent change and asks **Accept**, **Reject**,
**Amend**, **Accept all remaining**, or **Reject all remaining**. Amend opens a
validated `provider/model[:thinking]` prompt; cancelling a prompt rejects that
change. Rejected changes keep the agent's current model, and `enabledModels` is
synced from the models the team ends up using. Without a UI (print/RPC) or with
`--yes`, every change is accepted.

`apply` snapshots each changed agent file and `settings.json` to
`~/.pi/agent/snapshots` (last 10 per file) and writes atomically.
It never touches agents without a role policy.

## Policy

1. **Two providers.** Strong-reasoning roles (milestone-gate, reviewer,
   planner) select from `openrouter`; every other role selects from
   `neuralwatt`. If the catalogue also contains Anthropic or anything else, it
   is ignored. A pin outside these providers is reported as
   `unavailable → fix`. Exact entries from other providers are pruned from
   `enabledModels`.
2. **Auth is required.** If neither allowed provider is logged in (`/auth`), no
   assignments are made and the command warns per missing provider.
3. **No -flex variants.** `-flex` endpoints are excluded from selection
   entirely; agents pin the standard models. Flex entries already in
   `enabledModels` are kept — they may be in active use (e.g. as the session
   default model).
4. **Tracking aliases for stability.** Delivery and recon roles pin `nw-small`,
   `nw-flash`, and `nw-large`, so a catalogue refresh never strands them on a
   retired family name. `builder` runs the flash alias at high thinking (with
   `nw-large` as fallback) to reason carefully about pre-written tests.
5. **OpenRouter frontier models for strong reasoning.** The milestone gate
   leads with `openrouter/~openai/gpt-astra-latest` (OpenAI's frontier tier,
   auto-updating latest); reviewer and planner lead with
   `openrouter/~anthropic/claude-opus-latest`. Both fall back to the pinned
   version and then `neuralwatt/nw-large`.
6. Non-interactive `:batch` endpoints and decision-only models (`clef`) are
   excluded from selection.

Current assignments:

| Agent | Model | Thinking | Reasoning |
|---|---|---|---|
| milestone-gate | `openrouter/~openai/gpt-astra-latest` | medium | required |
| reviewer | `openrouter/~anthropic/claude-opus-latest` | medium | required |
| planner | `openrouter/~anthropic/claude-opus-latest` | medium | required |
| builder | `neuralwatt/nw-flash` | high | optional |
| tester | `neuralwatt/nw-large` | low | optional |
| refiner | `neuralwatt/nw-large` | low | optional |
| scout | `neuralwatt/nw-flash` | off | optional |
| worker | `neuralwatt/nw-flash` | low | optional |

Edit `ROLE_POLICIES` in `index.ts` to tune the team. Preferences are ordered
globs (`provider/model`, `*` allowed); the first available match wins.
If none match, the best-quality model from the role's providers is used.

## enabledModels sync

- Drops exact entries whose model is no longer in the catalogue.
- Drops exact entries from providers other than Neuralwatt and OpenRouter.
- Adds every model assigned to an agent if not already covered.
- Keeps glob entries, warning about globs that currently match nothing.
- Deduplicates and preserves order.
- Keeps standard (non-flex) Neuralwatt entries even when their `-flex` twin
  exists.

Run `/agent-models apply` after a catalogue refresh or policy change.

## Development

```bash
cd ~/.pi/agent/extensions/agent-models
npm test
npm run typecheck
```

81 unit tests cover parsing, glob matching, provider role policies, no-flex
exclusion, version/cost ordering, batch and classifier exclusion, authenticated-provider filtering, frontmatter edits,
assignment planning, accept/reject/amend decisions, `enabledModels` sync
(keeping standard variants), and report rendering.

## Notes

- Agents are discovered fresh per subagent call, so `apply` takes effect
  immediately for new delegations. Run `/reload` after editing this extension.
- The extension uses `ctx.modelRegistry.getAll()`; it sees the same catalogue as
  `/model`, then filters it to the allowed providers.
