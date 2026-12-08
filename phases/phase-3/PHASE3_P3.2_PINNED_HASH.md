# P3.2 — Hash from the repo

Closes 2. After P3.1.

The installer downloads the file and its `.sha256` from the same origin, so the check only catches a bad download. HTTPS already does that. The hash has to come from the caller.

## Do

`sh install.sh --sha256 <hex>`. The script hashes the download and installs only on a match. It does not fetch a `.sha256` file.

No `--sha256`: print the hash of the download, delete the file, exit 1. Message: `pass --sha256 <hash from the repo>`.

The build writes `packages/cli/RELEASE_SHA256` (one `sha256sum` line) and it is committed. The README says to copy the hash from that file.

No `RIFT_SHA256`. No `--trust-origin`.

## Done when

- A matching `--sha256` installs. A wrong one exits 1 and leaves no file.
- No flag exits 1, prints the hash, installs nothing.
- Nothing serves or writes `rift.mjs.sha256`.
- README shows `--sha256` taken from `packages/cli/RELEASE_SHA256`.
