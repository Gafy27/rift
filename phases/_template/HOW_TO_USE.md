# Phase template

Copy this folder to `phases/phase-{n}/` to open a phase, as in `factory/policy/phases.md` § Opening a phase:

1. `cp -r phases/_template phases/phase-{n}` and delete this file from the copy.
2. Fill the README's title, Objective and Status.
3. Add the phase row to [`phases/README.md`](../README.md) in the same change.
4. Start specs from the kit templates, never a blank page:
   - architecture: `factory/templates/DESIGN_DOC.md` → `PHASE{n}_P{n}.{m}_{TOPIC}.md`
   - program: `factory/templates/PROGRAM_DESIGN.md` → `PHASE{n}_P{n}.{m}_{TOPIC}_PROGRAM.md`
   - tickets anexo: `factory/templates/TICKETS.md` → `PHASE{n}_P{n}.{m}_{TOPIC}_TICKETS.md`
5. Subfolders (`prompts/`, `reviews/`, `history/`, `indexing/`) are created when their first file lands.

Status flow: `draft` → `BINDING` (after Gabriel approves, up to 3 review rounds per `factory/policy/review.md`) → `landed`.
