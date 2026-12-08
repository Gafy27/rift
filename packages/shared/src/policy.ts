// Permission policy from spec section 6. Pure functions, no I/O, so the whole
// role matrix can be unit-tested without a database.

export const ROLES = ['read', 'write', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export const PRINCIPAL_KINDS = ['human', 'agent'] as const;
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

const ROLE_RANK: Record<Role, number> = { read: 0, write: 1, admin: 2 };

export function roleAtLeast(actual: Role, required: Role): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

/** The lower of two roles. An agent's role is bounded by its owner's (P1.4 rule 11). */
export function minRole(a: Role, b: Role): Role {
  return roleAtLeast(a, b) ? b : a;
}

/** Branches that only change through merges by a human admin (lakeFS branch protection). */
export const PROTECTED_BRANCHES: readonly string[] = ['main'];

/**
 * Master switch for the protected-branch rule. Off: no branch is protected, so anyone with the write role may
 * write to main directly. The list above and every rule that reads it stay in place; set this to true to restore.
 */
export const BRANCH_PROTECTION_ENABLED = false;

export function isProtectedBranch(name: string): boolean {
  return BRANCH_PROTECTION_ENABLED && PROTECTED_BRANCHES.includes(name);
}

export interface Actor {
  principalId: string;
  kind: PrincipalKind;
  /** The principal's name. For an agent this is the name its branches live under. */
  name: string;
  role: Role;
}

/** The only branch prefix an agent may create or delete under: agent/<name>/. */
export const agentNamespace = (name: string): string => `agent/${name}/`;

function inAgentNamespace(name: string, branch: string | undefined): boolean {
  const prefix = agentNamespace(name);
  return branch !== undefined && branch.startsWith(prefix) && branch.length > prefix.length;
}

/** Every API operation that needs a permission decision. */
export const ACTIONS = {
  whoami: { role: 'read' },
  branch_list: { role: 'read' },
  branch_create: { role: 'write', agentNamespace: true },
  branch_delete: { role: 'write', humanRole: 'admin', agentNamespace: true, protectedBranch: 'deny' },
  tree_list: { role: 'read' },
  // Reads file text on the server, so it needs the same role as download_url.
  grep: { role: 'read' },
  stat: { role: 'read' },
  download_url: { role: 'read' },
  upload_url: { role: 'write', protectedBranch: 'admin_human' },
  link: { role: 'write', protectedBranch: 'admin_human' },
  edit: { role: 'write', protectedBranch: 'admin_human' },
  copy: { role: 'write', protectedBranch: 'admin_human' },
  object_delete: { role: 'write', protectedBranch: 'admin_human' },
  changes: { role: 'read' },
  commit: { role: 'write', protectedBranch: 'admin_human' },
  log: { role: 'read' },
  diff: { role: 'read' },
  merge: { role: 'write', protectedBranch: 'admin_human' },
  revert: { role: 'write', protectedBranch: 'admin_human' },
} as const satisfies Record<string, ActionRule>;

export type Action = keyof typeof ACTIONS;

interface ActionRule {
  role: Role;
  /** Minimum role for a human when it is higher than `role`. */
  humanRole?: Role;
  /** An agent may only name branches under agent/<its name>/ (see agentNamespace). */
  agentNamespace?: boolean;
  /** 'deny': nobody may do this on a protected branch. 'admin_human': only a human with role admin may. */
  protectedBranch?: 'deny' | 'admin_human';
}

export interface Target {
  /** Branch the action writes to or reads from. For merge, the destination. */
  branch?: string;
}

export type Decision = { allowed: true } | { allowed: false; reason: string };

export function authorize(actor: Actor, action: Action, target: Target = {}): Decision {
  // Defence in depth: an agent must never hold admin, even if a row says so.
  if (actor.kind === 'agent' && actor.role === 'admin') {
    return deny('agents cannot hold the admin role');
  }

  const rule: ActionRule = ACTIONS[action];

  const requiredRole = actor.kind === 'human' && rule.humanRole ? rule.humanRole : rule.role;
  if (!roleAtLeast(actor.role, requiredRole)) {
    return deny(`${action} requires role ${requiredRole}`);
  }

  if (rule.agentNamespace && actor.kind === 'agent' && !inAgentNamespace(actor.name, target.branch)) {
    return deny(`agents may only create or delete branches under ${agentNamespace(actor.name)}`);
  }

  if (target.branch !== undefined && isProtectedBranch(target.branch)) {
    if (rule.protectedBranch === 'deny') {
      return deny(`branch ${target.branch} is protected`);
    }
    if (rule.protectedBranch === 'admin_human') {
      if (actor.kind !== 'human' || actor.role !== 'admin') {
        return deny(`branch ${target.branch} is protected; only a human with role admin may change it`);
      }
    }
  }

  return { allowed: true };
}

function deny(reason: string): Decision {
  return { allowed: false, reason };
}
