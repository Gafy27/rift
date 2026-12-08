import { objectQuery } from '@rift/shared';
import { lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { json, notFound, parseQuery } from '@/lib/http';
import { requireChecksum, withPathLocks } from '@/lib/transfer';

// A delete with `if_match` checks and deletes under the path lock, like a conditional link. Every delete holds the
// shared staging lock, so a commit with `expect` never runs between the delete and its effect.
export const DELETE = workspaceRoute(async (ctx, req) => {
  const q = parseQuery(req, objectQuery);
  ctx.require('object_delete', { branch: q.branch, label: `${q.branch}:${q.path}` });

  const remove = async (): Promise<void> => {
    const existing = await lakefs.statObject(ctx.repo, q.branch, q.path);
    if (!existing) throw notFound(`no object at ${q.path} on ${q.branch}`);
    if (q.if_match !== undefined) requireChecksum(q.branch, q.path, existing, q.if_match);
    await lakefs.deleteObjects(ctx.repo, q.branch, [q.path]);
  };
  await withPathLocks(ctx, q.branch, q.if_match === undefined ? [] : [q.path], remove);

  return json({ branch: q.branch, path: q.path, deleted: true });
});
