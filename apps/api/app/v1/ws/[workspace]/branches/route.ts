import { branchNameQuery, createBranchRequest, listBranchesQuery } from '@rift/shared';
import { fromLakeRef, lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { json, parseBody, parseQuery } from '@/lib/http';

/** Every branch, or with ?name= only that one (P2.3 D2: one lakeFS call instead of a full listing). */
export const GET = workspaceRoute(async (ctx, req) => {
  ctx.require('branch_list');
  const { name } = parseQuery(req, listBranchesQuery);
  if (name === undefined) {
    const branches = await lakefs.listBranches(ctx.repo);
    return json({ results: branches.map((b) => ({ name: fromLakeRef(b.id), commit_id: b.commit_id })) });
  }
  const b = await lakefs.getBranch(ctx.repo, name);
  // Exact match on the Rift name, as the listing did: "a--b" must not return the branch "a/b".
  const match = b && fromLakeRef(b.id) === name ? [{ name, commit_id: b.commit_id }] : [];
  return json({ results: match });
});

export const POST = workspaceRoute(async (ctx, req) => {
  const body = await parseBody(req, createBranchRequest);
  ctx.require('branch_create', { branch: body.name });
  const b = await lakefs.createBranch(ctx.repo, body.name, body.from);
  return json({ name: fromLakeRef(b.id), commit_id: b.commit_id }, 201);
});

export const DELETE = workspaceRoute(async (ctx, req) => {
  const { name } = parseQuery(req, branchNameQuery);
  ctx.require('branch_delete', { branch: name });
  await lakefs.deleteBranch(ctx.repo, name);
  return json({ name, deleted: true });
});
