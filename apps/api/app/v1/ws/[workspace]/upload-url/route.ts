import { uploadUrlRequest } from '@rift/shared';
import { workspaceRoute } from '@/lib/guard';
import { json, parseBody } from '@/lib/http';
import { presignUpload, recordUploads } from '@/lib/transfer';

// Step 1 of a write. Returns a presigned PUT and the upload_id that the link must name. The server remembers the S3
// address it issued, so /link never trusts a physical address supplied by the client.
export const POST = workspaceRoute(async (ctx, req) => {
  const body = await parseBody(req, uploadUrlRequest);
  ctx.require('upload_url', { branch: body.branch, label: `${body.branch}:${body.path}` });

  const upload = await presignUpload(ctx, body.branch, body.path);
  await recordUploads(ctx, body.branch, [upload]);

  return json({ url: upload.url, method: 'PUT', expires_at: upload.expiresAt, upload_id: upload.uploadId });
});
