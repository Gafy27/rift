import { keyIdParam, renewAgentKeyRequest, renewAgentKeyResponse } from '@rift/shared';
import { extendKey, refuseReplaced } from '@/lib/agent-keys';
import { accountRoute } from '@/lib/guard';
import { HttpError, forbidden, json, notFound, parseBody, parseWith } from '@/lib/http';
import { requireMember } from '@/lib/members';

// POST /v1/spaces/{slug}/agents/{id}/renew { expires_in? }: the owner or a space admin moves that key's expiry.
// The id and the secret stay, including when the key has already expired. The audit row records the key id and the
// new expiry. Revoked keys stay dead. A replaced key is 409 with the live key's id. The response has no secret.
export const POST = accountRoute(async (ctx, req) => {
  const slug = ctx.params.slug ?? '';
  const member = await requireMember(ctx.sql, slug, ctx.account.principalId, 'read');
  ctx.setWorkspace({ id: member.workspaceId, slug });
  const id = parseWith(keyIdParam, ctx.params.id);
  const body = await parseBody(req, renewAgentKeyRequest);
  const [agent] = await ctx.sql<
    { id: string; name: string; owner_id: string | null; family_id: string; revoked_at: Date | null; replaced_at: Date | null }[]
  >`
    select k.id, p.name, p.owner_id, k.family_id, k.revoked_at, k.replaced_at
    from api_keys k
    join principals p on p.id = k.principal_id and p.kind = 'agent'
    join memberships m on m.principal_id = p.id and m.workspace_id = ${member.workspaceId}
    where k.id = ${id}
    limit 1`;
  if (!agent) throw notFound('no agent key with that id in this space');
  if (member.role !== 'admin' && agent.owner_id !== ctx.account.principalId) {
    throw forbidden('only a space admin or the agent\'s owner may renew this key');
  }
  if (agent.revoked_at) throw new HttpError(409, 'conflict', 'this key is revoked');
  if (agent.replaced_at) await refuseReplaced(ctx.sql, agent.family_id);
  const expires_at = (await extendKey(ctx.sql, agent.id, body.expires_in)).toISOString();
  ctx.note({ agent: agent.name, key_id: agent.id, expires_at });
  return json(renewAgentKeyResponse.parse({ expires_at }));
});
