import { agentKeyLifetimeSeconds, createAgentRequest, createAgentResponse, listAgentsResponse } from '@rift/shared';
import { createAgent } from '@/lib/agent-keys';
import { accountRoute } from '@/lib/guard';
import { json, parseBody } from '@/lib/http';
import { requireMember } from '@/lib/members';
import { type AgentKeyRow, agentKeyViewOf } from '@/lib/views';

// GET /v1/spaces/{slug}/agents: the agents that are members of the space and their keys, with each agent's role in this
// space. An admin sees every agent; a write member sees the agents they made.
export const GET = accountRoute(async (ctx) => {
  const slug = ctx.params.slug ?? '';
  const member = await requireMember(ctx.sql, slug, ctx.account.principalId, 'write');
  ctx.setWorkspace({ id: member.workspaceId, slug });
  const rows = await ctx.sql<AgentKeyRow[]>`
    select k.id, k.principal_id, p.name, m.role, o.email as owner, k.expires_at, k.revoked_at, k.created_at
    from memberships m
    join principals p on p.id = m.principal_id and p.kind = 'agent'
    join api_keys k on k.principal_id = p.id
    left join principals o on o.id = p.owner_id
    where m.workspace_id = ${member.workspaceId}
      and (${member.role === 'admin'} or p.owner_id = ${ctx.account.principalId})
    order by k.created_at desc
    limit 500`;
  return json(listAgentsResponse.parse({ results: rows.map(agentKeyViewOf) }));
});

// POST /v1/spaces/{slug}/agents { name, role, expires_in? }: puts the caller's agent of that name in this space with that
// role. The agent and its key are made when the caller has no agent of that name yet (the key is shown once, in the
// response, 201); otherwise it keeps its key and `token` is null (200). Any write member may; the caller becomes the
// owner. An agent's role is read or write, so it can never be higher than the caller's write.
export const POST = accountRoute(async (ctx, req) => {
  const slug = ctx.params.slug ?? '';
  const member = await requireMember(ctx.sql, slug, ctx.account.principalId, 'write');
  ctx.setWorkspace({ id: member.workspaceId, slug });
  const body = await parseBody(req, createAgentRequest);
  ctx.note({ agent: body.name, role: body.role });
  const made = await createAgent(ctx.sql, {
    workspaceId: member.workspaceId,
    ownerId: ctx.account.principalId,
    name: body.name,
    role: body.role,
    lifetimeSeconds: agentKeyLifetimeSeconds(body.expires_in),
  });
  ctx.note({ key_id: made.id, new_key: made.token !== null });
  return json(
    createAgentResponse.parse({ key: agentKeyViewOf({ ...made, owner: ctx.account.email }), token: made.token }),
    made.token === null ? 200 : 201,
  );
});
