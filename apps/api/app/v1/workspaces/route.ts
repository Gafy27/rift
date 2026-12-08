import { timingSafeEqual } from 'node:crypto';
import { createWorkspaceRequest, type CreateWorkspaceResponse } from '@rift/shared';
import { env } from '@/lib/env';
import { db } from '@/lib/db';
import { errorResponse, json, parseBody, unauthorized, HttpError } from '@/lib/http';
import { toHttpError, writeAudit } from '@/lib/guard';
import { createWorkspace, findOrCreateHuman } from '@/lib/workspaces';

/**
 * Operator bootstrap: creates a space and its admin member, gated by RIFT_BOOTSTRAP_SECRET (not a user key).
 * Unset means every request is refused. The admin's account is reused if the email already has one. The admin signs
 * in with rift login; no key is made.
 */
export async function POST(req: Request): Promise<Response> {
  const audit = { target: null as string | null, detail: { method: 'POST', path: '/v1/workspaces' } as Record<string, unknown> };
  let workspaceId: string | null = null;
  try {
    const expected = env().RIFT_BOOTSTRAP_SECRET ?? '';
    const provided = req.headers.get('x-rift-bootstrap-secret') ?? '';
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (expected === '' || a.length !== b.length || !timingSafeEqual(a, b)) {
      throw unauthorized('bootstrap secret required');
    }

    const body = await parseBody(req, createWorkspaceRequest);
    audit.target = body.slug;
    const admin = await db().begin((tx) => findOrCreateHuman(tx, { name: body.admin_name, email: body.admin_email }));
    const created = await createWorkspace({ slug: body.slug, creatorId: admin.id });
    workspaceId = created.workspaceId;

    const response: CreateWorkspaceResponse = {
      workspace: body.slug,
      default_branch: 'main',
      admin: { id: admin.id, name: admin.name, email: admin.email, kind: 'human' },
    };
    await writeAudit({ session: null, workspaceId, action: 'workspace_create', audit: { ...audit, detail: { ...audit.detail, status: 201 } }, result: 'ok' });
    return json(response, 201);
  } catch (err) {
    const httpErr = err instanceof HttpError ? err : toHttpError(err);
    if (httpErr.status >= 500) console.error('[rift] bootstrap failed', err);
    await writeAudit({
      session: null,
      workspaceId,
      action: 'workspace_create',
      audit: { ...audit, detail: { ...audit.detail, status: httpErr.status } },
      result: httpErr.status === 401 ? 'denied' : 'error',
    });
    return errorResponse(httpErr);
  }
}
