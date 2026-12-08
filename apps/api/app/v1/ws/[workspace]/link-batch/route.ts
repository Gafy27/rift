import { type LinkDelete, type LinkResult, linkBatchRequest, mapLimit, transferLimits } from '@rift/shared';
import { lakefs } from '@/lib/lakefs';
import { type RouteContext, workspaceRoute } from '@/lib/guard';
import { json, parseBody } from '@/lib/http';
import { clearPending, itemFailure, linkStaged, liveUploads, requireChecksum, withPathLocks } from '@/lib/transfer';

// Step 3 of a batch write (P2.7). Not a transaction: each item lands or fails on its own, and the response says which.
// HTTP 200 means the request was valid and allowed.
export const POST = workspaceRoute(async (ctx, req) => {
  const body = await parseBody(req, linkBatchRequest);
  ctx.require('link', { branch: body.branch, label: body.branch });
  ctx.note({ puts: body.puts.length, deletes: body.deletes.length });

  const uploads = await liveUploads(ctx, body.branch, body.puts.map((p) => p.upload_id));
  const landed: string[] = [];
  const puts = await mapLimit(body.puts, transferLimits.lakefsCalls, async (put): Promise<LinkResult> => {
    const upload = uploads.get(put.upload_id);
    if (!upload || upload.path !== put.path) {
      return {
        path: put.path,
        op: 'put',
        status: 'no_upload',
        message: 'no pending upload for this path: call upload-urls, PUT the bytes, then link-batch',
      };
    }
    try {
      await linkStaged(ctx, body.branch, put, upload.physicalAddress);
      landed.push(put.upload_id);
      return { path: put.path, op: 'put', status: 'ok' };
    } catch (err) {
      return itemFailure(put.path, 'put', err);
    }
  });
  await clearPending(ctx, landed);

  const deletes = await deleteIfMatch(ctx, body.branch, body.deletes);
  return json({ results: [...puts, ...deletes] });
});

/**
 * Deletes that name the checksum they expect, each under its path lock. A path already gone counts as deleted. The
 * survivors go to lakeFS in one call, which takes one list for a delete.
 */
async function deleteIfMatch(ctx: RouteContext, branch: string, deletes: LinkDelete[]): Promise<LinkResult[]> {
  if (deletes.length === 0) return [];
  return withPathLocks(ctx, branch, deletes.map((d) => d.path), async () => {
    const present: string[] = [];
    const results = await mapLimit(deletes, transferLimits.lakefsCalls, async (del): Promise<LinkResult> => {
      try {
        const current = await lakefs.statObject(ctx.repo, branch, del.path);
        if (current) {
          requireChecksum(branch, del.path, current, del.if_match);
          present.push(del.path);
        }
        return { path: del.path, op: 'delete', status: 'ok' };
      } catch (err) {
        return itemFailure(del.path, 'delete', err);
      }
    });
    if (present.length === 0) return results;
    try {
      await lakefs.deleteObjects(ctx.repo, branch, present);
      return results;
    } catch (err) {
      return results.map((r) => (present.includes(r.path) ? itemFailure(r.path, 'delete', err) : r));
    }
  });
}
