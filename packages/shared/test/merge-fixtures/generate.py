#!/usr/bin/env python3
# Regenerates the golden cases: each folder holds base, ours, theirs, and either `expected` (a clean merge, the exact
# bytes of `git merge-file`) or an empty `conflict` file. Every merger of Rift text (the mount today, P5.3 and the
# desktop later) must reproduce this folder. Run: python3 generate.py
import os, shutil, subprocess, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
LINES = "".join(f"line {n}\n" for n in range(1, 11))


def swap(text, n, new):
    rows = text.splitlines(keepends=True)
    rows[n - 1] = new + "\n"
    return "".join(rows)


def drop(text, n):
    rows = text.splitlines(keepends=True)
    del rows[n - 1]
    return "".join(rows)


def insert_after(text, n, new):
    rows = text.splitlines(keepends=True)
    rows.insert(n, new + "\n")
    return "".join(rows)


CRLF = LINES.replace("\n", "\r\n")
CASES = {
    "disjoint-edits": (LINES, swap(LINES, 2, "ours 2"), swap(LINES, 9, "theirs 9")),
    "identical-edits": (LINES, swap(LINES, 5, "same"), swap(LINES, 5, "same")),
    "overlapping-edits": (LINES, swap(LINES, 5, "ours 5"), swap(LINES, 5, "theirs 5")),
    "adjacent-edits": (LINES, swap(LINES, 4, "ours 4"), swap(LINES, 5, "theirs 5")),
    "delete-and-edit-elsewhere": (LINES, drop(LINES, 3), swap(LINES, 8, "theirs 8")),
    "delete-vs-edit-same-line": (LINES, drop(LINES, 5), swap(LINES, 5, "theirs 5")),
    "both-delete-same-line": (LINES, drop(LINES, 5), drop(LINES, 5)),
    "append-on-both": (LINES, LINES + "ours tail\n", LINES + "theirs tail\n"),
    "ours-unchanged": (LINES, LINES, swap(LINES, 6, "theirs 6")),
    "theirs-unchanged": (LINES, swap(LINES, 6, "ours 6"), LINES),
    "inserts-in-different-places": (LINES, insert_after(LINES, 2, "ours new"), insert_after(LINES, 8, "theirs new")),
    "inserts-in-the-same-place": (LINES, insert_after(LINES, 5, "ours new"), insert_after(LINES, 5, "theirs new")),
    "no-trailing-newline": (LINES.rstrip("\n"), swap(LINES, 1, "ours 1").rstrip("\n"), swap(LINES, 5, "theirs 5").rstrip("\n")),
    "crlf-disjoint": (CRLF, swap(CRLF, 2, "ours 2\r").replace("\r\n\r\n", "\r\n"), swap(CRLF, 9, "theirs 9\r").replace("\r\n\r\n", "\r\n")),
    "empty-base-both-add": ("", "ours\n", "theirs\n"),
    "empty-base-one-adds": ("", "", "theirs\n"),
}

for name, (base, ours, theirs) in CASES.items():
    folder = os.path.join(HERE, name)
    shutil.rmtree(folder, ignore_errors=True)
    os.makedirs(folder)
    for part, text in (("base", base), ("ours", ours), ("theirs", theirs)):
        with open(os.path.join(folder, part), "wb") as f:
            f.write(text.encode())
    with tempfile.TemporaryDirectory() as tmp:
        for part in ("base", "ours", "theirs"):
            shutil.copy(os.path.join(folder, part), os.path.join(tmp, part))
        run = subprocess.run(["git", "merge-file", "-p", "ours", "base", "theirs"], cwd=tmp, capture_output=True)
    if run.returncode == 0:
        with open(os.path.join(folder, "expected"), "wb") as f:
            f.write(run.stdout)
    elif run.returncode > 0:
        open(os.path.join(folder, "conflict"), "wb").close()
    else:
        raise SystemExit(f"git merge-file failed on {name}: {run.stderr.decode()}")
print(f"wrote {len(CASES)} cases")
