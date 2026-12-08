import { addMemberRequest, listMembersResponse, memberView } from '@rift/shared';
import { accountRoute } from '@/lib/guard';
import { json, parseBody } from '@/lib/http';
import { addMember, listMembers, requireMember } from '@/lib/members';

// GET /v1/spaces/{slug}/members: who is in the space. Any member may read the list.
export const GET = accountRoute(async (ctx) => {
  const slug = ctx.params.slug ?? '';
  const member = await requireMember(ctx.sql, slug, ctx.account.principalId, 'read');
  ctx.setWorkspace({ id: member.workspaceId, slug });
  return json(listMembersResponse.parse({ results: await listMembers(ctx.sql, member.workspaceId) }));
});

// POST /v1/spaces/{slug}/members { email, role }: adds a member, creating the person if needed. Admins only.
export const POST = accountRoute(async (ctx, req) => {
  const slug = ctx.params.slug ?? '';
  const member = await requireMember(ctx.sql, slug, ctx.account.principalId, 'admin');
  ctx.setWorkspace({ id: member.workspaceId, slug });
  const body = await parseBody(req, addMemberRequest);
  ctx.note({ added: body.email, role: body.role });
  const added = await addMember(ctx.sql, {
    workspaceId: member.workspaceId,
    email: body.email,
    role: body.role,
    createdBy: ctx.account.principalId,
  });
  return json(memberView.parse(added), 201);
});
