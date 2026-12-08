import { type WhoamiResponse, agentNamespace } from '@rift/shared';
import { workspaceRoute } from '@/lib/guard';
import { json } from '@/lib/http';

export const GET = workspaceRoute(async (ctx) => {
  ctx.require('whoami');
  const s = ctx.session;
  const body: WhoamiResponse = {
    workspace: ctx.workspace.slug,
    principal: { id: s.principalId, kind: s.principalKind, name: s.principalName, owner_id: s.ownerId },
    key: { id: s.keyId, role: s.role, expires_at: s.keyExpiresAt?.toISOString() ?? null },
    session: s.sessionExpiresAt ? { expires_at: s.sessionExpiresAt.toISOString() } : null,
    branch_prefix: s.principalKind === 'agent' ? agentNamespace(s.principalName) : null,
  };
  return json(body);
});
