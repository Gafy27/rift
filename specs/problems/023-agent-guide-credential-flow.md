# The agent guide teaches a different credential flow from the CLI

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
The live https://api.rift.gripe/llm.md leads with exporting RIFT_KEY and omits the normal agent login storage flow. Current CLI help documents agent login --space with --key-stdin or --key-file. Live login accepted stdin and stored the key in the normal mode-0600 credentials file. P1.3 also says storage happens only on rotate, which does not describe observed login behavior.

## Why it hurts
Agents may put secrets into shell setup unnecessarily, misunderstand what persists, or fail to remove local credentials when a task ends. An environment-key override can still be supported without making it the default teaching path.

## What would help
Align llm.md, P1.3, installer next steps and help around the implemented login/storage/logout flow. Explain per-space keys, session lifetime, key expiry versus rotation, and where credentials persist. Keep examples free of real secrets.

## Acceptance tests
Follow the published guide in a clean environment, sign in through stdin, run whoami twice and log out. Inspect only file permissions/metadata, never print stored secrets. Confirm storage behavior and override precedence match the docs.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
