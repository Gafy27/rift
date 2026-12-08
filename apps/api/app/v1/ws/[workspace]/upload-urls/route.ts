import { mapLimit, transferLimits, uploadUrlsRequest } from '@rift/shared';
import { workspaceRoute } from '@/lib/guard';
import { json, parseBody } from '@/lib/http';
import { presignUpload, recordUploads } from '@/lib/transfer';

// Step 1 of a batch write (P2.7). One presigned PUT and one upload_id per path. Every staging call finishes before any
// row is written, so a failed call (a 502 from lakeFS) leaves no pending upload behind.
export const POST = workspaceRoute(async (ctx, req) => {
  const body = await parseBody(req, uploadUrlsRequest);
  ctx.require('upload_url', { branch: body.branch, label: body.branch });
  ctx.note({ count: body.paths.length });

  const uploads = await mapLimit(body.paths, transferLimits.lakefsCalls, (path) => presignUpload(ctx, body.branch, path));
  await recordUploads(ctx, body.branch, uploads);

  return json({
    results: uploads.map((u) => ({
      path: u.path,
      url: u.url,
      method: 'PUT',
      expires_at: u.expiresAt,
      upload_id: u.uploadId,
    })),
  });
});
