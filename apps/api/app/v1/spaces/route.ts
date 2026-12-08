import { createSpaceRequest, createSpaceResponse, listSpacesResponse } from '@rift/shared';
import { assertCanCreateSpaces } from '@/lib/access';
import { accountRoute } from '@/lib/guard';
import { json, parseBody } from '@/lib/http';
import { createWorkspace, spacesOf } from '@/lib/workspaces';

// GET /v1/spaces: the spaces this person is a member of, with their role in each.
export const GET = accountRoute(async (ctx) => {
  const rows = await spacesOf(ctx.sql, ctx.account.principalId);
  return json(
    listSpacesResponse.parse({
      results: rows.map((r) => ({ slug: r.slug, role: r.role, created_at: r.created_at.toISOString() })),
    }),
  );
});

// POST /v1/spaces { slug }: creates the space. The caller becomes its admin, by membership. No key is made.
export const POST = accountRoute(async (ctx, req) => {
  const body = await parseBody(req, createSpaceRequest);
  ctx.note({ slug: body.slug });
  await assertCanCreateSpaces(ctx.sql, ctx.account.email);

  const created = await createWorkspace({ slug: body.slug, creatorId: ctx.account.principalId });
  ctx.setWorkspace({ id: created.workspaceId, slug: body.slug });
  return json(
    createSpaceResponse.parse({
      space: { slug: body.slug, role: 'admin', created_at: created.createdAt.toISOString() },
    }),
    201,
  );
});
