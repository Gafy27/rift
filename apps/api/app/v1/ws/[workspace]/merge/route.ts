import { mergeRequest, planMerge } from '@rift/shared';
import { LakeFSError, lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { HttpError, json, parseBody } from '@/lib/http';
import { provenance } from '@/lib/views';

export const POST = workspaceRoute(async (ctx, req) => {
  const body = await parseBody(req, mergeRequest);
  // Merging into main is admin-only and human-only; the policy decides that from the destination.
  ctx.require('merge', { branch: body.destination, label: `${body.source}->${body.destination}` });

  // Plan before merging: lakeFS applies a source-side delete silently when the destination left the file alone.
  const plan = await planFor(ctx.repo, body.source, body.destination);
  if (plan.deletes.length > 0 && !body.allow_deletes) {
    ctx.note({ deletes: plan.deletes });
    throw new HttpError(
      409,
      'deletes_pending',
      `merging ${body.source} into ${body.destination} would delete ${plan.deletes.length} file(s); nothing was merged`,
      { deletes: plan.deletes },
    );
  }

  let reference: string;
  try {
    reference = await lakefs.merge(ctx.repo, body.source, body.destination, body.message, provenance(ctx.session));
  } catch (err) {
    if (!(err instanceof LakeFSError && err.status === 409) || plan.conflicts.length === 0) throw err;
    ctx.note({ conflicts: plan.conflicts });
    throw new HttpError(
      409,
      'conflict',
      `merging ${body.source} into ${body.destination} conflicts on ${plan.conflicts.length} path(s)`,
      { conflicts: plan.conflicts },
    );
  }
  ctx.note({ deleted: plan.deletes });
  return json({ reference, commit_id: reference, deleted: plan.deletes });
});

/** The merge base, then both sides' diffs from it. lakeFS merges on the branch heads, so this reads the same heads. */
async function planFor(repo: string, source: string, destination: string) {
  const base = await lakefs.findMergeBase(repo, source, destination);
  const [fromSource, fromDestination] = await Promise.all([
    lakefs.diffRefs(repo, base, source),
    lakefs.diffRefs(repo, base, destination),
  ]);
  return planMerge(fromSource, fromDestination);
}
