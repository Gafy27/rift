import { type Role } from '@rift/shared';
import { db, type Sql, type Tx } from './db';
import { env } from './env';
import { LakeFSError, lakefs } from './lakefs';
import { HttpError } from './http';

// A space is a workspace row, its memberships, and a lakeFS repository (the API still says workspace).

export interface HumanRef {
  id: string;
  name: string;
  email: string;
}

/** A principal name that fits the branch grammar (letters, digits, _ and single -), from the address's local part. */
export function displayName(email: string): string {
  const local = email.split('@')[0] ?? '';
  return local.replace(/[^A-Za-z0-9_]+/g, '-').replace(/^-+|-+$/g, '') || 'admin';
}

/** One human per email: returns the existing account for this address, or creates it. */
export async function findOrCreateHuman(tx: Tx | Sql, args: { name: string; email: string }): Promise<HumanRef> {
  const email = args.email.trim().toLowerCase();
  const [created] = await tx<HumanRef[]>`
    insert into principals (kind, name, email)
    values ('human', ${args.name}, ${email})
    on conflict (lower(email)) where kind = 'human' do nothing
    returning id, name, email`;
  if (created) return created;
  const [existing] = await tx<HumanRef[]>`
    select id, name, email from principals where kind = 'human' and lower(email) = ${email} limit 1`;
  if (!existing) throw new HttpError(409, 'conflict', 'could not create the account; try again');
  return existing;
}

/**
 * Creates a space: the workspace row and the creator's admin membership, committed together, then the lakeFS
 * repository. No transaction is open while lakeFS works. If the repository cannot be made, the two rows are removed
 * again, so no space is left and the caller can retry the same request.
 */
export async function createWorkspace(args: { slug: string; creatorId: string }): Promise<{ workspaceId: string; createdAt: Date }> {
  const sql = db();
  let workspace: { workspaceId: string; createdAt: Date };
  try {
    workspace = await sql.begin(async (tx) => {
      const [ws] = await tx<{ id: string; created_at: Date }[]>`
        insert into workspaces (slug, created_by) values (${args.slug}, ${args.creatorId}) returning id, created_at`;
      await tx`
        insert into memberships (workspace_id, principal_id, role, created_by)
        values (${ws!.id}, ${args.creatorId}, 'admin', ${args.creatorId})`;
      return { workspaceId: ws!.id, createdAt: ws!.created_at };
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'conflict', 'that space name is already taken');
    console.error('[rift] space create failed', err);
    throw new HttpError(502, 'internal', 'could not create the space; try the same request again');
  }

  try {
    // lakeFS repository name equals the slug. No lakeFS branch protection: lakeFS would refuse commits from
    // a human admin too. The API policy (packages/shared/src/policy.ts) decides who may write to main.
    await lakefs.createRepository(args.slug, `s3://${env().RIFT_S3_BUCKET}/${args.slug}/`, 'main');
  } catch (err) {
    await removeSpaceRows(sql, workspace.workspaceId);
    if (err instanceof LakeFSError && err.status === 409) {
      throw new HttpError(409, 'conflict', 'that name is already used in storage; choose another');
    }
    console.error('[rift] space create failed', err);
    throw new HttpError(502, 'internal', 'could not create the space; try the same request again');
  }
  return workspace;
}

/** Removes a space's membership and row after its repository could not be made. A failure here is logged, not thrown. */
async function removeSpaceRows(sql: Sql, workspaceId: string): Promise<void> {
  await sql
    .begin(async (tx) => {
      await tx`delete from memberships where workspace_id = ${workspaceId}`;
      await tx`delete from workspaces where id = ${workspaceId}`;
    })
    .catch((cleanupErr: unknown) => {
      console.error('[rift] could not remove the rows of a failed space create', cleanupErr);
    });
}

/** The spaces this person is a member of, with their role in each, newest first. */
export async function spacesOf(sql: Sql, principalId: string): Promise<{ slug: string; role: Role; created_at: Date }[]> {
  return sql<{ slug: string; role: Role; created_at: Date }[]>`
    select w.slug, m.role, w.created_at
    from memberships m
    join workspaces w on w.id = m.workspace_id
    where m.principal_id = ${principalId}
    order by w.created_at desc`;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';
}
