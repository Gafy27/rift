#!/usr/bin/env node
// rift: git-style client for Rift workspaces. It talks only to the Rift API, never to lakeFS or S3 directly.
import { buildCommit, keyPolicy } from '@rift/shared';
import { z } from 'zod';
import { CliError, EXIT_FAILURE, EXIT_USAGE, issueLine, takeSpace } from './cli/context';
import { agent, key } from './cli/agent';
import { login, logout, whoami } from './cli/auth';
import { access } from './cli/access';
import { update } from './cli/update';
import { members } from './cli/members';
import { space } from './cli/spaces';
import { clone, init, status, diff, pull, push, checkout, resolve } from './cli/sync';
import { materialize } from './cli/materialize';
import { mount, umount } from './cli/mount';
import { sync } from './cli/watch';
import { branch, commitRemote, log, merge, revert, ls, cat, get, put, edit, cp, mv, rm, statCmd, use } from './cli/remote';
import { find, grep } from './cli/search';
import { RiftApiError } from './client';
import { findRoot } from './state';

// scripts/build.mjs inlines RIFT_BUILD_COMMIT, so this is the commit of the image that serves this file.
const VERSION = buildCommit(process.env.RIFT_BUILD_COMMIT);

const EXPIRY_HELP = `${keyPolicy.agentKeyDefaultDays}d (default) or ${keyPolicy.agentKeyMaxDays}d`;

const HELP = `rift ${VERSION}: git-style versioned files for humans and agents

Account
  rift login [--email ADDR]                  open your browser and sign in (Google, or a code by email)
  rift logout [--space S]                    end your sign-in on this machine; --space forgets one stored agent key
  rift access list                           who may sign in and create spaces (administrators)
  rift access grant EMAIL [--role admin|creator]   admin: sign in, create spaces, manage access; creator: create spaces
  rift access revoke EMAIL                   end an address's sign-in and grants (its memberships stay)
  rift space create NAME                     create a space; you become its admin and it becomes current
  rift space list [--json]                   spaces you belong to, with your role; * marks the current one
  rift space use NAME                        make NAME current
  rift members list [--space S]              who is in a space, with their role
  rift members add EMAIL --role R [--space S]          admins only; the person may then sign in
  rift members set-role EMAIL --role R [--space S]     admins only; the last admin cannot be demoted
  rift members remove EMAIL [--space S]                admins only; their access ends on their next request
  rift whoami [--space S]                    who you are in the space, your role, and when your session ends
  rift update [--api URL]                    install the newest rift CLI from the API (checksum-verified); no sign-in needed

Agents (an agent has one key for all its spaces; a person makes it, and the agent's machine stores it)
  rift agent create --space S --name N --role read|write [--expires-in 90d]
                                             put your agent N in S, making it (and its key, shown once) if it is new. --expires-in: ${EXPIRY_HELP}
  rift agent renew KEY_ID [--space S] [--expires-in 90d]
                                             move that key's expiry; the secret stays (owner or a space admin)
  rift agent login (--key-stdin | --key-file PATH)
                                             store the agent's key here, for all its spaces; it never goes on the command line
  rift agent list [--space S]                the agents in S with their owners (admins see every agent; you see your own)
  rift agent remove KEY_ID [--space S]       take an agent out of S; its other spaces stay (admins, or the agent's owner)
  rift key renew [--space S] [--expires-in 90d]
                                             move the stored key's expiry; the secret stays
  rift key rotate [--space S]                replace the stored key; the new one lives as long as the old, from now
  rift key revoke KEY_ID [--space S]         end an agent key and every key rotated from it, in every space (who made the agent)

Clone and sync (like git; SPACE is a space name)
  rift clone SPACE[/BRANCH] [DIR] [--lazy]   download a branch into an empty DIR (default: SPACE)
                                             --lazy: fetch no file bodies; rift materialize PATH fetches them
  rift init SPACE[/BRANCH]                   point this folder at a space; files stay, nothing is downloaded
  rift materialize PATH                      fetch the lazy files under PATH (a file or a folder) from a --lazy clone
  rift status [--json]                       local changes against the last sync, and what the branch changed (ahead, behind, conflict)
  rift diff [PATH] [--json]                  show local changes as unified diffs; --json: each file's state and diff
  rift pull                                  fetch the branch and 3-way merge into your copy
  rift push [--prune] [--json] -m "message"  upload changed files and commit them (alias: commit);
                                             files missing from disk are deleted only with --prune
  rift sync [--once] [--json]                keep the branch and this folder in step: each burst of edits is one push
                                             (as rift push --prune), and commits from other clones are pulled in.
                                             Stops on conflicts: resolve them, then rift sync again.
                                             --once: pull and push what differs, then exit. --json: NDJSON.
  rift checkout [-b] BRANCH                  switch branch (-b creates it at your last synced commit)
  rift resolve PATH                          mark a conflict as resolved

Mount (Linux, needs FUSE: a branch as ordinary folders; saves upload on close)
  rift mount BRANCH [DIR]                    mount a branch at DIR (default ./BRANCH, "/" becomes "-"; created if missing, must be empty)
                                             a save that meets someone else's change is merged, or kept beside the original
  rift mount                                 list mounts: unsent saves, conflict copies, why a mount is read-only
  rift umount DIR                            commit what the mount wrote, then unmount

Branches and history
  rift use BRANCH                            the branch that paths without REF: use in this space
                                             (RIFT_BRANCH overrides it; inside a clone, the clone's branch wins)
  rift branch [list] [--json]                list branches
  rift branch create NAME [--from REF]       create a branch (default: the current branch)
  rift branch delete NAME                    delete a branch
  rift log [REF] [--json]                    commit history
  rift merge SOURCE DEST [-m "msg"] [--allow-deletes]
                                             merge on the server; conflicts are listed. A merge that would delete
                                             files is refused unless --allow-deletes. Into main it needs a human admin
  rift revert COMMIT [--branch BRANCH]       undo a commit on a branch

Without a clone (works on the server directly; a path without REF: is on the current branch)
  rift ls [-r] [--json] [[REF:]PATH]         list a folder, or show a file (-r: every path under it). Missing path: exit 1
  rift find [[REF:]PATH] [--glob G] [--json] list every file under PATH; --glob keeps names that match (*.ts, a name at any depth)
  rift grep [-iFl] [-m N] [--glob G] [--resume COMMIT:PATH [--line N]] [--json] PATTERN [[REF:]PATH]
                                             search file text on the server: path:line:text (-l: paths only, -F: plain text,
                                             -i: ignore case, -m: stop after N). Exit 0 match, 1 none, 2 error or a budget
                                             stop (partial; continue with the --resume it prints).
                                             Patterns are RE2: no backreferences or lookaround
  rift cat [REF:]PATH                        print a file
  rift get [REF:]PATH [FILE]                 download a file
  rift put FILE|- [BRANCH:]PATH [--if-match MD5 | --create-only]   (- reads stdin)
  rift edit [BRANCH:]PATH --old TEXT --new TEXT [--old TEXT --new TEXT ...] [--if-match MD5]
                                             replace text on the server: each --old must match exactly once,
                                             else nothing is written. Files over 4 MiB or binary: use put
  rift cp [-r] [REF:]PATH... [BRANCH:]PATH   copy files or folders on the server (uncommitted)
  rift mv [-r] [BRANCH:]PATH... [BRANCH:]PATH move files or folders on one branch (uncommitted)
  rift rm [BRANCH:]PATH                      delete a file (uncommitted)
  rift rm -r [-n] [BRANCH:]DIR               delete every file under a folder; -n only counts them
  rift stat [REF:]PATH [--json]              size, checksum, modified time
  rift commit [BRANCH] -m "message"          commit staged changes on a branch

Exit codes: 0 ok, 2 bad usage, 4 sync stopped because the branch kept moving, 1 any other failure. Every command takes -h / --help.

Environment: RIFT_KEY (an agent's key, rk_...; kept in memory and turned into session tokens), RIFT_API_URL,
RIFT_SPACE, RIFT_BRANCH, RIFT_INSECURE=1
  --space S    the space for this command, before or after the command name; commands that use no space ignore it
  --insecure   allow an http:// API address (local development only; same as RIFT_INSECURE=1)
`;

/** The help lines for one command: each `  rift CMD ...` line and the indented lines that continue it. */
function usageFor(cmd: string): string {
  const lines: string[] = [];
  let inside = false;
  for (const line of HELP.split('\n')) {
    if (line.startsWith('  rift ')) inside = line.split(/\s+/)[2] === cmd;
    else if (!line.startsWith('   ')) inside = false;
    if (inside) lines.push(line);
  }
  return lines.length ? `${lines.join('\n')}\n` : HELP;
}

type Handler = (args: string[]) => Promise<number>;

const commands: Record<string, Handler> = {
  login,
  logout,
  access,
  members,
  whoami,
  update,
  agent,
  key,
  space,
  clone,
  init,
  materialize,
  mount,
  umount,
  status,
  diff,
  pull,
  push,
  sync,
  checkout,
  resolve,
  branch,
  log,
  merge,
  revert,
  ls,
  find,
  grep,
  cat,
  get,
  put,
  edit,
  rm,
  cp,
  mv,
  stat: statCmd,
  use,
  // `commit` means push inside a clone, and a server-side commit of a branch outside one.
  commit: (args) => (findRoot() ? push(args) : commitRemote(args)),
};

async function main(argv: string[]): Promise<number> {
  // --insecure may appear anywhere. It sets RIFT_INSECURE, which secureApiUrl reads.
  if (argv.includes('--insecure')) process.env.RIFT_INSECURE = '1';
  // So does --space; spaceFor reads it ahead of RIFT_SPACE.
  const [cmd, ...rest] = takeSpace(argv.filter((a) => a !== '--insecure'));
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    process.stdout.write(HELP);
    return 0;
  }
  if (cmd === '--version' || cmd === '-v') {
    console.log(VERSION);
    return 0;
  }
  const handler = commands[cmd];
  if (!handler) {
    console.error(`rift: unknown command "${cmd}". Run: rift help`);
    return EXIT_USAGE;
  }
  if (rest.includes('-h') || rest.includes('--help')) {
    process.stdout.write(usageFor(cmd));
    return 0;
  }
  return handler(rest);
}

// A reader that closes early (`rift cat f | head`) is not an error.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

/**
 * Exits once everything written is out. Output to a pipe is written asynchronously, so a bare process.exit() drops what
 * is still queued: a script reading `rift grep --json | ...` lost the tail of a long answer, summary line included.
 * An empty write finishes after the writes before it.
 */
function exitAfterFlush(code: number): void {
  process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
}

main(process.argv.slice(2))
  .then(exitAfterFlush)
  .catch((err: unknown) => {
    if (err instanceof CliError) {
      console.error(`rift: ${err.message}`);
      return exitAfterFlush(err.exitCode);
    } else if (err instanceof z.ZodError) {
      console.error(`rift: ${issueLine(err)}`);
      return exitAfterFlush(EXIT_USAGE);
    } else if (err instanceof RiftApiError) {
      console.error(`rift: ${err.message} (${err.code}, HTTP ${err.status})`);
    } else if (err instanceof Error) {
      console.error(`rift: ${err.message}`);
    } else {
      console.error('rift: unexpected error');
    }
    exitAfterFlush(EXIT_FAILURE);
  });
