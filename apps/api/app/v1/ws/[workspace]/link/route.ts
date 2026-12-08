import { linkRequest } from '@rift/shared';
import { workspaceRoute } from '@/lib/guard';
import { json, notFound, parseBody } from '@/lib/http';
import { clearPending, linkStaged, liveUploads } from '@/lib/transfer';
import { statView } from '@/lib/views';

// Step 3 of a write: register the uploaded bytes on the branch as an uncommitted change. The upload_id must name a live
// upload of this principal, on this branch, for this path; anything else is a 404. The link and its checks are in lib/transfer.ts.
export const POST = workspaceRoute(async (ctx, req) => {
  const body = await parseBody(req, linkRequest);
  ctx.require('link', { branch: body.branch, label: `${body.branch}:${body.path}` });

  const upload = (await liveUploads(ctx, body.branch, [body.upload_id])).get(body.upload_id);
  if (!upload || upload.path !== body.path) {
    throw notFound('no pending upload with this upload_id for this path: call upload-url, PUT the bytes, then link');
  }

  const stats = await linkStaged(ctx, body.branch, body, upload.physicalAddress);
  await clearPending(ctx, [body.upload_id]);
  return json(statView(stats));
});
