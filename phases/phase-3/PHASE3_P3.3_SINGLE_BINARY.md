# P3.3 — One binary, no Node

Closes 5. After P3.2. `RELEASE_SHA256` then has one line per target.

The installer needs Node 20+. The CLI has no native modules. It shells out to `security`, `secret-tool`, and `diff`, so it compiles to one executable.

## Do

`bun build --compile` for `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`. The build script lists those four strings. No Windows. Delete the `rift.mjs` bundle once the binaries exist.

Binaries are release assets on the repo host (Bitbucket downloads). The installer URL is that fixed base plus the target name. No API setting for it.

`uname -s` and `uname -m` pick the file. An unknown pair exits 1 and prints the pair. Check `--sha256` for that file (P3.2), install to `~/.local/bin/rift`. No launcher, no `node` check. The binary's default API URL is the one baked in at build time.

## Done when

- `rift --version` works with no Node on `PATH`.
- One command builds the four binaries and `RELEASE_SHA256` lists them.
- An unknown `uname` pair exits 1 with the pair in the message.
- `install.sh` has no `node` check and no launcher.
- README and the home page do not say Node 20+.
