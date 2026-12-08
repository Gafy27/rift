import { diffQuery, type Change } from '@rift/shared';
import { lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { json, parseQuery } from '@/lib/http';
import { changeView } from '@/lib/views';

export const GET = workspaceRoute(async (ctx, req) => {
  const q = parseQuery(req, diffQuery);
  ctx.require('diff', { label: `${q.left}..${q.right}` });
  const diffs = await lakefs.diffRefs(ctx.repo, q.left, q.right);
  const results: Change[] = diffs.map(changeView);
  return json({ results });
});
