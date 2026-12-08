import { emailAddress, memberView, removeMemberResponse, setMemberRoleRequest } from '@rift/shared';
import { accountRoute } from '@/lib/guard';
import { json, parseBody, parseWith } from '@/lib/http';
import { changeMember, requireMember } from '@/lib/members';

// PATCH /v1/spaces/{slug}/members/{email} { role }: changes a member's role. Admins only. The last admin cannot
// be demoted (409).
export const PATCH = accountRoute(async (ctx, req) => {
  const slug = ctx.params.slug ?? '';
  const member = await requireMember(ctx.sql, slug, ctx.account.principalId, 'admin');
  ctx.setWorkspace({ id: member.workspaceId, slug });
  const email = parseWith(emailAddress, ctx.params.email ?? '');
  const body = await parseBody(req, setMemberRoleRequest);
  ctx.note({ member: email, role: body.role });
  await changeMember(ctx.sql, { workspaceId: member.workspaceId, email, role: body.role });
  return json(memberView.parse({ email, role: body.role, kind: 'human' }));
});

// DELETE /v1/spaces/{slug}/members/{email}: removes a member. Admins only. Their access to this space ends on their
// next request; their own tokens are not revoked, and their other spaces are unaffected. The agents they made in this
// space lose their keys here (P1.4 rule 7). The last admin cannot go (409).
export const DELETE = accountRoute(async (ctx) => {
  const slug = ctx.params.slug ?? '';
  const member = await requireMember(ctx.sql, slug, ctx.account.principalId, 'admin');
  ctx.setWorkspace({ id: member.workspaceId, slug });
  const email = parseWith(emailAddress, ctx.params.email ?? '');
  ctx.note({ removed: email });
  await changeMember(ctx.sql, { workspaceId: member.workspaceId, email, role: null });
  return json(removeMemberResponse.parse({ email, removed: true }));
});
