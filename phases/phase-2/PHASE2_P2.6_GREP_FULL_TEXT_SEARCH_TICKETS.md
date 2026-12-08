# P2.6 tickets

Spec: [`PHASE2_P2.6_GREP_FULL_TEXT_SEARCH.md`](PHASE2_P2.6_GREP_FULL_TEXT_SEARCH.md).

Before writing the streaming `POST /grep` handler, read `node_modules/next/dist/docs/` from `apps/api`. This Next.js version has breaking changes.

| # | What | Done when |
|---|------|-----------|
| 1 | `find` matches names. `grep` matches file text. `--glob` on `grep` only chooses files. Flags are `-i -n -l -F -m`. | Spec acceptance. |
| 2 | Later. Context lines: `-A`, `-B`, `-C`, and `--` between groups. | Not this pass. |
