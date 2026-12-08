import { createHash } from 'node:crypto';
import { inlineLimits, putRequest } from '@rift/shared';
import { lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { HttpError, json, parseBody } from '@/lib/http';
import { linkStaged } from '@/lib/transfer';
import { statView } from '@/lib/views';

// One-call write of a small file (P2.12). The bytes arrive base64 in the body, the server stages them and links them
// as one uncommitted change, the same as /link after upload-url. Authorization is the same as link's. Nothing is
// audited but the size: the content never reaches the audit row or a log.
export const POST = workspaceRoute(async (ctx, req) => {
  const body = await parseBody(req, putRequest, inlineLimits.putMaxRequestBytes);
  ctx.require('link', { branch: body.branch, label: `${body.branch}:${body.path}` });

  const bytes = Buffer.from(body.content_base64, 'base64');
  if (bytes.byteLength > inlineLimits.putMaxBytes) {
    throw new HttpError(413, 'payload_too_large', `${body.path} is larger than ${inlineLimits.putMaxBytes} bytes; use rift put for a file this size`);
  }
  ctx.note({ size_bytes: bytes.byteLength });

  const checksum = createHash('md5').update(bytes).digest('hex');
  const physicalAddress = await lakefs.stageBytes(ctx.repo, body.branch, body.path, bytes);
  const stats = await linkStaged(
    ctx,
    body.branch,
    { path: body.path, checksum, size: bytes.byteLength, if_match: body.if_match },
    physicalAddress,
  );
  return json(statView(stats));
});
