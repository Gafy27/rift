# Branch scope descriptions disagree with actual write policy

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
Gabriel confirmed on 2026-11-21 that agents with access should work on all branches except main. Current policy.ts applies agentNamespace only to branch create/delete; ordinary write actions check role and protected branches. The authorized CSV put to the shared instinct branch succeeded using the instinct agent key. Yet whoami prints branches agent/instinct/*, P1.3 says writes are restricted to that namespace, and llm.md directs work there. The advertised prefix is not evidence that ordinary writes are restricted to it.

## Why it hurts
Agents can incorrectly refuse legitimate work, while people may rely on a write restriction that the policy does not enforce. Create/delete scope, ordinary write scope and main protection are different rules and should not be conflated.

## What would help
Publish one action-specific policy matching Gabriel's decision. Keep main protected. State separately where agents may create/delete branches and where existing-branch writes are permitted. Make whoami expose those distinctions rather than one ambiguous branches label. Update the older 005/008 proposals that recommend narrower write scope.

## Acceptance tests
Using disposable authorized fixtures, verify role checks and writes to an accessible shared non-main branch, branch create/delete rules, and refusal of protected-main writes. The API, tests, guide, P1.3 and whoami must describe the same matrix. Do not test denial by attempting to change real main content.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
