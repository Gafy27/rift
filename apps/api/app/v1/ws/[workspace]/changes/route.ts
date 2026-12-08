import { branchQuery, type Change } from '@rift/shared';
import { lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { json, parseQuery } from '@/lib/http';
import { changeView } from '@/lib/views';

export const GET = workspaceRoute(async (ctx, req) => {
  const q = parseQuery(req, branchQuery);
  ctx.require('changes', { label: q.branch });
  const diffs = await lakefs.uncommittedChanges(ctx.repo, q.branch);
  const results: Change[] = diffs.map(changeView);
  return json({ results });
});
