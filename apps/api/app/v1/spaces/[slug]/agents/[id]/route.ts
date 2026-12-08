import { keyIdParam, revokeAgentKeyResponse } from '@rift/shared';
import { revokeFamily } from '@/lib/agent-keys';
import { accountRoute } from '@/lib/guard';
import { forbidden, json, notFound, parseWith } from '@/lib/http';

// DELETE /v1/spaces/{slug}/agents/{id}: ends this key and every key rotated from it, at once, so the agent stops working
// in every space. Only the person who made the agent may do this. (A space admin ends an agent's access to one space by
// removing its membership.)
export const DELETE = accountRoute(async (ctx) => {
  const slug = ctx.params.slug ?? '';
  const id = parseWith(keyIdParam, ctx.params.id);
  const [row] = await ctx.sql<{ family_id: string; owner_id: string | null; workspace_id: string }[]>`
    select k.family_id, p.owner_id, m.workspace_id
    from api_keys k
    join principals p on p.id = k.principal_id and p.kind = 'agent'
    join memberships m on m.principal_id = p.id
    join workspaces w on w.id = m.workspace_id and w.slug = ${slug}
    where k.id = ${id}
    limit 1`;
  if (!row) throw notFound('no agent key with that id in this space');
  ctx.setWorkspace({ id: row.workspace_id, slug });
  if (row.owner_id !== ctx.account.principalId) throw forbidden('only the person who made this agent may revoke its keys');
  await revokeFamily(ctx.sql, row.family_id);
  const [key] = await ctx.sql<{ revoked_at: Date }[]>`select revoked_at from api_keys where id = ${id}`;
  return json(revokeAgentKeyResponse.parse({ id, revoked_at: key!.revoked_at.toISOString() }));
});
