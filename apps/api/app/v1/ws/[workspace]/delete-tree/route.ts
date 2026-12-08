import { deleteTreeRequest, dirPrefix } from '@rift/shared';
import { lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { json, parseBody } from '@/lib/http';
import { withStagingLock } from '@/lib/transfer';

const NOT_FOUND = 404;

// `rm -r` (P2.17): deletes one page of the keys under `prefix/` and says where to go on. Not a transaction.
export const POST = workspaceRoute(async (ctx, req) => {
  const body = await parseBody(req, deleteTreeRequest);
  ctx.require('object_delete', { branch: body.branch, label: `${body.branch}:${body.prefix}/` });

  const page = await lakefs.listObjects(ctx.repo, body.branch, { prefix: dirPrefix(body.prefix), recursive: true, after: body.after });
  const paths = page.results.filter((o) => o.path_type === 'object').map((o) => o.path);
  const errors = paths.length ? await withStagingLock(ctx, body.branch, () => lakefs.deleteObjects(ctx.repo, body.branch, paths)) : [];
  // A path that is already gone counts as deleted.
  const failed = errors.filter((e) => e.status_code !== NOT_FOUND).map((e) => ({ path: e.path, reason: e.message }));

  const deleted = paths.length - failed.length;
  ctx.note({ prefix: body.prefix, deleted, failed: failed.length });
  return json({ deleted, failed, after: page.pagination.next_offset, more: page.pagination.has_more });
});
