import { downloadUrlsRequest, mapLimit, transferLimits } from '@rift/shared';
import { lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { json, parseBody } from '@/lib/http';
import { presignExpiry } from '@/lib/transfer';

// Step 1 of a batch read (P2.7). One presigned GET per path, in one request. Bytes still go straight from S3.
export const POST = workspaceRoute(async (ctx, req) => {
  const body = await parseBody(req, downloadUrlsRequest);
  ctx.require('download_url', { label: body.ref });
  ctx.note({ count: body.paths.length });

  const results = await mapLimit(body.paths, transferLimits.lakefsCalls, async (path) => {
    const s = await lakefs.presignDownload(ctx.repo, body.ref, path);
    if (!s) return { path, error: 'not_found' as const };
    return {
      path,
      url: s.physical_address,
      expires_at: presignExpiry(s.physical_address_expiry),
      checksum: s.checksum,
      size_bytes: s.size_bytes ?? 0,
    };
  });
  return json({ results });
});
