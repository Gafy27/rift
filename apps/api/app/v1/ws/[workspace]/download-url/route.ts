import { downloadUrlRequest, inlineLimits } from '@rift/shared';
import { lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { json, notFound, parseBody } from '@/lib/http';
import { presignExpiry } from '@/lib/transfer';

// Returns a short-lived presigned GET. Bytes go straight from S3 to the client, never through the API.
// One file: rift cat and rift stat. The sync commands use /download-urls.
// With `inline`, an object up to inlineLimits.catMaxBytes comes back as base64 instead (P2.12): one call, no S3 GET
// from the client. The API reads the bytes from storage itself.
export const POST = workspaceRoute(async (ctx, req) => {
  const body = await parseBody(req, downloadUrlRequest);
  ctx.require('download_url', { label: `${body.ref}:${body.path}` });
  const s = await lakefs.presignDownload(ctx.repo, body.ref, body.path);
  if (!s) throw notFound(`no object at ${body.path} in ${body.ref}`);

  if (body.inline && (s.size_bytes ?? 0) <= inlineLimits.catMaxBytes) {
    const bytes = await lakefs.readPresigned(s.physical_address, inlineLimits.catMaxBytes);
    // Null when the object grew past the limit since the stat: fall through to the URL.
    if (bytes) return json({ content_base64: bytes.toString('base64') });
  }
  return json({ url: s.physical_address, expires_at: presignExpiry(s.physical_address_expiry) });
});
