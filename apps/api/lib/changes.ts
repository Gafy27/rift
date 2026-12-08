import {
  type ChangeSinceEntry,
  type ChangesSinceResponse,
  type ExpectedChange,
  changesSinceQuery,
  commitId,
  mapLimit,
  mountLimits,
  transferLimits,
} from '@rift/shared';
import { z } from 'zod';
import { type RouteContext } from './guard';
import { HttpError, badRequest, notFound } from './http';
import { type LakeDiff, type LakeObjectStats, lakefs } from './lakefs';

// The staged and committed views `rift mount` reads (P11.1 S1 and S3). Both turn lakeFS diffs into path -> checksum.

type Op = 'put' | 'delete';

/** Objects only, as put or delete. A prefix entry names no file. */
function opsOf(diffs: LakeDiff[]): Map<string, Op> {
  const ops = new Map<string, Op>();
  for (const d of diffs) {
    if (d.path_type !== 'object') continue;
    ops.set(d.path, d.type === 'removed' ? 'delete' : 'put');
  }
  return ops;
}

/** Stats each path at `ref`, a few at a time. A path that is not there is null. */
async function statMany(ctx: RouteContext, ref: string, paths: readonly string[]): Promise<Map<string, LakeObjectStats | null>> {
  const stats = await mapLimit(paths, transferLimits.lakefsCalls, (p) => lakefs.statObject(ctx.repo, ref, p));
  return new Map(paths.map((p, i) => [p, stats[i] ?? null]));
}

/**
 * The checksum of every path staged on `branch` right now: the new one for a put, null for a delete. A staged path
 * that has no object by the time it is read counts as a delete.
 */
export async function stagedChecksums(ctx: RouteContext, branch: string): Promise<Map<string, string | null>> {
  const ops = opsOf(await lakefs.uncommittedChanges(ctx.repo, branch));
  const puts = [...ops].filter(([, op]) => op === 'put').map(([path]) => path);
  const stats = await statMany(ctx, branch, puts);
  const out = new Map<string, string | null>();
  for (const [path, op] of ops) out.set(path, op === 'put' ? (stats.get(path)?.checksum ?? null) : null);
  return out;
}

/** The staged paths that are not exactly what `expect` lists: extra, different or missing. Sorted. */
export function unexpectedStaged(staged: ReadonlyMap<string, string | null>, expect: readonly ExpectedChange[]): string[] {
  const want = new Map(expect.map((e) => [e.path, e.checksum]));
  const bad = new Set<string>();
  for (const [path, checksum] of staged) if (!want.has(path) || want.get(path) !== checksum) bad.add(path);
  for (const path of want.keys()) if (!staged.has(path)) bad.add(path);
  return [...bad].sort();
}

/** The 409 for a commit whose staged set is not the one it expected. Nothing was committed. */
export function foreignStagedError(paths: readonly string[]): HttpError {
  const shown = paths.slice(0, mountLimits.reportPaths);
  const more = paths.length - shown.length;
  return new HttpError(
    409,
    'foreign_staged',
    `the staged changes on this branch are not the ones this commit expects: ${shown.join(', ')}${more > 0 ? ` (and ${more} more)` : ''}. Nothing was committed.`,
    { staged: shown },
  );
}

// --- changes-since ----------------------------------------------------------------

/** Where page 2 starts. It carries the head of page 1, so every page of one answer reads the same commits. */
const cursorSchema = z.object({ h: commitId, p: z.string() });

function encodeCursor(head: string, after: string): string {
  return Buffer.from(JSON.stringify({ h: head, p: after })).toString('base64url');
}

function decodeCursor(raw: string): z.infer<typeof cursorSchema> {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw badRequest('cursor is not valid');
  }
  const parsed = cursorSchema.safeParse(value);
  if (!parsed.success) throw badRequest('cursor is not valid');
  return parsed.data;
}

const resync = (why: string) => new HttpError(410, 'resync', `${why}: list the branch again with /tree`);

/**
 * The files that changed on `query.branch` since commit `query.since`: the diff since..head plus what is staged now.
 * A staged entry wins over a committed one for the same path. Entries come in path order, one page at a time. The
 * diff is read whole each page, so a page costs one diff and the stats of its own puts.
 * 410 resync when `since` is not in the branch's history or the change count passes mountLimits.maxChanges.
 */
export async function changesSince(ctx: RouteContext, query: z.infer<typeof changesSinceQuery>): Promise<ChangesSinceResponse> {
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  let head = cursor?.h;
  if (head === undefined) {
    const branch = await lakefs.getBranch(ctx.repo, query.branch);
    if (!branch) throw notFound(`no branch ${query.branch}`);
    head = branch.commit_id;
  }
  if (!(await lakefs.isAncestor(ctx.repo, query.since, head))) throw resync(`${query.since} is not in the history of ${query.branch}`);

  const committed = head.startsWith(query.since) ? [] : await lakefs.diffRefs(ctx.repo, query.since, head);
  const staged = await lakefs.uncommittedChanges(ctx.repo, query.branch);
  if (committed.length + staged.length > mountLimits.maxChanges) {
    throw resync(`more than ${mountLimits.maxChanges} changes since ${query.since}`);
  }

  // Where each path's stat is read: the committed ones at the head commit, the staged ones on the branch.
  const entries = new Map<string, { op: Op; ref: string }>();
  for (const [path, op] of opsOf(committed)) entries.set(path, { op, ref: head });
  for (const [path, op] of opsOf(staged)) entries.set(path, { op, ref: query.branch });

  const after = cursor?.p;
  const ordered = [...entries.keys()].sort().filter((p) => after === undefined || p > after);
  const page = ordered.slice(0, query.limit);

  const stats = new Map<string, LakeObjectStats | null>();
  for (const ref of new Set(page.map((p) => entries.get(p)?.ref))) {
    if (ref === undefined) continue;
    const puts = page.filter((p) => entries.get(p)?.ref === ref && entries.get(p)?.op === 'put');
    for (const [path, stat] of await statMany(ctx, ref, puts)) stats.set(path, stat);
  }

  const results = page.map((path): ChangeSinceEntry => {
    const stat = entries.get(path)?.op === 'put' ? stats.get(path) : null;
    if (!stat) return { path, op: 'delete' };
    return { path, op: 'put', checksum: stat.checksum, size_bytes: stat.size_bytes ?? 0, mtime: stat.mtime ?? 0 };
  });
  const last = page.at(-1);
  const more = ordered.length > page.length && last !== undefined;
  return { head, results, next_cursor: more ? encodeCursor(head, last) : null };
}

