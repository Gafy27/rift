import { commitRequest } from '@rift/shared';
import { foreignStagedError, stagedChecksums, unexpectedStaged } from '@/lib/changes';
import { lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { json, parseBody } from '@/lib/http';
import { withCommitLock } from '@/lib/transfer';
import { commitViewOf, provenance } from '@/lib/views';

// lakeFS commits everything staged on the branch and the commit carries the caller's provenance. With `expect` (P11.1
// S3) the commit runs only if the staged set is exactly that: staging writes are held off, the staged set is read, and
// any difference is a 409 foreign_staged with nothing committed. Without `expect`, everything staged is committed.
export const POST = workspaceRoute(async (ctx, req) => {
  const body = await parseBody(req, commitRequest);
  ctx.require('commit', { branch: body.branch });
  const { expect } = body;
  if (expect === undefined) {
    return json(commitViewOf(await lakefs.commit(ctx.repo, body.branch, body.message, provenance(ctx.session))), 201);
  }

  ctx.note({ expect: expect.length });
  const commit = await withCommitLock(ctx, body.branch, async () => {
    const unexpected = unexpectedStaged(await stagedChecksums(ctx, body.branch), expect);
    if (unexpected.length > 0) throw foreignStagedError(unexpected);
    return lakefs.commit(ctx.repo, body.branch, body.message, provenance(ctx.session));
  });
  return json(commitViewOf(commit), 201);
});
