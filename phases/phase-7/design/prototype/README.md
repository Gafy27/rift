# Rift Desktop (prototype)

> **Superseded layout.** The dock, floating windows and dark-mode toggle below are replaced by one window with tabs and a top bar (P7.1 D2, D3). Use this only for colours, spacing and icons. Its buttons are not the spec.

Static mock of the Phase 7 desktop. Spaces are folder icons, files open in windows, and the dock holds spaces plus Agents and Members. No sidebar, no chat.

Plain HTML/CSS/JS, no build step. Mock data only. It is not copied into Tauri as-is. P7.1 replaces every action with the CLI.

## Run it

From this directory:

    python3 -m http.server 8080

then open http://localhost:8080. Opening index.html directly also works.

## Theme

Light is the default: white and soft grey, no purple. The moon/sun button on the dock toggles a neutral dark theme. The choice is stored in localStorage. A `dark-` hash prefix forces dark, for example index.html#dark-browser.

## What is mocked

- Data is in mock-data.js.
- Sync badges on rows. "remote changed" is the behind state from P7.2, not a fifth state.
- Accept, keep local, create key, renew, and remove do not call the CLI.
- The search overlay is a Phase 8 picture. Phase 7 does not implement it.
- Grants are not drawn. P7.3 specifies that window.

## Behavior the mock is illustrating

- The editor shows the local copy. View remote is read-only.
- An open file does not change until Accept remote.
- Agents and members are dock windows, not a sidebar.
- Conflict is whole-file, per P7.2.
