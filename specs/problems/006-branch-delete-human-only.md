# Agents cannot delete their own branches

Status: DRAFT, 2026-11-20.

## Situation
`rift branch delete` is refused for agent keys. After the benchmark, the throwaway branch `agent/instinct/bench-speed` could not be removed by the agent that created it; a human has to run the delete. The branch list already shows leftover agent branches accumulating.

## Why it hurts
Every agent task that follows the naming convention creates a branch. If agents cannot delete them, the branch list fills with scratch branches and the cleanup job lands on a human, forever.

## What would help
Let an agent key delete branches under its own prefix, `agent/<principal>/*`, and nothing else. Deletes stay refused for main, for other agents' branches and for human branches. History is already append-only, so this is auditable.

## Acceptance tests
- An agent key deleting `agent/<itself>/x` succeeds.
- The same key deleting `main`, another agent's branch or a human branch gets a 403.
- Deleted branches appear in the log, or are recoverable for some window.

## Open questions
- Hard delete, or a tombstone with an undo window?
