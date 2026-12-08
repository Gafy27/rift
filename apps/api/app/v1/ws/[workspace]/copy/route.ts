import { copyRequest } from '@rift/shared';
import { lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { json, notFound, parseBody } from '@/lib/http';
import { requireAbsent, requireChecksum, withPathLocks } from '@/lib/transfer';
import { statView } from '@/lib/views';

// Copies a file on the server. The new path is an uncommitted change on `branch`. With `dst_if_match` the destination
// is checked and written under its path lock (a checksum, or `absent` to create only); a mismatch is a 412 and
// nothing changes. Without it the copy overwrites, as before. Every copy holds the shared staging lock.
export const POST = workspaceRoute(async (ctx, req) => {
  const body = await parseBody(req, copyRequest);
  ctx.require('copy', { branch: body.branch, label: `${body.src_ref}:${body.src_path} -> ${body.branch}:${body.path}` });
  if (!(await lakefs.statObject(ctx.repo, body.src_ref, body.src_path))) {
    throw notFound(`no object at ${body.src_path} in ${body.src_ref}`);
  }
  const { dst_if_match: expected } = body;
  const copied = await withPathLocks(ctx, body.branch, expected === undefined ? [] : [body.path], async () => {
    if (expected !== undefined) {
      const current = await lakefs.statObject(ctx.repo, body.branch, body.path);
      if (expected === 'absent') requireAbsent(body.branch, body.path, current);
      else requireChecksum(body.branch, body.path, current, expected);
    }
    return lakefs.copyObject(ctx.repo, body.branch, body.path, { ref: body.src_ref, path: body.src_path });
  });
  return json(statView(copied));
});
