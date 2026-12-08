# Rift desktop (P7.1)

One window, tabs, and a top bar. Spec: [PHASE7_P7.1](../../phases/phase-7/PHASE7_P7.1_DESKTOP_SHELL.md).

- `src/`: the web UI. Plain JS and CSS, no build step.
- `src-tauri/`: the Rust side. It runs the `rift` CLI with `--json` for status, diff, push, sync and clone, reads and writes files in a clone, and watches the folder. It never calls the API.

## Run

On Linux, install the WebKitGTK 4.1 development packages first ([Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)).

    cd apps/desktop
    npm install
    npm run dev

- `rift` must be on PATH, at a version with the P7.1 `--json` flags. `RIFT_BIN` points at another binary.
- Clones live in `~/Rift/<space>`. `RIFT_DESKTOP_ROOT` moves them.

## Test

    CHROME_BIN=/path/to/chrome npm test

The UI test runs `src/` in headless Chrome with the Tauri bridge faked (`test/fake-tauri.js`). Then the Rust unit tests run.

## Choices where the spec was open

- **Pull** runs `rift status --json`, not `rift pull`. Pull merges and writes files, which P7.1 forbids.
- **Push** sends the message `Desktop: N change(s)`.
- **Sync** runs `rift sync --once --json`, as D3 says. It merges remote changes into files. See Q2 in the spec.
- **Editing** autosaves 0.8 s after the last keystroke, and Ctrl/Cmd+S saves at once. A save is refused if the file changed on disk since it was opened.
- **Access** (agents and members) is [P7.3](../../phases/phase-7/PHASE7_P7.3_ACCESS_PANELS.md). It is not built here.
