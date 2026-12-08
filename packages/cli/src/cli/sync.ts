import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve as resolvePath } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import type { RiftClient } from '../client';
import { BRANCH_PROTECTION_ENABLED, chunks, isProtectedBranch, mapLimit, PROTECTED_BRANCHES, transferLimits } from '@rift/shared';
import { downloadFile, localPath, looksBinary, removeFile, scanFile, scanTree, uploadFile } from '../files';
import { isRuleFile, loadRules, reloadFor, visible } from '../ignore';
import {
  describeConflict,
  localChanges,
  planPull,
  remoteConflicts,
  type PullAction,
  type Snapshot,
  type LocalChanges,
} from '../plan';
import { baseSnapshot, findRoot, snapshotToRecord, writeState, type State } from '../state';
import { ABSENT, args1, argv, bytes, CliError, cloneContext, context, EXIT_BRANCH_MOVED, fail, shortId, usage } from './context';

const LOCAL_MARK = '<<<<<<< local';
/** A conflict is a line that starts with the marker. The same text can sit inside a line, as it does in this file. */
export const hasConflictMarker = (text: string): boolean => text.split('\n').some((line) => line.startsWith(LOCAL_MARK));
const BRANCH_MOVED = 'branch keeps moving: rift sync pulled and retried, then stopped. Run rift sync again when it is quiet';
const PUSH_MESSAGE = 'pass a commit message: rift push -m "what changed"';

// --- helpers -----------------------------------------------------------------

async function remoteSnapshot(client: RiftClient, commit: string): Promise<Snapshot> {
  const entries = await client.tree(commit, '', true);
  const snap: Snapshot = new Map();
  for (const e of entries) {
    if (e.type === 'object' && e.checksum) snap.set(e.path, { checksum: e.checksum, size: e.size_bytes ?? 0 });
  }
  return snap;
}

/** One file to bring down from a ref: its object path and the local file it lands in. */
interface Fetch {
  path: string;
  dest: string;
}

/**
 * Downloads files from `ref` (P2.7 D1). URLs are signed one chunk at a time, and the chunk's files come down
 * transfers-wide. Each file still goes through its own temp file and rename.
 */
async function fetchFiles(client: RiftClient, ref: string, files: Fetch[]): Promise<void> {
  for (const batch of chunks(files, transferLimits.chunk)) {
    const urls = await client.downloadUrls(ref, batch.map((f) => f.path));
    await mapLimit(batch, transferLimits.transfers, (f) => downloadFile(urls.get(f.path)!, f.dest));
  }
}

/** Applies planned actions to disk. Returns the conflicts it created, with their descriptions. */
export async function applyActions(
  client: RiftClient,
  root: string,
  commit: string,
  actions: PullAction[],
  log: (line: string) => void,
): Promise<{ conflicts: string[]; downloaded: number; deleted: number }> {
  const conflicts: string[] = [];
  let downloaded = 0;
  let deleted = 0;

  // Every file whose branch bytes are needed comes down first, in batches. A both-changed file lands in .rift/
  // beside the local one, until the merge below decides what to do with it.
  const fetches: Fetch[] = [];
  const remoteCopy = new Map<string, string>();
  for (const action of actions) {
    if (action.kind === 'download' || (action.kind === 'conflict' && action.reason === 'deleted-locally')) {
      fetches.push({ path: action.path, dest: localPath(root, action.path) });
    } else if (action.kind === 'conflict' && action.reason === 'both-changed') {
      const tmp = join(root, '.rift', `remote-${shortId(commit)}-${Math.random().toString(36).slice(2)}`);
      remoteCopy.set(action.path, tmp);
      fetches.push({ path: action.path, dest: tmp });
    }
  }
  await fetchFiles(client, commit, fetches);

  // Deletes, adopts and merges run one at a time: each is cheap, and the merge reads the file it just fetched.
  for (const action of actions) {
    const dest = localPath(root, action.path);
    switch (action.kind) {
      case 'download':
        downloaded++;
        break;
      case 'delete-local':
        await removeFile(dest);
        deleted++;
        break;
      case 'adopt':
        break;
      case 'conflict': {
        conflicts.push(action.path);
        log(`CONFLICT ${describeConflict(action.path, action.reason)}`);
        // deleted-remotely: keep the local file; the user decides, then `rift resolve`.
        // deleted-locally: the branch's copy is already at dest, so nothing is lost.
        if (action.reason !== 'both-changed') break;
        // Text gets conflict markers; binary keeps the local file and saves the branch copy beside it.
        const remoteTmp = remoteCopy.get(action.path)!;
        if (await looksBinary(dest)) {
          await rename(remoteTmp, `${dest}.remote`);
          log(`  kept your ${action.path}; the branch version is in ${action.path}.remote`);
          break;
        }
        const local = await readFile(dest, 'utf8');
        const remote = await readFile(remoteTmp, 'utf8');
        const merged =
          `${LOCAL_MARK} (yours)\n${local.endsWith('\n') ? local : local + '\n'}` +
          `=======\n${remote.endsWith('\n') ? remote : remote + '\n'}` +
          `>>>>>>> branch (${shortId(commit)})\n`;
        await writeFile(dest, merged);
        log(`  wrote conflict markers into ${action.path}`);
        await removeFile(remoteTmp);
        break;
      }
    }
  }
  return { conflicts, downloaded, deleted };
}

/**
 * Lazy paths (P4.3) the branch has that this copy has not fetched: absent from disk by design. They are neither
 * deletions nor modifications, so change detection, push and pull leave them alone.
 */
function lazyAbsent(base: Snapshot, local: Snapshot): string[] {
  return [...base].filter(([p, e]) => e.lazy && !local.has(p)).map(([p]) => p).sort();
}

/**
 * Base and local scan with the ignore rules applied (P2.2 D3): ignored paths never count as changes. Lazy paths
 * that are not on disk are left out of the base, and listed apart.
 */
async function tracked(root: string, state: State): Promise<{ base: Snapshot; local: Snapshot; lazy: string[] }> {
  const rules = await loadRules(root);
  const base = visible(rules, baseSnapshot(state));
  const local = await scanTree(root, rules);
  const lazy = lazyAbsent(base, local);
  for (const p of lazy) base.delete(p);
  return { base, local, lazy };
}

interface SyncResult {
  conflicts: string[];
  downloaded: number;
  deleted: number;
  /** The remote paths the rules do not ignore: the new base. Lazy ones that stay unfetched are marked `lazy`. */
  tracked: Snapshot;
}

/**
 * 3-way sync of the disk to `remote` (P2.2 D3). The rule files go first, shallowest first, so each directory's
 * rules are known before its contents. Then one matcher filters local, base and remote, so an ignored path is never
 * downloaded, deleted or a conflict. `base` is the raw recorded base; it is filtered here.
 */
async function syncTree(
  client: RiftClient,
  root: string,
  commit: string,
  base: Snapshot,
  remote: Snapshot,
  log: (line: string) => void,
): Promise<SyncResult> {
  const rules = await loadRules(root);
  const total = { conflicts: [] as string[], downloaded: 0, deleted: 0 };
  const add = (r: Awaited<ReturnType<typeof applyActions>>) => {
    total.conflicts.push(...r.conflicts);
    total.downloaded += r.downloaded;
    total.deleted += r.deleted;
  };
  const only = (snapshot: Snapshot, path: string): Snapshot =>
    new Map([...snapshot].filter(([p]) => p === path));

  const ruleFiles = [...new Set([...base.keys(), ...remote.keys()])]
    .filter(isRuleFile)
    .sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1));
  const done = new Set<string>();
  for (const path of ruleFiles) {
    if (rules.isIgnored(path)) continue;
    const actions = planPull(only(base, path), await scanFile(root, path), only(remote, path));
    add(await applyActions(client, root, commit, actions, log));
    await reloadFor(rules, root, path);
    done.add(path);
  }

  // A lazy path that is not on disk is never fetched or planned here. If the branch still has it, it stays lazy at
  // the branch's checksum; if the branch dropped it, it goes out of the state.
  const local = await scanTree(root, rules);
  const lazy = new Set(lazyAbsent(base, local));
  const rest = (snapshot: Snapshot): Snapshot =>
    new Map([...visible(rules, snapshot)].filter(([p]) => !done.has(p) && !lazy.has(p)));
  const actions = planPull(rest(base), rest(local), rest(remote));
  add(await applyActions(client, root, commit, actions, log));

  const kept: Snapshot = new Map();
  for (const [p, entry] of visible(rules, remote)) kept.set(p, lazy.has(p) ? { ...entry, lazy: true } : entry);
  return { ...total, conflicts: total.conflicts.sort(), tracked: kept };
}

// --- clone -------------------------------------------------------------------

/** `workspace[/branch]` as typed. The branch defaults to the protected one. */
function parseSpec(spec: string, usageText: string): { workspace: string; branch: string } {
  const slash = spec.indexOf('/');
  const workspace = slash === -1 ? spec : spec.slice(0, slash);
  const branch = slash === -1 ? PROTECTED_BRANCHES[0] : spec.slice(slash + 1);
  if (!workspace || !branch) usage(usageText);
  return { workspace, branch };
}

/** The state file for a clone at `commit`, holding `files` as its base. */
function newState(api: string, workspace: string, branch: string, commit: string, files: Snapshot): State {
  return { version: 1, api, workspace, branch, base_commit: commit, files: snapshotToRecord(files), conflicts: [], linked: [] };
}

export async function clone(args: string[]): Promise<number> {
  const usageText = 'usage: rift clone [--lazy] <workspace>[/<branch>] [dir]';
  const { lazy, _: [spec, dirArg] } = argv(args, {
    lazy: z.boolean().default(false),
    _: args1(usageText),
  });
  const { workspace, branch } = parseSpec(spec, usageText);

  const dir = resolvePath(dirArg ?? workspace);
  if (existsSync(dir) && readdirSync(dir).length > 0) fail(`${dir} exists and is not empty`);

  const ctx = await context({ space: workspace, ignoreClone: true });
  const head = await ctx.client.getBranch(branch);
  if (!head) fail(`no branch named ${branch} in ${workspace}`);

  await mkdir(dir, { recursive: true });
  const remote = await remoteSnapshot(ctx.client, head.commit_id);

  if (lazy) {
    // P4.3: every file is recorded and none is fetched, except the ignore-rule files: the rules decide which paths
    // count, so they come down first. Then the tree is filtered by them, as a full clone does.
    await writeState(dir, newState(ctx.api, workspace, branch, head.commit_id, new Map()));
    await fetchFiles(
      ctx.client,
      head.commit_id,
      [...remote.keys()].filter(isRuleFile).map((path) => ({ path, dest: localPath(dir, path) })),
    );
    const rules = await loadRules(dir);
    const files: Snapshot = new Map();
    for (const [path, entry] of visible(rules, remote)) files.set(path, isRuleFile(path) ? entry : { ...entry, lazy: true });
    await writeState(dir, newState(ctx.api, workspace, branch, head.commit_id, files));
    const lazyCount = [...files.values()].filter((e) => e.lazy).length;
    console.log(
      `Cloned ${workspace}/${branch} at ${shortId(head.commit_id)} into ${dir} lazily ` +
        `(${files.size} file(s), ${lazyCount} not fetched; rift materialize PATH fetches them).`,
    );
    return 0;
  }

  await writeState(dir, newState(ctx.api, workspace, branch, head.commit_id, new Map()));
  const result = await syncTree(ctx.client, dir, head.commit_id, new Map(), remote, console.log);
  await writeState(dir, newState(ctx.api, workspace, branch, head.commit_id, result.tracked));

  console.log(`Cloned ${workspace}/${branch} at ${shortId(head.commit_id)} into ${dir} (${result.downloaded} files).`);
  return 0;
}

/** Points this folder at a space. Files on disk are not downloaded or changed. */
export async function init(args: string[]): Promise<number> {
  const usageText = 'usage: rift init <workspace>[/<branch>]';
  const { _: [spec] } = argv(args, { _: args1(usageText) });
  const { workspace, branch } = parseSpec(spec, usageText);

  const dir = process.cwd();
  if (findRoot(dir) === dir) fail(`${dir} is already a rift checkout`);

  const ctx = await context({ space: workspace, ignoreClone: true });
  const head = await ctx.client.getBranch(branch);
  if (!head) fail(`no branch named ${branch} in ${workspace}`);

  const rules = await loadRules(dir);
  const local = await scanTree(dir, rules);
  const remote = visible(rules, await remoteSnapshot(ctx.client, head.commit_id));
  const base: Snapshot = new Map();
  for (const [path, entry] of remote) {
    if (local.has(path)) base.set(path, entry);
  }

  await writeState(dir, newState(ctx.api, workspace, branch, head.commit_id, base));
  console.log(`Set ${workspace}/${branch} at ${shortId(head.commit_id)} as the origin of ${dir}.`);
  return 0;
}

// --- status and diff --------------------------------------------------------

/** Where each path stands against the branch: local edits, remote changes since the base, and both at once. */
interface Standing {
  /** The API answered. */
  online: boolean;
  /** The branch head, when it could be read. */
  head: string | undefined;
  /** Remote changes (path to change type) to paths the local copy did not touch. */
  moved: Map<string, string>;
  /** Local edits the branch did not change. */
  ahead: LocalChanges;
  /** Paths the branch changed and the local copy did not: `rift diff --json` shows them as behind. */
  behind: string[];
  /** Both sides changed, or a pull left a conflict. */
  conflict: string[];
}

async function standing({ root, state, client }: CloneCtx): Promise<Standing> {
  const rules = await loadRules(root);
  const { base, local } = await tracked(root, state);
  const edits = localChanges(base, local);
  const edited = new Set([...edits.added, ...edits.modified, ...edits.deleted]);

  const moved = new Map<string, string>();
  let head: string | undefined;
  let online = false;
  try {
    head = (await client.getBranch(state.branch))?.commit_id;
    online = true;
    if (head && head !== state.base_commit) {
      for (const c of await client.diff(state.base_commit, head)) {
        if (c.path_type === 'object' && !rules.isIgnored(c.path)) moved.set(c.path, c.type);
      }
    }
  } catch {
    // Offline: only the local side can be shown.
  }

  const conflict = [...new Set([...state.conflicts, ...[...edited].filter((p) => moved.has(p))])].sort();
  const clash = new Set(conflict);
  const keep = (paths: string[]) => paths.filter((p) => !clash.has(p));
  return {
    online,
    head,
    moved,
    ahead: { added: keep(edits.added), modified: keep(edits.modified), deleted: keep(edits.deleted) },
    behind: [...moved.keys()].filter((p) => !edited.has(p) && !clash.has(p)).sort(),
    conflict,
  };
}

const pathsOf = (changes: LocalChanges): string[] => [...changes.added, ...changes.modified, ...changes.deleted].sort();

export async function status(args: string[]): Promise<number> {
  const { json } = argv(args, { json: z.boolean().default(false) });
  const ctx = await cloneContext();
  const { root, state, client } = ctx;
  if (json) {
    const s = await standing(ctx);
    console.log(
      JSON.stringify({
        workspace: state.workspace,
        branch: state.branch,
        base_commit: state.base_commit,
        head_commit: s.head ?? null,
        online: s.online,
        ahead: pathsOf(s.ahead),
        behind: s.behind,
        conflict: s.conflict,
      }),
    );
    return 0;
  }
  const { base, local, lazy } = await tracked(root, state);
  const changes = localChanges(base, local);
  console.log(`On branch ${state.branch} (synced at ${shortId(state.base_commit)})`);

  if (state.conflicts.length) {
    console.log('\nUnresolved conflicts (push is blocked until resolved with: rift resolve <path>):');
    for (const p of state.conflicts) console.log(`  C ${p}`);
  }
  printChanges(changes);
  for (const p of lazy) console.log(`  L ${p}`);
  if (lazy.length) console.log('  L paths are not on disk; rift materialize PATH fetches them');

  const dirty = changes.added.length + changes.modified.length + changes.deleted.length > 0;
  if (!dirty && state.conflicts.length === 0) console.log('Nothing to push.');

  const head = await client.getBranch(state.branch).catch(() => undefined);
  if (head && head.commit_id !== state.base_commit) {
    console.log(`\nThe branch has newer commits. Run: rift pull`);
  }
  return 0;
}

function printChanges(changes: LocalChanges): void {
  for (const p of changes.added) console.log(`  A ${p}`);
  for (const p of changes.modified) console.log(`  M ${p}`);
  for (const p of changes.deleted) console.log(`  D ${p}`);
  if (changes.deleted.length) console.log('  D paths stay on the branch unless you run: rift push --prune');
}

/** `diff -u` between two files, labelled a/ and b/ as git does. A null side is an empty file. */
function unified(path: string, left: string | null, right: string | null): string {
  const out = spawnSync('diff', ['-u', '--label', `a/${path}`, '--label', `b/${path}`, left ?? '/dev/null', right ?? '/dev/null'], {
    encoding: 'utf8',
  });
  if (out.error) fail('the system "diff" command is needed for rift diff');
  return out.stdout ?? '';
}

interface FileDiff {
  path: string;
  state: 'ahead' | 'behind' | 'conflict';
  text: string;
}

/**
 * `rift diff --json [PATH]`: one row per file that differs (P7.1 D5). Ahead compares the last synced copy with local.
 * Behind and conflict compare local with the remote head, so the arrow is the change Accept would make.
 */
async function diffJson(ctx: CloneCtx, only: string | undefined): Promise<number> {
  const { root, state, client } = ctx;
  const s = await standing(ctx);
  const wanted = (p: string) => !only || p === only;
  const work = await mkdtemp(join(tmpdir(), 'rift-diff-'));
  try {
    const baseFiles = new Map<string, string>();
    const baseWanted = [...s.ahead.modified, ...s.ahead.deleted].filter(wanted);
    await fetchFiles(
      client,
      state.base_commit,
      baseWanted.map((p, i) => {
        const dest = join(work, `base-${i}`);
        baseFiles.set(p, dest);
        return { path: p, dest };
      }),
    );

    const remoteFiles = new Map<string, string>();
    const remoteWanted = [...s.behind, ...s.conflict].filter((p) => wanted(p) && s.moved.get(p) !== 'removed');
    if (s.head) {
      await fetchFiles(
        client,
        s.head,
        remoteWanted.map((p, i) => {
          const dest = join(work, `remote-${i}`);
          remoteFiles.set(p, dest);
          return { path: p, dest };
        }),
      );
    }

    const rows: FileDiff[] = [];
    const onDisk = (p: string) => (existsSync(localPath(root, p)) ? localPath(root, p) : null);
    for (const p of s.ahead.added.filter(wanted)) {
      rows.push({ path: p, state: 'ahead', text: unified(p, null, onDisk(p)) });
    }
    for (const p of s.ahead.modified.filter(wanted)) {
      rows.push({ path: p, state: 'ahead', text: unified(p, baseFiles.get(p)!, onDisk(p)) });
    }
    for (const p of s.ahead.deleted.filter(wanted)) {
      rows.push({ path: p, state: 'ahead', text: unified(p, baseFiles.get(p)!, null) });
    }
    const remote = (p: string, st: 'behind' | 'conflict'): FileDiff => ({
      path: p,
      state: st,
      text: s.head
        ? unified(p, onDisk(p), remoteFiles.get(p) ?? null)
        : 'The remote version needs the server. Offline, only the local copy is known.',
    });
    for (const p of s.behind.filter(wanted)) rows.push(remote(p, 'behind'));
    for (const p of s.conflict.filter(wanted)) rows.push(remote(p, 'conflict'));
    console.log(JSON.stringify(rows.sort((a, b) => a.path.localeCompare(b.path))));
    return 0;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function diff(args: string[]): Promise<number> {
  const { _: [only], json } = argv(args, { _: z.array(z.string()), json: z.boolean().default(false) });
  const ctx = await cloneContext();
  if (json) return diffJson(ctx, only);
  const { root, state, client } = ctx;
  const { base, local } = await tracked(root, state);
  const changes = localChanges(base, local);

  const tmp = join(tmpdir(), 'rift-diff');
  await mkdir(tmp, { recursive: true });
  let shown = 0;
  for (const p of changes.added) {
    if (only && p !== only) continue;
    console.log(`new file: ${p}`);
    shown++;
  }
  for (const p of changes.deleted) {
    if (only && p !== only) continue;
    console.log(`deleted:  ${p}`);
    shown++;
  }
  const baseCopies: Fetch[] = changes.modified
    .filter((p) => !only || p === only)
    .map((p) => ({ path: p, dest: join(tmp, `${shortId(state.base_commit)}-${basename(p)}-${Math.random().toString(36).slice(2)}`) }));
  await fetchFiles(client, state.base_commit, baseCopies);
  for (const { path: p, dest: baseTmp } of baseCopies) {
    process.stdout.write(unified(p, baseTmp, localPath(root, p)));
    await removeFile(baseTmp);
    shown++;
  }
  if (shown === 0) console.log('No local changes.');
  return 0;
}

// --- pull --------------------------------------------------------------------

/** What one pull brought down, and the branch commit the copy now matches. */
export interface Pulled {
  commit: string;
  /** The branch head was not the base when the pull started. */
  moved: boolean;
  downloaded: number;
  deleted: number;
  conflicts: string[];
}

/**
 * Brings the disk to `head`: a 3-way merge of local edits against the branch, then `head` becomes the base. Local
 * edits the branch did not touch stay as they are, to be pushed later. Used by `rift pull` and the sync daemon.
 */
export async function pullTo({ root, state, client }: CloneCtx, head: string, log: (line: string) => void): Promise<Pulled> {
  // No shortcut when the head has not moved: a changed rule file can still change what is tracked (P2.2 D3).
  const remote = await remoteSnapshot(client, head);
  const result = await syncTree(client, root, head, baseSnapshot(state), remote, log);
  const moved = head !== state.base_commit;

  state.base_commit = head;
  state.files = snapshotToRecord(result.tracked);
  state.conflicts = result.conflicts;
  await writeState(root, state);
  return { commit: head, moved, downloaded: result.downloaded, deleted: result.deleted, conflicts: result.conflicts };
}

export async function pull(_args: string[]): Promise<number> {
  const ctx = await cloneContext();
  const { state } = ctx;
  if (state.conflicts.length) {
    fail(`resolve conflicts first: ${state.conflicts.join(', ')} (then rift resolve <path>). Nothing was pulled.`);
  }
  const head = await ctx.client.getBranch(state.branch);
  if (!head) fail(`branch ${state.branch} no longer exists on the server`);

  const pulled = await pullTo(ctx, head.commit_id, console.log);

  if (!pulled.moved && pulled.downloaded + pulled.deleted + pulled.conflicts.length === 0) {
    console.log(`Already up to date with ${state.branch} at ${shortId(head.commit_id)}.`);
    return 0;
  }
  console.log(
    `Pulled ${state.branch} to ${shortId(head.commit_id)}: ${pulled.downloaded} downloaded, ${pulled.deleted} removed` +
      (pulled.conflicts.length ? `, ${pulled.conflicts.length} conflict(s)` : '') +
      '.',
  );
  if (pulled.conflicts.length) {
    console.log('Fix the conflicting files, then run: rift resolve <path>  and  rift push -m "..."');
    return 1;
  }
  return 0;
}

// --- push / commit -----------------------------------------------------------

/** What to do next on a branch that cannot be pushed to, or was just pushed to (P2.2 D2). */
const mergeHint = (branch: string, into: string): string => `rift merge ${branch} ${into}`;

/** The local tree and the remote it lands on. */
export interface CloneCtx {
  root: string;
  state: State;
  client: RiftClient;
}

/** The checks every push starts with: the protected-branch rule and unresolved conflicts. */
export async function assertPushable({ state, client }: CloneCtx): Promise<void> {
  if (isProtectedBranch(state.branch)) {
    // Only a human admin pushes straight to a protected branch. The server enforces the same rule (policy.ts).
    const who = await client.whoami();
    if (who.principal.kind !== 'human' || who.key.role !== 'admin') {
      fail(
        `${state.branch} is protected: only a human admin pushes to it. Run: rift checkout -b <name>, then rift push -m "…". ` +
          `Then a human admin runs: ${mergeHint('<name>', state.branch)}`,
      );
    }
  }
  if (state.conflicts.length) {
    fail(`resolve conflicts first: ${state.conflicts.join(', ')} (then rift resolve <path>)`);
  }
}

export interface PushOptions {
  message: string;
  /** Delete the paths that are in the base and gone from disk (D1). Without it they are kept and listed. */
  prune: boolean;
  /** Exit 4 when the branch head has moved since the base, instead of checking for clashes (rift sync). */
  stopIfMoved?: boolean;
  /** Receives one line per path as it lands. */
  log: (line: string) => void;
}

/** What one commit published. */
export interface Pushed {
  files: number;
  bytes: number;
  commit: string;
}

/**
 * Publishes the local changes as one commit: chunks of PUTs and links (P2.7), then the commit. Returns undefined when
 * nothing differs. `push` and every `sync` batch call this.
 */
export async function pushChanges({ root, state, client }: CloneCtx, opts: PushOptions): Promise<Pushed | undefined> {
  const { base, local } = await tracked(root, state);
  const found = localChanges(base, local);
  // D1: a path that is in the base and gone from disk is deleted only with --prune.
  if (found.deleted.length && !opts.prune) {
    opts.log(`Keeping ${found.deleted.length} path(s) missing from disk (rift push --prune deletes them):`);
    for (const p of found.deleted) opts.log(`  kept ${p}`);
  }
  const pruned: LocalChanges = { ...found, deleted: opts.prune ? found.deleted : [] };
  // A put this clone already linked with these bytes is on the branch. Skip it; the commit below takes it.
  const landed = (path: string, op: Op) => {
    const hit = state.linked.find((l) => l.path === path && l.op === op);
    if (!hit) return false;
    if (op === 'delete') return true;
    const cur = local.get(path);
    return !!cur && cur.checksum === hit.checksum && cur.size === hit.size;
  };
  const changes: LocalChanges = {
    added: pruned.added.filter((p) => !landed(p, 'put')),
    modified: pruned.modified.filter((p) => !landed(p, 'put')),
    deleted: pruned.deleted.filter((p) => !landed(p, 'delete')),
  };
  // A file this clone linked and then deleted locally comes off the branch's staging. It was never committed.
  const unstaged = state.linked.filter((l) => l.op === 'put' && !local.has(l.path)).map((l) => l.path);

  /** What lakeFS must find at `path` for this write: our own staged bytes first, else the base. */
  const expected = (path: string): string | undefined =>
    state.linked.find((l) => l.path === path && l.op === 'put')?.checksum ?? base.get(path)?.checksum;
  const items: PushItem[] = [
    ...[...changes.added, ...changes.modified].map((path) => ({ path, op: 'put' as const, ifMatch: expected(path) ?? ABSENT })),
    ...[...changes.deleted, ...unstaged].map((path) => ({ path, op: 'delete' as const, ifMatch: expected(path)! })),
  ];
  if (items.length === 0 && state.linked.length === 0) return undefined;

  // One read of the head. Only when it has moved do we ask what moved: a path we touch that the diff lists is a clash
  // (P2.7 push step 1). With the head unmoved, lakeFS checks each write's precondition itself.
  const head = await client.getBranch(state.branch);
  if (!head) fail(`branch ${state.branch} no longer exists on the server`);
  if (head.commit_id !== state.base_commit) {
    if (opts.stopIfMoved) throw new CliError(BRANCH_MOVED, EXIT_BRANCH_MOVED);
    const moved = new Set((await client.diff(state.base_commit, state.branch)).map((c) => c.path));
    const touched = new Set([...items.map((i) => i.path), ...state.linked.map((l) => l.path)]);
    const clashes = remoteConflicts([...touched], moved);
    if (clashes.length) {
      fail(
        `the branch changed these paths since your last pull: ${clashes.join(', ')}.\n` +
          'Run: rift pull   (then fix any conflicts), then push again.',
      );
    }
  }

  // A commit publishes every staged path on the branch. Uncommitted paths this clone did not link are someone
  // else's, so refuse before uploading anything. (Git has no shared staging, so it never meets this case.)
  const ours = new Set(state.linked.map((l) => l.path));
  const foreign = (await client.changes(state.branch)).map((c) => c.path).filter((p) => !ours.has(p));
  if (foreign.length) {
    fail(
      `${state.branch} has uncommitted changes this clone did not make: ${foreign.join(', ')}. ` +
        'A commit would publish them, so nothing was pushed. Ask whoever staged them to run rift commit (or undo them), then push again.',
    );
  }

  // Chunks of at most transferLimits.chunk changes, in order. A chunk's files are PUT first, then one link-batch
  // links them and carries the chunk's deletes. Linked paths are recorded apart from the base, so a pull
  // before the commit does not delete them. The commit below folds them into the base.
  for (const batch of chunks(items, transferLimits.chunk)) {
    const puts = batch.filter((i) => i.op === 'put');
    const deletes = batch.filter((i) => i.op === 'delete');
    const sent = await sendBytes(client, state.branch, root, puts.map((i) => i.path));
    const uploaded = puts.filter((i) => sent.landed.has(i.path));
    const results =
      uploaded.length + deletes.length > 0
        ? await client.linkBatch(
            state.branch,
            uploaded.map((i) => ({
              path: i.path,
              upload_id: sent.landed.get(i.path)!,
              ...local.get(i.path)!,
              if_match: i.ifMatch,
            })),
            deletes.map((i) => ({ path: i.path, if_match: i.ifMatch })),
          )
        : [];

    const problems = [...sent.failed];
    for (const r of results) {
      if (r.status !== 'ok') {
        problems.push(`${r.path} (${r.op} ${r.status}${r.message ? `: ${r.message}` : ''})`);
      } else if (r.op === 'put') {
        const entry = local.get(r.path)!;
        rememberLinked(state, { path: r.path, op: 'put', checksum: entry.checksum, size: entry.size });
        opts.log(`  uploaded ${r.path} (${bytes(entry.size)})`);
      } else {
        rememberLinked(state, { path: r.path, op: 'delete' });
        opts.log(`  removed ${r.path}`);
      }
    }
    await writeState(root, state);
    if (problems.length) {
      fail(
        `the push stopped and nothing was committed. These paths did not land: ${problems.join('; ')}.\n` +
          'Run: rift pull (then fix any conflicts), then push again. Paths that landed are committed then.',
      );
    }
  }

  const pending = baseSnapshot(state);
  for (const item of state.linked) {
    if (item.op === 'delete') pending.delete(item.path);
    else pending.set(item.path, { checksum: item.checksum!, size: item.size! });
  }
  const pushed = { files: state.linked.length, bytes: state.linked.reduce((n, l) => n + (l.size ?? 0), 0) };
  const commit = await client.commit(state.branch, opts.message);
  state.base_commit = commit.id;
  state.files = snapshotToRecord(pending);
  state.linked = [];
  await writeState(root, state);
  return { ...pushed, commit: commit.id };
}

export async function push(args: string[]): Promise<number> {
  const { message, prune, json } = argv(args, {
    message: z.string({ error: PUSH_MESSAGE }).trim().min(1, PUSH_MESSAGE).meta({ short: 'm' }),
    prune: z.boolean().default(false),
    json: z.boolean().default(false),
  });

  const ctx = await cloneContext();
  await assertPushable(ctx);
  const pushed = await pushChanges(ctx, { message, prune, log: json ? () => {} : console.log });
  if (json) {
    console.log(JSON.stringify({ files: pushed?.files ?? 0, bytes: pushed?.bytes ?? 0, commit: pushed?.commit ?? null }));
    return 0;
  }
  if (!pushed) {
    console.log('Nothing to push.');
    return 0;
  }
  const { branch } = ctx.state;
  console.log(`Pushed ${pushed.files} change(s) to ${branch} as ${shortId(pushed.commit)}: ${message}`);
  const [protectedBranch] = PROTECTED_BRANCHES;
  if (BRANCH_PROTECTION_ENABLED && protectedBranch) {
    console.log(`${branch} is not on ${protectedBranch} yet. A human admin lands it with: ${mergeHint(branch, protectedBranch)}`);
  }
  return 0;
}

// --- checkout ----------------------------------------------------------------

export async function checkout(args: string[]): Promise<number> {
  const { b, _: [target] } = argv(args, {
    b: z.boolean().default(false),
    _: args1('usage: rift checkout [-b] <branch>'),
  });

  const { root, state, client } = await cloneContext();

  // D4: branch from the synced commit and keep local files as they are, even when the source head has moved.
  if (b) {
    const source = state.branch;
    const current = await client.getBranch(source);
    if (await client.getBranch(target)) fail(`branch ${target} already exists`);
    await client.createBranch(target, state.base_commit);
    state.branch = target;
    await writeState(root, state);
    console.log(`Created ${target} at ${shortId(state.base_commit)} and switched to it. Local changes kept.`);
    if (current && current.commit_id !== state.base_commit) {
      console.log(
        `${source} has newer commits that ${target} does not have. To bring them in, run: ` +
          `${mergeHint(source, target)}, then rift pull.`,
      );
    }
    return 0;
  }

  const { base: trackedBase, local } = await tracked(root, state);
  const changes = localChanges(trackedBase, local);
  if (changes.added.length + changes.modified.length + changes.deleted.length > 0 || state.conflicts.length) {
    fail('you have local changes or conflicts. Push or resolve them before switching branches.');
  }

  const head = await client.getBranch(target);
  if (!head) fail(`no branch named ${target}`);

  const remote = await remoteSnapshot(client, head.commit_id);
  // Local equals base here, so the sync is simply "make the disk match the target branch".
  const result = await syncTree(client, root, head.commit_id, baseSnapshot(state), remote, console.log);

  state.branch = target;
  state.base_commit = head.commit_id;
  state.files = snapshotToRecord(result.tracked);
  state.conflicts = result.conflicts;
  await writeState(root, state);
  console.log(`Switched to ${target} at ${shortId(head.commit_id)} (${result.downloaded} downloaded, ${result.deleted} removed).`);
  return 0;
}

// --- resolve -----------------------------------------------------------------

export async function resolve(args: string[]): Promise<number> {
  const { _: [path] } = argv(args, { _: args1('usage: rift resolve <path>') });
  const { root, state } = await cloneContext();
  if (!state.conflicts.includes(path)) fail(`${path} is not in conflict`);
  const text = await readFile(localPath(root, path), 'utf8').catch(() => '');
  if (hasConflictMarker(text)) fail(`${path} still has conflict markers; edit it first`);
  state.conflicts = state.conflicts.filter((p) => p !== path);
  await writeState(root, state);
  console.log(`Resolved ${path}. Push when every conflict is resolved.`);
  return 0;
}

// --- utilities ---------------------------------------------------------------

function rememberLinked(state: State, item: State['linked'][number]): void {
  state.linked = [...state.linked.filter((l) => l.path !== item.path), item];
}

type Op = State['linked'][number]['op'];

/** One change in a push: a file to upload (`put`) or a path to remove, with the checksum it must still have. */
interface PushItem {
  path: string;
  op: Op;
  /** The checksum to match, or `absent` for a new file. */
  ifMatch: string;
}

/**
 * PUTs each file to its presigned URL, transfers-wide. Returns the upload_id of each path that landed (the id its link
 * must name), and why the others did not.
 */
async function sendBytes(
  client: RiftClient,
  branch: string,
  root: string,
  paths: string[],
): Promise<{ landed: Map<string, string>; failed: string[] }> {
  const landed = new Map<string, string>();
  const failed: string[] = [];
  if (paths.length === 0) return { landed, failed };
  const urls = await client.uploadUrls(branch, paths);
  await mapLimit(paths, transferLimits.transfers, async (p) => {
    const target = urls.get(p)!;
    try {
      await uploadFile(target.url, localPath(root, p));
      landed.set(p, target.uploadId);
    } catch (err) {
      failed.push(`${p} (upload failed: ${(err as Error).message})`);
    }
  });
  return { landed, failed };
}

