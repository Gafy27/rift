import { revertRequest } from '@rift/shared';
import { lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { json, parseBody } from '@/lib/http';
import { withStagingLock } from '@/lib/transfer';

export const POST = workspaceRoute(async (ctx, req) => {
  const body = await parseBody(req, revertRequest);
  ctx.require('revert', { branch: body.branch });
  await withStagingLock(ctx, body.branch, () => lakefs.revert(ctx.repo, body.branch, body.commit));
  return json({ branch: body.branch, reverted: body.commit });
});
