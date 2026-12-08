REVERSED (2026-11-25). Line-level merge is back, with rules in PHASE5_P5.3_MERGE_RULES.md. This cut is kept for the record.

# P5.5: Line-level merge — cut

Status: cut (2026-11-22). Not part of this phase.

## Decision

Same-path edits stay whole-file conflicts. `planMerge` (`packages/shared/src/merge.ts`) compares paths. The CLI already keeps both sides: conflict markers for text, `<path>.remote` for binary (`sync.ts:103-116`). P5.4 pauses that path and keeps syncing the rest.

## Why

Two agent edits merged line by line can be valid text and a broken file. A paused conflict is the safer result, and it is the one the code already produces.
