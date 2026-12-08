import { statQuery } from '@rift/shared';
import { lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { json, notFound, parseQuery } from '@/lib/http';
import { statView } from '@/lib/views';

export const GET = workspaceRoute(async (ctx, req) => {
  const q = parseQuery(req, statQuery);
  ctx.require('stat', { label: `${q.ref}:${q.path}` });
  const s = await lakefs.statObject(ctx.repo, q.ref, q.path);
  if (!s) throw notFound(`no object at ${q.path} in ${q.ref}`);
  return json(statView(s));
});
