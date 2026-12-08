import { keyIdParam, removeAgentMembershipResponse } from '@rift/shared';
import { accountRoute } from '@/lib/guard';
import { forbidden, json, notFound, parseWith } from '@/lib/http';
import { removeAgentMembership, requireMember } from '@/lib/members';

// DELETE /v1/spaces/{slug}/agents/{id}/membership: removes the agent's membership in this space. Its key and its other
// spaces are untouched, unless this was its last space (then its keys are revoked). A space admin or the agent's owner
// may do this; any other member gets 403.
export const DELETE = accountRoute(async (ctx) => {
  const slug = ctx.params.slug ?? '';
  const member = await requireMember(ctx.sql, slug, ctx.account.principalId, 'read');
  ctx.setWorkspace({ id: member.workspaceId, slug });
  const id = parseWith(keyIdParam, ctx.params.id);
  const [row] = await ctx.sql<{ principal_id: string; owner_id: string | null }[]>`
    select k.principal_id, p.owner_id
    from api_keys k
    join principals p on p.id = k.principal_id and p.kind = 'agent'
    join memberships m on m.principal_id = p.id and m.workspace_id = ${member.workspaceId}
    where k.id = ${id}
    limit 1`;
  if (!row) throw notFound('no agent key with that id in this space');
  if (member.role !== 'admin' && row.owner_id !== ctx.account.principalId) {
    throw forbidden('only a space admin or the agent\'s owner may remove this agent');
  }
  ctx.note({ agent_key: id });
  await removeAgentMembership(ctx.sql, { workspaceId: member.workspaceId, principalId: row.principal_id });
  return json(removeAgentMembershipResponse.parse({ id, removed: true }));
});
