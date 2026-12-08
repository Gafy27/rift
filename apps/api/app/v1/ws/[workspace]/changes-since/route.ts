import { changesSinceQuery } from '@rift/shared';
import { changesSince } from '@/lib/changes';
import { workspaceRoute } from '@/lib/guard';
import { json, parseQuery } from '@/lib/http';

// What changed on a branch since a commit the client holds (P11.1 S1): the committed diff plus what is staged now.
// Read role, like /diff. The branch name is the audit target.
export const GET = workspaceRoute(async (ctx, req) => {
  const q = parseQuery(req, changesSinceQuery);
  ctx.require('diff', { label: `${q.branch} since ${q.since}` });
  return json(await changesSince(ctx, q));
});
