import { readFile, stat as fsStat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { branchName, dirPrefix, EDIT_CONFLICT_INDEX, inlineLimits, ref } from '@rift/shared';
import { z } from 'zod';
import { RiftApiError, type RiftClient, type TreeEntry } from '../client';
import { readConfig, updateConfig } from '../config';
import { downloadFile, md5, uploadFile } from '../files';
import { ABSENT, args1, args2, argv, bytes, context, dispatch, fail, needBranch, only1, parseRefPath, shortId, show, usage } from './context';

// Commands that work on the server directly, with or without a clone.
// A path may carry its own REF:. Without one it is on the current branch (rift use, RIFT_BRANCH, or the clone's).

/** rift use BRANCH: the branch bare paths use in this space. Inside a clone, the clone's branch still wins. */
export async function use(args: string[]): Promise<number> {
  const { _: [name] } = argv(args, { _: only1('usage: rift use <branch>') });
  branchName.parse(name);
  const ctx = await context();
  if (!(await ctx.client.getBranch(name))) fail(`no branch named ${name}`);
  const config = await readConfig();
  await updateConfig({ branches: { ...config.branches, [ctx.workspace]: name } });
  console.log(`Current branch in ${ctx.workspace} is now ${name}.`);
  if (ctx.state && ctx.state.branch !== name) console.log(`This directory is a clone on ${ctx.state.branch}, which stays on that branch.`);
  return 0;
}

// --- branches -----------------------------------------------------------------

export async function branch(args: string[]): Promise<number> {
  // `rift branch --json` is a list with a flag.
  const headed = !args[0] || args[0].startsWith('-') ? ['list', ...args] : args;
  return dispatch(
    headed,
    { list: branchList, ls: branchList, create: branchCreate, delete: branchDelete, rm: branchDelete },
    'usage: rift branch list|create|delete',
  );
}

async function branchList(args: string[]): Promise<number> {
  const { json } = argv(args, { json: z.boolean().default(false) });
  const ctx = await context();
  for (const b of await ctx.client.listBranches()) show(json, b, `${b.name.padEnd(40)} ${shortId(b.commit_id)}`);
  return 0;
}

async function branchCreate(args: string[]): Promise<number> {
  const { from, _: [name] } = argv(args, {
    from: ref.optional(),
    _: args1('usage: rift branch create <name> [--from <ref>]'),
  });
  branchName.parse(name);
  const ctx = await context();
  const source = from ?? needBranch(ctx);
  const created = await ctx.client.createBranch(name, source);
  console.log(`Created ${created.name} at ${shortId(created.commit_id)} (from ${source}).`);
  return 0;
}

async function branchDelete(args: string[]): Promise<number> {
  const { _: [name] } = argv(args, { _: args1('usage: rift branch delete <name>') });
  const ctx = await context();
  await ctx.client.deleteBranch(name);
  console.log(`Deleted branch ${name}.`);
  return 0;
}

/** Commits whatever is staged on a branch. Used when not inside a clone; inside a clone, `commit` means push. */
export async function commitRemote(args: string[]): Promise<number> {
  const usageText = 'usage: rift commit [<branch>] -m "message"';
  const { message, _: [branch] } = argv(args, {
    message: z.string({ error: usageText }).trim().min(1, usageText).meta({ short: 'm' }),
    _: z.array(z.string()),
  });
  const ctx = await context();
  const target = branch ?? needBranch(ctx);
  const c = await ctx.client.commit(target, message);
  console.log(`Committed ${target} as ${shortId(c.id)}: ${message}`);
  return 0;
}

// --- history ------------------------------------------------------------------

export async function log(args: string[]): Promise<number> {
  const { json, _: [refArg] } = argv(args, {
    json: z.boolean().default(false),
    _: z.array(z.string()),
  });
  const ctx = await context();
  const name = refArg ?? needBranch(ctx);
  const commits = await ctx.client.log(name);
  for (const c of commits) {
    if (json) {
      console.log(JSON.stringify(c));
      continue;
    }
    const when = new Date(c.creation_date * 1000).toISOString().replace('T', ' ').slice(0, 19);
    console.log(`commit ${c.id}`);
    console.log(`Author: ${c.author}`);
    console.log(`Date:   ${when}`);
    console.log(`\n    ${c.message}\n`);
  }
  return 0;
}

export async function merge(args: string[]): Promise<number> {
  const usageText = 'usage: rift merge <source> <destination> [-m "message"] [--allow-deletes]';
  const { message, 'allow-deletes': allowDeletes, _: [source, destination] } = argv(args, {
    message: z.string().optional().meta({ short: 'm' }),
    'allow-deletes': z.boolean().default(false),
    _: args2(usageText),
  });
  const ctx = await context();
  try {
    const done = await ctx.client.merge(source, destination, { message, allowDeletes });
    console.log(`Merged ${source} into ${destination}: ${shortId(done.reference)}`);
    if (done.deleted.length > 0) {
      console.log(`Deleted ${done.deleted.length} file(s) from ${destination} by this merge:`);
      for (const p of done.deleted) console.log(`  ${p}`);
    }
    return 0;
  } catch (err) {
    if (err instanceof RiftApiError && err.status === 403) {
      console.error(err.message);
      console.error(`Ask a human admin of this space to run: rift merge ${source} ${destination}`);
      return 1;
    }
    if (err instanceof RiftApiError && err.code === 'deletes_pending') {
      console.error(`Nothing was merged. ${source} removes ${err.deletes.length} file(s) that ${destination} still has:`);
      for (const p of err.deletes) console.error(`  ${p}`);
      const note = message ? ` -m ${JSON.stringify(message)}` : '';
      console.error(`To merge and delete them from ${destination}, run: rift merge ${source} ${destination}${note} --allow-deletes`);
      return 1;
    }
    if (err instanceof RiftApiError && err.status === 409) {
      console.error(err.message);
      if (err.conflicts.length) {
        console.error('Conflicting paths:');
        for (const p of err.conflicts) console.error(`  ${p}`);
      }
      console.error(
        `To resolve: rift merge ${destination} ${source} (the other way), then rift pull, fix the conflicts, ` +
          `rift push -m "…", and retry: rift merge ${source} ${destination}`,
      );
      return 1;
    }
    throw err;
  }
}

export async function revert(args: string[]): Promise<number> {
  const { branch, _: [commit] } = argv(args, {
    branch: z.string().optional(),
    _: args1('usage: rift revert <commit> [--branch <branch>]'),
  });
  const ctx = await context();
  const target = branch ?? needBranch(ctx);
  await ctx.client.revert(target, commit);
  console.log(`Reverted ${shortId(commit)} on ${target}.`);
  if (ctx.state?.branch === target) console.log('Run: rift pull   to bring the clone up to date.');
  return 0;
}

// --- direct mode (no clone needed) -------------------------------------------

/** What ls shows for a path: its folder entries, or the file itself. Nothing there is an error; an empty root is not. */
async function listing(client: RiftClient, refName: string, path: string, recursive: boolean): Promise<TreeEntry[]> {
  const entries = await client.tree(refName, dirPrefix(path), recursive);
  if (entries.length > 0 || path === '') return entries;
  try {
    const s = await client.stat(refName, path);
    return [{ path: s.path, type: 'object', size_bytes: s.size_bytes, checksum: s.checksum, mtime: s.mtime }];
  } catch (err) {
    if (err instanceof RiftApiError && err.status === 404) fail(`${refName}:${path}: no such file or folder`);
    throw err;
  }
}

export async function ls(args: string[]): Promise<number> {
  const { r, json, _: [spec = ''] } = argv(args, {
    r: z.boolean().default(false),
    json: z.boolean().default(false),
    _: z.array(z.string()),
  });
  const ctx = await context();
  const { ref: name, path } = parseRefPath(spec, ctx.branch, 'dir');
  for (const e of await listing(ctx.client, name, path, r)) {
    show(json, e, `${(e.type === 'prefix' ? '-' : bytes(e.size_bytes ?? 0)).padStart(10)}  ${e.path}`);
  }
  return 0;
}

export async function cat(args: string[]): Promise<number> {
  const { _: [spec] } = argv(args, { _: args1('usage: rift cat [<ref>:]<path>') });
  const ctx = await context();
  const { ref: name, path } = parseRefPath(spec, ctx.branch, 'file');
  // A small object comes back in the answer (one call). A large one comes back as a URL, read from storage here.
  const got = await ctx.client.downloadUrl(name, path, true);
  if ('content_base64' in got) {
    process.stdout.write(Buffer.from(got.content_base64, 'base64'));
    return 0;
  }
  const res = await fetch(got.url);
  if (!res.ok || !res.body) fail(`could not read ${spec} (HTTP ${res.status})`);
  await pipeline(Readable.fromWeb(res.body as never), process.stdout, { end: false });
  return 0;
}

export async function get(args: string[]): Promise<number> {
  const { _: [spec, destName] } = argv(args, { _: args1('usage: rift get [<ref>:]<path> [file]') });
  const ctx = await context();
  const { ref: name, path } = parseRefPath(spec, ctx.branch, 'file');
  const dest = resolve(destName ?? basename(path));
  const got = await ctx.client.downloadUrl(name, path);
  if (!('url' in got)) throw new Error(`the Rift API answered ${spec} inline, which get did not ask for`);
  await downloadFile(got.url, dest);
  console.log(`Saved ${spec} to ${dest}`);
  return 0;
}

/** Above inlineLimits.putMaxBytes: a presigned PUT to storage, then one link. Returns the stat the link made. */
async function putStaged(client: RiftClient, branch: string, path: string, source: string | Buffer, size: number, ifMatch?: string) {
  const checksum = await md5(source);
  const u = await client.uploadUrl(branch, path);
  await uploadFile(u.url, source);
  return client.link({ branch, path, checksum, size, ifMatch, uploadId: u.upload_id });
}

export async function put(args: string[]): Promise<number> {
  const usageText = 'usage: rift put <file|-> [<branch>:]<path> [--if-match <checksum> | --create-only]';
  const { 'if-match': ifMatchFlag, 'create-only': createOnly, _: [file, spec] } = argv(args, {
    'if-match': z.string().optional(),
    'create-only': z.boolean().default(false),
    _: args2(usageText),
  });
  if (ifMatchFlag && createOnly) usage('use either --if-match or --create-only, not both');
  const ctx = await context();
  const { ref: branch, path } = parseRefPath(spec, ctx.branch, 'file');

  // "-" reads the bytes from stdin; they are buffered so the size is known before the write.
  const source = file === '-' ? await readStdin() : file;
  const size = typeof source === 'string' ? (await fsStat(source)).size : source.length;
  const ifMatch = createOnly ? ABSENT : ifMatchFlag;

  const write =
    size <= inlineLimits.putMaxBytes
      ? ctx.client.putInline(branch, path, typeof source === 'string' ? await readFile(source) : source, ifMatch)
      : putStaged(ctx.client, branch, path, source, size, ifMatch);
  const written = await write.catch((err: unknown) => {
    if (err instanceof RiftApiError && err.status === 412) {
      fail(`refused: ${path} on ${branch} changed (or already exists, for --create-only). Nothing was written.`);
    }
    throw err;
  });
  console.log(`Wrote ${branch}:${path} (${bytes(size)}, md5 ${written.checksum}). It is uncommitted until: rift commit`);
  return 0;
}

const EDIT_USAGE = 'usage: rift edit [<branch>:]<path> --old TEXT --new TEXT [--old TEXT --new TEXT ...] [--if-match <checksum>]';

/**
 * Replaces text in a file on the server. The i-th --old pairs with the i-th --new. Each --old must match exactly
 * once, or nothing is written. The change is uncommitted until rift commit.
 */
export async function edit(args: string[]): Promise<number> {
  const { old, new: news, 'if-match': ifMatch, _: [spec] } = argv(args, {
    old: z.array(z.string().min(1, '--old text cannot be empty')).default([]),
    new: z.array(z.string()).default([]),
    'if-match': z.string().optional(),
    _: args1(EDIT_USAGE),
  });
  if (old.length === 0) usage(EDIT_USAGE);
  if (old.length !== news.length) usage(`got ${old.length} --old and ${news.length} --new; each --old needs its own --new`);
  const ctx = await context();
  const { ref: branch, path } = parseRefPath(spec, ctx.branch, 'file');
  const edits = old.map((text, i) => ({ old: text, new: news[i] ?? '' }));

  try {
    const done = await ctx.client.edit({ branch, path, edits, if_match: ifMatch });
    const count = `${edits.length} ${edits.length === 1 ? 'edit' : 'edits'}`;
    console.log(`Edited ${branch}:${path} (${count}, md5 ${done.checksum}). It is uncommitted until: rift commit`);
    return 0;
  } catch (err) {
    if (err instanceof RiftApiError) {
      if (err.status === 412) fail(`refused: ${path} on ${branch} changed. Nothing was written.`);
      if (err.status === 413 || err.status === 415) fail(`${err.message}. Use rift put to replace the whole file.`);
      const index = EDIT_CONFLICT_INDEX.exec(err.message)?.[1];
      if (err.status === 409 && index !== undefined) {
        fail(`refused: --old #${Number(index) + 1} did not match exactly once in ${path}. Nothing was written.`);
      }
    }
    throw err;
  }
}

async function readStdin(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

type Transfer = { ref: string; path: string };

/**
 * The files one source names. A folder (with -r) gives every file under it, with paths kept relative to the
 * folder's parent so the folder's own name survives. A plain file gives itself.
 */
async function expandSource(client: RiftClient, src: Transfer, recursive: boolean) {
  const folder = src.path;
  if (!folder) fail('a source must name a file or folder, not the branch root');
  if (recursive) {
    const entries = (await client.tree(src.ref, `${folder}/`, true)).filter((e) => e.type === 'object');
    if (entries.length) {
      const cut = folder.lastIndexOf('/') + 1;
      return { folder: true, files: entries.map((e) => ({ src: { ref: src.ref, path: e.path }, rel: e.path.slice(cut) })) };
    }
  }
  return { folder: false, files: [{ src: { ref: src.ref, path: folder }, rel: folder.slice(folder.lastIndexOf('/') + 1) }] };
}

/**
 * cp and mv. Sources are files or (with -r) folders. One file to an exact name, or several sources and folders
 * into a destination folder, where each keeps its name. Writes stay uncommitted until rift commit.
 */
async function transfer(args: string[], move: boolean): Promise<number> {
  const verb = move ? 'mv' : 'cp';
  const usageText = `usage: rift ${verb} [-r] [<ref>:]<path>... [<branch>:]<path>`;
  const { r, _: positionals } = argv(args, { r: z.boolean().default(false), _: args2(usageText) });
  const destSpec = positionals.at(-1) ?? usage(usageText);
  const ctx = await context();
  // A source may be a folder and the destination may be one ("dir/" or the branch root), so both parse as dirs.
  const sources = positionals.slice(0, -1).map((s) => parseRefPath(s, ctx.branch, 'dir'));
  const dest = parseRefPath(destSpec, ctx.branch, 'dir');
  const intoFolder = dest.path === '' || destSpec.endsWith('/');
  if (move && sources.some((s) => s.ref !== dest.ref)) usage('mv stays on one branch; use cp to copy to another branch');

  const expanded = await Promise.all(sources.map((s) => expandSource(ctx.client, s, r)));
  const exact = expanded.length === 1 && !expanded[0]?.folder && !intoFolder;
  const moves = expanded.flatMap((e) =>
    e.files.map((f) => ({ src: f.src, dst: exact ? dest.path : dest.path ? `${dest.path}/${f.rel}` : f.rel })),
  );

  const targets = new Set(moves.map((m) => m.dst));
  if (targets.size !== moves.length) fail('two sources would land on the same destination path');
  const clash = moves.find((m) => m.src.ref === dest.ref && m.src.path === m.dst);
  if (clash) fail(`source and destination are the same path: ${clash.dst}`);

  for (const [i, m] of moves.entries()) {
    try {
      await ctx.client.copy(m.src, { ref: dest.ref, path: m.dst });
      if (move) await ctx.client.deleteObject(m.src.ref, m.src.path);
    } catch (err) {
      fail(`stopped at ${m.src.path} after ${i} of ${moves.length}: ${(err as Error).message}. Files already done stay uncommitted.`);
    }
    console.log(`${move ? 'moved' : 'copied'} ${m.src.path} -> ${m.dst}`);
  }
  console.log(`${moves.length} file(s) ${move ? 'moved' : 'copied'} on ${dest.ref} (uncommitted until: rift commit ${dest.ref} -m "...").`);
  return 0;
}

export const cp = (args: string[]) => transfer(args, false);
export const mv = (args: string[]) => transfer(args, true);

const RM_USAGE = 'usage: rift rm [-r [-n]] [<branch>:]<path>';

/** Why a folder removal found nothing: the path is a file (usage), or there is no such folder (failure). */
async function nothingUnder(client: Pick<RiftClient, 'stat'>, spec: string, branch: string, path: string): Promise<never> {
  const isFile = await client.stat(branch, path).then(
    () => true,
    (err: unknown) => {
      if (err instanceof RiftApiError && err.status === 404) return false;
      throw err;
    },
  );
  if (isFile) usage(`${spec} is a file. Drop -r`);
  return fail(`nothing under ${branch}:${path}/`);
}

/** rm -r (P2.17): removes the files under a folder, or with -n only counts them. Exit 1 if anything failed. */
export async function rmTree(
  client: Pick<RiftClient, 'tree' | 'stat' | 'deleteTree'>,
  spec: string,
  target: { ref: string; path: string },
  dryRun: boolean,
): Promise<number> {
  const { ref: branch, path } = target;
  if (path === '') usage('rm -r cannot remove the branch root');
  const where = `${branch}:${path}/`;

  if (dryRun) {
    const count = (await client.tree(branch, `${path}/`, true)).filter((e) => e.type === 'object').length;
    if (count === 0) await nothingUnder(client, spec, branch, path);
    console.log(`${count} file(s) under ${where}. Nothing was deleted.`);
    return 0;
  }

  const { deleted, failed } = await client.deleteTree(branch, path);
  if (deleted + failed.length === 0) await nothingUnder(client, spec, branch, path);
  for (const f of failed) console.error(`failed ${f.path}: ${f.reason}`);
  console.log(`Removed ${deleted} file(s) under ${where} (uncommitted until: rift commit ${branch} -m "...").`);
  if (failed.length) fail(`${failed.length} file(s) could not be removed. Run the same command again to finish.`);
  return 0;
}

export async function rm(args: string[]): Promise<number> {
  const { r, n, _: [spec] } = argv(args, { r: z.boolean().default(false), n: z.boolean().default(false), _: args1(RM_USAGE) });
  if (n && !r) usage('-n needs -r');
  const ctx = await context();
  const target = parseRefPath(spec, ctx.branch, r ? 'dir' : 'file');
  if (r) return rmTree(ctx.client, spec, target, n);

  const { ref: branch, path } = target;
  try {
    await ctx.client.deleteObject(branch, path);
  } catch (err) {
    if (err instanceof RiftApiError && err.status === 404 && (await ctx.client.tree(branch, `${path}/`)).length) {
      usage(`${spec} is a folder. Use: rift rm -r`);
    }
    throw err;
  }
  console.log(`Removed ${branch}:${path} (uncommitted until: rift commit <branch> -m "...").`);
  return 0;
}

export async function statCmd(args: string[]): Promise<number> {
  const { json, _: [spec] } = argv(args, {
    json: z.boolean().default(false),
    _: args1('usage: rift stat [<ref>:]<path> [--json]'),
  });
  const ctx = await context();
  const { ref: name, path } = parseRefPath(spec, ctx.branch, 'file');
  const s = await ctx.client.stat(name, path);
  if (json) {
    console.log(JSON.stringify(s));
    return 0;
  }
  console.log(`path      ${s.path}`);
  console.log(`checksum  ${s.checksum}`);
  console.log(`size      ${bytes(s.size_bytes)} (${s.size_bytes} bytes)`);
  console.log(`modified  ${new Date(s.mtime * 1000).toISOString()}`);
  return 0;
}
