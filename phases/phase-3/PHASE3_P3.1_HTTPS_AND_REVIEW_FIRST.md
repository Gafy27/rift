# P3.1 — HTTPS and review first

Closes 1, 3, 4.

The CLI already refuses an `http://` API URL. The installer does not: it copies the request's protocol. The docs show only `curl | sh`.

## Do

The script exits 1 with `rift install: <url> is not https` unless the URL is `https`, or the host is `localhost` or `127.0.0.1`. A shell `case` is enough. Do not share a constant with the CLI.

README and the home page show:

```sh
curl -fsSLO https://YOUR_RIFT/install.sh
less install.sh
sh install.sh
```

One line under that, labelled shortcut: `curl -fsSL https://YOUR_RIFT/install.sh | sh`.

## Done when

- `GET /install.sh` with `x-forwarded-proto: http` and a non-local host returns a script that exits 1 before any download.
- The same with `https`, and with `localhost` over `http`, installs.
- README and the home page lead with download, read, run.
