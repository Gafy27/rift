import { logQuery } from '@rift/shared';
import { lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { json, parseQuery } from '@/lib/http';
import { commitViewOf } from '@/lib/views';

export const GET = workspaceRoute(async (ctx, req) => {
  const q = parseQuery(req, logQuery);
  ctx.require('log', { label: q.ref });
  const commits = await lakefs.log(ctx.repo, q.ref, q.amount);
  return json({ results: commits.map(commitViewOf) });
});
