import type { AgentKeyView, AgentRole, Change, CommitView, PrincipalKind, StatResponse } from '@rift/shared';
import type { LakeCommit, LakeDiff, LakeObjectStats } from './lakefs';

// Maps lakeFS shapes to the Rift API contract. Clients never see lakeFS-specific fields.

export function statView(s: LakeObjectStats): StatResponse {
  return {
    path: s.path,
    checksum: s.checksum,
    size_bytes: s.size_bytes ?? 0,
    mtime: s.mtime ?? 0,
    content_type: s.content_type ?? null,
  };
}

export function changeView(d: LakeDiff): Change {
  return {
    type: d.type,
    path: d.path,
    path_type: d.path_type === 'common_prefix' ? 'common_prefix' : 'object',
    size_bytes: d.size_bytes ?? null,
  };
}

export function commitViewOf(c: LakeCommit): CommitView {
  return {
    id: c.id,
    message: c.message,
    // Who asked for the commit, as Rift knows it. lakeFS itself records only the service user.
    author: c.metadata?.rift_principal ?? c.committer,
    committer: c.committer,
    creation_date: c.creation_date,
    parents: c.parents,
  };
}

/** An agent key as the API shows it: the agent's name, its owner and its key's state. Never the secret. */
export interface AgentKeyRow {
  id: string;
  principal_id: string;
  name: string;
  role: AgentRole;
  owner: string | null;
  expires_at: Date;
  revoked_at: Date | null;
  created_at: Date;
}

export function agentKeyViewOf(r: AgentKeyRow): AgentKeyView {
  return {
    id: r.id,
    principal_id: r.principal_id,
    name: r.name,
    role: r.role,
    owner: r.owner,
    expires_at: r.expires_at.toISOString(),
    revoked_at: r.revoked_at?.toISOString() ?? null,
    created_at: r.created_at.toISOString(),
  };
}

/** Recorded in every lakeFS commit and merge so history shows the real author, not the service user. */
export function provenance(session: {
  principalName: string;
  principalId: string;
  principalKind: PrincipalKind;
  keyId: string;
}): Record<string, string> {
  return {
    rift_principal: session.principalName,
    rift_principal_id: session.principalId,
    rift_principal_kind: session.principalKind,
    rift_key_id: session.keyId,
  };
}
