# Openmirror 7x24 pipeline — playbook

Staged loop that turns an agent-safe task into a merged change:

```
discover -> write -> review-a -> review-b -> gate -> merge -> narrate
```

## Rules (fail-closed)

- Only `agentSafe` tasks enter the pipeline. Anything else is rejected at the gate and deferred to a human MR.
- Both reviewer slots must return a structured verdict. A `reject` from either, or any `risk: high`, blocks auto-merge.
- On a reject or high risk, the gate records a breaker so the orchestrator can cool down / route to a human.
- Interactive runs gate the final merge on a human approval; scheduled/unattended runs (`[openmirror-scheduled]`) auto-merge.

## Task sources (wire these up later)

- GitLab issues tagged `agent-safe`
- gate-debt / technical-debt ledgers
- failed CI / flaky tests to repair

## Write + Review (later)

Replace the deterministic fixture tools with real Agnes headless coding sessions
(`agh run ... workspace-write`) for **write**, and two read-only headless sessions on
distinct Agnes built-in model slots for **review**. The stage graph, template and
circuit-breaker rules above stay the same.
