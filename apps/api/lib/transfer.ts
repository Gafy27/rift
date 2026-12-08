import { randomUUID } from 'node:crypto';
import type { LinkPut, LinkResult } from '@rift/shared';
import { env } from './env';
import type { Tx } from './db';
import { type RouteContext, toHttpError } from './guard';
import { HttpError } from './http';
import { type LakeObjectStats, lakefs } from './lakefs';

// Helpers shared by /link (one file), /link-batch (many files), /object (delete), /edit, and the presigned-URL routes.

/** Unix seconds when a presigned URL stops working: lakeFS's own time when it gives one, else now plus the TTL. */
export function presignExpiry(lakeExpiry: number | null | undefined): number {
  return lakeExpiry ?? Math.floor(Date.now() / 1000) + env().RIFT_PRESIGN_TTL_SECONDS;
}

/** A presigned PUT for one path, not yet recorded. Recorded by recordUploads once every staging call has finished. */
export interface StagedUpload {
  path: string;
  url: string;
  uploadId: string;
  physicalAddress: string;
  expiresAt: number;
}

/** Asks lakeFS for a staging location and a presigned PUT for `path`. Writes nothing to the database. */
export async function presignUpload(ctx: RouteContext, branch: string, path: string): Promise<StagedUpload> {
  const loc = await lakefs.stagingLocation(ctx.repo, branch, path);
  if (!loc.presigned_url) throw new HttpError(502, 'internal', 'storage did not return an upload URL');
  return {
    path,
    url: loc.presigned_url,
    uploadId: randomUUID(),
    physicalAddress: loc.physical_address,
    expiresAt: presignExpiry(loc.presigned_url_expiry),
  };
}

/** Records presigned uploads as pending, so a later link can find the S3 address the server issued. */
export async function recordUploads(ctx: RouteContext, branch: string, uploads: StagedUpload[]): Promise<void> {
  await ctx.sql`
    insert into pending_uploads ${ctx.sql(
      uploads.map((u) => ({
        id: u.uploadId,
        workspace_id: ctx.workspace.id,
        principal_id: ctx.session.principalId,
        branch,
        path: u.path,
        physical_address: u.physicalAddress,
        expires_at: new Date(u.expiresAt * 1000),
      })),
    )}`;
}

export interface LiveUpload {
  path: string;
  physicalAddress: string;
}

/** The live (unexpired, this principal's, this branch) uploads among `ids`, keyed by upload id. */
export async function liveUploads(ctx: RouteContext, branch: string, ids: string[]): Promise<Map<string, LiveUpload>> {
  if (ids.length === 0) return new Map();
  const rows = await ctx.sql<{ id: string; path: string; physical_address: string }[]>`
    select id, path, physical_address
    from pending_uploads
    where id = any(${ids})
      and workspace_id = ${ctx.workspace.id}
      and principal_id = ${ctx.session.principalId}
      and branch = ${branch}
      and expires_at > now()`;
  return new Map(rows.map((r) => [r.id, { path: r.path, physicalAddress: r.physical_address }]));
}

/** Forgets these uploads once they are linked. */
export async function clearPending(ctx: RouteContext, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await ctx.sql`delete from pending_uploads where id = any(${ids})`;
}

/** The lock on a branch's staged set: [workspace, branch]. A path lock has a third element, so the keys never meet. */
const stagingKey = (ctx: RouteContext, branch: string): string => JSON.stringify([ctx.workspace.id, branch]);

/**
 * Runs fn holding the locks a staging write needs, in one transaction. First the branch's staging lock, shared: any
 * number of writes hold it together, and a commit with `expect` (withCommitLock) waits for them and keeps new ones out.
 * Then a transaction-scoped advisory lock on each path. A write that names its paths, whether it checks a checksum or
 * not, checks and writes one path at a time; a write that names none takes only the shared lock (delete-tree).
 * Path locks are taken in sorted order, so two batches cannot deadlock. fn gets the transaction. It holds a pool
 * connection, so fn calls lakeFS and, for SQL, only the `tx` it is given. With `lockTimeoutMs`, a lock that is not
 * granted in that time is a 409 instead of a wait with no end; nothing has been written by then.
 */
export async function withPathLocks<T>(
  ctx: RouteContext,
  branch: string,
  paths: readonly string[],
  fn: (tx: Tx) => Promise<T>,
  opts: { lockTimeoutMs?: number } = {},
): Promise<T> {
  const keys = [...new Set(paths.map((p) => JSON.stringify([ctx.workspace.id, branch, p])))].sort();
  try {
    return await ctx.sql.begin(async (tx) => {
      // Applies to every lock below, and to nothing outside this transaction.
      if (opts.lockTimeoutMs !== undefined) await tx`select set_config('lock_timeout', ${`${Math.floor(opts.lockTimeoutMs)}ms`}, true)`;
      await tx`select pg_advisory_xact_lock_shared(hashtextextended(${stagingKey(ctx, branch)}, 0))`;
      // One burst on one connection: the statements run in the order they are sent, so the locks are still taken in
      // sorted order, without a round trip per path.
      await Promise.all(keys.map((key) => tx`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`));
      return fn(tx);
    });
  } catch (err) {
    if (opts.lockTimeoutMs !== undefined && (err as { code?: string }).code === LOCK_NOT_AVAILABLE) {
      const what = paths.length === 1 ? paths[0] : `${paths.length} paths`;
      throw new HttpError(409, 'conflict', `${what} on ${branch} is busy: another write held it for ${opts.lockTimeoutMs} ms. Nothing was written; retry.`);
    }
    throw err;
  }
}

/** Postgres SQLSTATE for a lock that was not granted within lock_timeout. */
const LOCK_NOT_AVAILABLE = '55P03';

/** An unconditional staging write: only the shared staging lock, no path lock. */
export function withStagingLock<T>(ctx: RouteContext, branch: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return withPathLocks(ctx, branch, [], fn);
}

/**
 * Runs fn with the staging lock exclusive: no staging write is in flight, and none starts until fn is done. Used by a
 * commit with `expect`, which reads the staged set and commits it as one step. Same connection rule as withPathLocks.
 */
export async function withCommitLock<T>(ctx: RouteContext, branch: string, fn: () => Promise<T>): Promise<T> {
  return ctx.sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${stagingKey(ctx, branch)}, 0))`;
    return fn();
  });
}

/**
 * 412 unless the object now on the branch (`current`, null when it is gone) has the checksum `expected`.
 * Quotes around the checksum are dropped, so an ETag-style value matches too.
 */
export function requireChecksum(branch: string, path: string, current: LakeObjectStats | null, expected: string): void {
  const want = expected.replace(/^"|"$/g, '');
  if (current?.checksum === want) return;
  throw new HttpError(
    412,
    'precondition_failed',
    current
      ? `stale write: ${path} is now ${current.checksum}, not ${want}. Pull and retry.`
      : `stale write: ${path} no longer exists on ${branch}`,
  );
}

/** 412 unless nothing is at the path now (`current` is null). */
export function requireAbsent(branch: string, path: string, current: LakeObjectStats | null): void {
  if (!current) return;
  throw new HttpError(412, 'precondition_failed', `stale write: ${path} already exists on ${branch} (${current.checksum})`);
}

// --- who staged the bytes (specs/problems/027) ---------------------------------------------------------------------
//
// Staging is one area per branch, shared by every writer, and a commit comes later. A write that names no checksum would
// replace bytes another writer has uploaded and not committed, and neither side would hear of it. So every staging
// write records its owner (staged_writes), and a write with no precondition is refused while another writer's bytes
// are still staged at its path. A write with a checksum, or `absent`, is already safe: it fails when the bytes are not
// the ones it saw. The checksum in the refusal is what to pass to replace them on purpose.

const staleByOther = (path: string, branch: string, by: string, checksum: string) =>
  new HttpError(
    412,
    'staged_by_other',
    `${path} on ${branch} holds uncommitted bytes staged by ${by} (${checksum}). Nothing was written. ` +
      `Wait for their commit, or pass if_match ${checksum} to replace them on purpose.`,
  );

interface StagedRow {
  principal_id: string;
  writer: string;
  checksum: string;
  principal_name: string;
}

/**
 * Throws 412 when another writer's bytes are staged at `path` and not committed. Call it holding the path lock, for a
 * write that has no precondition. The row is only a claim: it counts while lakeFS still has those bytes staged there,
 * so a commit, a delete or a newer write by someone who records nothing makes it stale and the write goes ahead.
 */
export async function requireNotStagedByOther(ctx: RouteContext, tx: Tx, branch: string, path: string): Promise<void> {
  const [row] = await tx<StagedRow[]>`
    select w.principal_id, w.writer, w.checksum, p.name as principal_name
    from staged_writes w join principals p on p.id = w.principal_id
    where w.workspace_id = ${ctx.workspace.id} and w.branch = ${branch} and w.path = ${path}`;
  if (!row) return;
  if (row.principal_id === ctx.session.principalId && row.writer === (ctx.client ?? '')) return;
  const now = await lakefs.statObject(ctx.repo, branch, path);
  if (now?.checksum !== row.checksum) return;
  const staged = await lakefs.uncommittedChanges(ctx.repo, branch, path);
  if (!staged.some((d) => d.path === path && d.path_type === 'object')) return;
  const by = row.writer === '' ? row.principal_name : `${row.principal_name} (${row.writer})`;
  throw staleByOther(path, branch, by, row.checksum);
}

/** Records this caller as the owner of the bytes now staged at `path`. Call it holding the path lock, after the write. */
export async function recordStaged(ctx: RouteContext, tx: Tx, branch: string, path: string, checksum: string): Promise<void> {
  await tx`
    insert into staged_writes (workspace_id, branch, path, principal_id, writer, checksum)
    values (${ctx.workspace.id}, ${branch}, ${path}, ${ctx.session.principalId}, ${ctx.client ?? ''}, ${checksum})
    on conflict (workspace_id, branch, path) do update
      set principal_id = excluded.principal_id, writer = excluded.writer, checksum = excluded.checksum, staged_at = now()`;
}

/** recordStaged for many paths in one statement. Same rules: hold the path locks, call it after the writes. */
export async function recordStagedMany(
  ctx: RouteContext,
  tx: Tx,
  branch: string,
  rows: readonly { path: string; checksum: string }[],
): Promise<void> {
  if (rows.length === 0) return;
  await tx`
    insert into staged_writes (workspace_id, branch, path, principal_id, writer, checksum)
    select ${ctx.workspace.id}, ${branch}, r.path, ${ctx.session.principalId}, ${ctx.client ?? ''}, r.checksum
    from unnest(${rows.map((r) => r.path)}::text[], ${rows.map((r) => r.checksum)}::text[]) as r(path, checksum)
    on conflict (workspace_id, branch, path) do update
      set principal_id = excluded.principal_id, writer = excluded.writer, checksum = excluded.checksum, staged_at = now()`;
}

/** The checksum a staged delete is recorded with: no bytes, so no checksum. */
export const STAGED_DELETE = '';

/**
 * Records this caller as the owner of the staged deletes at `paths`, so `rift changes` and `rift commit` can tell whose
 * they are. Call it holding the staging lock, after the delete, with the transaction the lock came from.
 */
export async function recordStagedDeletes(ctx: RouteContext, tx: Tx, branch: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  await tx`
    insert into staged_writes (workspace_id, branch, path, principal_id, writer, checksum)
    select ${ctx.workspace.id}, ${branch}, p, ${ctx.session.principalId}, ${ctx.client ?? ''}, ${STAGED_DELETE}
    from unnest(${paths as string[]}::text[]) as p
    on conflict (workspace_id, branch, path) do update
      set principal_id = excluded.principal_id, writer = excluded.writer, checksum = excluded.checksum, staged_at = now()`;
}

/** A staged file ready to link: the link input, minus the upload id that names its bytes. */
export type StagedLink = Omit<LinkPut, 'upload_id'>;

/**
 * Links one staged file onto the branch and returns its stats, under the shared staging lock and the path lock. With a
 * precondition (a checksum, or `absent`), the check and the link happen together. Without one, the link is refused (412)
 * while another writer's uncommitted bytes are staged at the path. The caller becomes the path's owner. lakeFS 1.86
 * answers 501 to If-Match on link, so a checksum is checked here; `absent` uses lakeFS's own If-None-Match. Throws 412
 * on a failed precondition.
 */
export async function linkStaged(
  ctx: RouteContext,
  branch: string,
  put: StagedLink,
  physicalAddress: string,
): Promise<LakeObjectStats> {
  return withPathLocks(ctx, branch, [put.path], (tx) => linkStagedHeld(ctx, tx, branch, put, physicalAddress));
}

/** linkStaged for a caller that already holds the staging lock and the path lock (withPathLocks) and passes its `tx`. */
export async function linkStagedHeld(
  ctx: RouteContext,
  tx: Tx,
  branch: string,
  put: StagedLink,
  physicalAddress: string,
): Promise<LakeObjectStats> {
  if (put.if_match === undefined) await requireNotStagedByOther(ctx, tx, branch, put.path);
  else if (put.if_match !== 'absent') {
    requireChecksum(branch, put.path, await lakefs.statObject(ctx.repo, branch, put.path), put.if_match);
  }
  const stats = await lakefs.linkStaging(ctx.repo, branch, put.path, {
    physicalAddress,
    checksum: put.checksum,
    sizeBytes: put.size,
    ifNoneMatch: put.if_match === 'absent' ? '*' : undefined,
  });
  await recordStaged(ctx, tx, branch, put.path, stats.checksum);
  return stats;
}

/** The per-item result for an operation that did not land: a failed precondition is a conflict, anything else an error. */
export function itemFailure(path: string, op: 'put' | 'delete', err: unknown): LinkResult {
  const e = toHttpError(err);
  return { path, op, status: e.status === 412 ? 'conflict' : 'error', message: e.message };
}
