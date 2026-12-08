# CLI: `--space` works on every command that uses a space

Status: draft (pass 3, 2026-11-21). From [problem 014](../../specs/problems/014-space-flag-is-not-global.md).
Depends on: `resolveSpace` in `packages/cli/src/resolve.ts`. The order stays `--space`, `RIFT_SPACE`, the clone, `current_space`.

## Why

`rift help` says "`--space` works everywhere". `ls --space`, `cat --space`, and `branch list --space` exit 2, because those commands do not declare the flag. `RIFT_SPACE` works. An agent that then drops the flag runs against `current_space`.

## Decisions

### D1 — Take `--space` out once

`main` removes `--space NAME` and `--space=NAME` before the command parses its flags, the same way it already removes `--insecure`. Both `rift --space S ls` and `rift ls --space S` set the value `spaceFor()` already reads. Nothing after a bare `--` is removed. A missing value, or a value that starts with `-`, exits 2 and runs nothing.

A command that never reads a space ignores the flag. Help stops saying the flag works on every command.

## Acceptance

- Two spaces, A current and B. For `ls`, `cat`, `branch list`, `put`, and `grep`, `rift CMD --space B` and `rift --space B CMD` act on B.
- `--space` with no value, and `--space -x`, exit 2 and run nothing.
- `rift grep -- --space` searches for the text `--space`.
- `rift help` does not say the flag works on every command.

## Dropped

`--workspace`, `-s`, and `-w` as global flags. Commands that already accept them keep them.

Checking the space name, or two `--space` values, in the extractor. A bad name fails where it already fails.

Exit 2 on `clone`, `login`, and `space`. They ignore the flag.

A command class table. Restating the clone mismatch and the missing-key error.

## Changelog

| Pass | Date | Status | Change |
|------|------|--------|--------|
| 1 | 2026-11-21 | draft | Global `--space` before dispatch, command classes, help fix. |
| 2 | 2026-11-21 | draft | One extractor and the existing precedence. Dropped the command classes and the short-flag removal. |
| 3 | 2026-11-21 | draft | Cut the alias, the name check, and the precedence tests. The extractor only removes `--space`. |
