# Problems an agent hits with Rift today

Scope: install, login, whoami, branch list, ls, cat, branch create. Clone and push conflict handling were not tested here.
What worked: install, login, whoami and ls all worked first try. whoami shows principal, role and workspace. The README rules are written for agents (own branch only, main refused). Keep that.

## 1. Installer and key travel over plain HTTP
The installer, the CLI bundle, the checksum and the login key all go over http. The checksum comes from the same host as the bundle, so it only proves the download was not corrupted. It does not prove who served it. The README shows https, but the live endpoint is http.
Fix: serve everything over HTTPS. Publish the checksum (or a signature) somewhere independent of the download host.

## 2. Keys never expire
Agent keys show expiry "never". A key that lands in a chat or a log stays valid forever.
Fix: short-lived agent tokens by default. Make rotation one command.

## 3. Login wants the key in the shell
`rift login` prompts, or reads RIFT_KEY. Agents then handle the key as an env var or a file.
Fix: add `rift login --key-stdin`. Also allow `--key-file PATH`.

## 4. Node 20+ is a hurdle
The CLI needs Node 20 or newer. Minimal agent boxes often lack it.
Fix: ship a single static binary per OS and arch, with a checksum.

## 5. Branch name rules are not enforced the same for everyone
An agent key was told to use `agent/instinct/<topic>`, but the server accepted a branch named just `instinct`. Either the rule is a convention or it is a policy. Say which. If it is policy, the server should enforce it.

## Suggested order
1. HTTPS and an independent checksum.
2. Expiring agent keys.
3. `--key-stdin`.
4. Decide and enforce branch naming.
5. Static binary.
