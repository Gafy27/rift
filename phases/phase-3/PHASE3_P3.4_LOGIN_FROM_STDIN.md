# P3.4 — Login from stdin

Closes 6b. 6a is already done.

A script can put the key in `RIFT_KEY` or answer a prompt. A pipe works only because the prompt reads stdin. There is no flag for it.

## Do

`rift login --key-stdin` reads one line from stdin and uses it as the key. It does not prompt. If stdin is a terminal or empty, exit 1: `--key-stdin needs the key on stdin`.

`rak_` goes to the account slot. `rk_` still needs `--space`. Then the existing verify-and-store path.

```sh
printf '%s\n' "$KEY" | rift login --api https://YOUR_RIFT --key-stdin
```

`RIFT_KEY` still works when the flag is absent. README and `rift help` show the pipe. Do not lead with `RIFT_KEY`.

## Done when

- A valid `rak_` on stdin logs in. An `rk_` without `--space` exits 1 asking for `--space`.
- A terminal or an empty pipe exits 1 with that message.
- `rift help` lists `--key-stdin`.
- The README login example is the pipe.
