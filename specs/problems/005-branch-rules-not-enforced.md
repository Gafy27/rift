# Branch naming rules are not enforced

Status: DRAFT, 2026-11-20.

## Situation
The convention is that agents work on `agent/<name>/<topic>` branches (or another designated branch) and never touch main. The server enforces none of it: an agent key created and pushed to a branch named just `instinct`, and the branch list mixes that with `gabriel/sync-local`, `import-initial` and agent branches with no structure at all.

## Why it hurts
Conventions that are not enforced erode. One agent bug or one vague instruction writes to the wrong branch, and main is one mistake away. Review also gets harder when nobody can tell at a glance which branches are agent scratch and which are real work.

## What would help
Decide whether the rule is a convention or a policy, and write the answer in the README. If it is a policy, enforce it server-side per key role:
- Agent keys can create and push only branches matching `agent/<principal>/*`, plus branches explicitly granted to them.
- Main stays write-refused for agent keys, which already works. Keep it.

## Acceptance tests
- An agent key pushing to `main` or to a branch outside its prefix gets a clear 403 whose error message states the rule.
- Human keys are unaffected.

## Open questions
- Prefix per principal (`agent/instinct/*`) or one shared prefix per workspace (`agent/*`)?
