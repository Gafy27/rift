import { after } from 'next/server';
import { type Action, type Actor, type Target, authorize, isWellFormedKey } from '@rift/shared';
import { type AccountSession, type Session, authenticate, authenticateAccount, bearerToken } from './auth';
import { db, type Sql } from './db';
import { LakeFSError } from './lakefs';
import { HttpError, errorResponse, forbidden, unauthorized } from './http';
import { runTimed, timed, withServerTiming } from './timing';

/** Everything a workspace route handler may use. */
export interface RouteContext {
  session: Session;
  actor: Actor;
  workspace: { id: string; slug: string };
  /** lakeFS repository name equals the workspace slug. */
  repo: string;
  params: Record<string, string>;
  sql: Sql;
  /** Throws 403 unless the actor may do `action` on `target`. Records the target for the audit row. */
  require(action: Action, target?: Target & { label?: string }): void;
  /** Extra detail for the audit row. Never put secrets here. */
  note(detail: Record<string, unknown>): void;
  /**
   * Writes the audit row when `done` settles, not when the handler returns. For a streamed response, whose work
   * goes on after the handler has returned. A rejection is audited as an error.
   */
  holdAudit(done: Promise<void>): void;
}

export type WorkspaceHandler = (ctx: RouteContext, req: Request) => Promise<Response>;

interface AuditState {
  target: string | null;
  detail: Record<string, unknown>;
}

/**
 * Wraps one workspace route. Every request, including denied and failed ones, writes one audit_log row.
 * Order: authenticate the token for the requested space (its membership or key decides), run the handler (which
 * calls require()).
 */
export function workspaceRoute(handler: WorkspaceHandler) {
  return async (req: Request, segment: { params: Promise<Record<string, string>> }): Promise<Response> => {
    const params = await segment.params;
    const slug = params.workspace ?? '';
    const audit: AuditState = { target: null, detail: { method: req.method, path: new URL(req.url).pathname } };
    let session: Session | null = null;
    let workspaceId: string | null = null;
    let actionName = 'unknown';
    const hold: { done?: Promise<void> } = {};

    // Server-Timing (P2.3 D3): auth = token and membership lookup, lakefs = calls inside lakefs.ts, audit = the row.
    const { result, totals } = await runTimed(async () => {
      try {
        session = await timed('auth', () => authenticate(req, slug));
        workspaceId = session.workspaceId;

        const actor: Actor = {
          principalId: session.principalId,
          kind: session.principalKind,
          name: session.principalName,
          role: session.role,
        };
        const sql = db();
        const ctx: RouteContext = {
          session,
          actor,
          workspace: { id: session.workspaceId, slug: session.workspaceSlug },
          repo: slug,
          params,
          sql,
          require(action, target = {}) {
            actionName = action;
            const decision = authorize(actor, action, target);
            if (target.label) audit.target = target.label;
            else if (target.branch) audit.target = target.branch;
            if (!decision.allowed) throw forbidden(decision.reason);
          },
          note(detail) {
            Object.assign(audit.detail, detail);
          },
          holdAudit(done) {
            hold.done = done;
          },
        };

        const response = await handler(ctx, req);
        audit.detail.status = response.status;
        if (hold.done) {
          hold.done.then(
            () => writeAudit({ session, workspaceId, action: actionName, audit, result: 'ok' }),
            () => {
              audit.detail.error = 'internal';
              return writeAudit({ session, workspaceId, action: actionName, audit, result: 'error' });
            },
          );
        } else {
          after(() => writeAudit({ session, workspaceId, action: actionName, audit, result: 'ok' }));
        }
        return response;
      } catch (err) {
        const httpErr = toHttpError(err);
        audit.detail.status = httpErr.status;
        audit.detail.error = httpErr.status >= 500 ? 'internal' : httpErr.message;
        const result = httpErr.status === 401 || httpErr.status === 403 ? 'denied' : 'error';
        after(() => writeAudit({ session, workspaceId, action: actionName, audit, result }));
        if (httpErr.status >= 500) console.error('[rift]', err);
        return errorResponse(httpErr);
      }
    });
    return withServerTiming(result, totals);
  };
}

/** What an account route may use. There is no agent key here, so the space (if any) is named by the route. */
export interface AccountRouteContext {
  account: AccountSession;
  sql: Sql;
  params: Record<string, string>;
  /** Records the space the route acted on, so its audit row carries workspace_id. */
  setWorkspace(ws: { id: string; slug: string }): void;
  note(detail: Record<string, unknown>): void;
}

export type AccountHandler = (ctx: AccountRouteContext, req: Request) => Promise<Response>;

/** Wraps one account route (/v1/account, /v1/spaces). Accepts account keys only; every request writes an audit row. */
export function accountRoute(handler: AccountHandler) {
  return async (req: Request, segment?: { params: Promise<Record<string, string>> }): Promise<Response> => {
    const params = segment ? await segment.params : {};
    const audit: AuditState = { target: null, detail: { method: req.method, path: new URL(req.url).pathname } };
    const action = `${req.method} ${new URL(req.url).pathname}`;
    let account: AccountSession | null = null;
    let workspaceId: string | null = null;
    try {
      account = await authenticateAccount(req);
      const ctx: AccountRouteContext = {
        account,
        sql: db(),
        params,
        setWorkspace(ws) {
          workspaceId = ws.id;
          audit.target = ws.slug;
        },
        note(detail) {
          Object.assign(audit.detail, detail);
        },
      };
      const response = await handler(ctx, req);
      audit.detail.status = response.status;
      await writeAudit({ session: account, workspaceId, action, audit, result: 'ok' });
      return response;
    } catch (err) {
      const httpErr = toHttpError(err);
      audit.detail.status = httpErr.status;
      audit.detail.error = httpErr.status >= 500 ? 'internal' : httpErr.message;
      const result = httpErr.status === 401 || httpErr.status === 403 ? 'denied' : 'error';
      await writeAudit({ session: account, workspaceId, action, audit, result });
      if (httpErr.status >= 500) console.error('[rift]', err);
      return errorResponse(httpErr);
    }
  };
}

/** What a route that takes an agent key (rk_) may use. The handler checks the key, then names who it belongs to. */
export interface KeyRouteContext {
  /** The bearer token as sent. Only rk_ is accepted; the wrapper checks that before the handler runs. */
  token: string;
  sql: Sql;
  params: Record<string, string>;
  /** Records whose key this was, for the audit row. Call it once the key is known. A key belongs to the agent, not to a space. */
  signedIn(who: { principalId: string; keyId: string }): void;
  note(detail: Record<string, unknown>): void;
}

export type KeyHandler = (ctx: KeyRouteContext, req: Request) => Promise<Response>;

/** Wraps one route that takes an agent key: POST /v1/agent/session, /v1/agent/rotate and /v1/agent/renew. Every request writes an audit row. */
export function keyRoute(handler: KeyHandler) {
  return async (req: Request, segment?: { params: Promise<Record<string, string>> }): Promise<Response> => {
    const params = segment ? await segment.params : {};
    const audit: AuditState = { target: null, detail: { method: req.method, path: new URL(req.url).pathname } };
    const action = `${req.method} ${new URL(req.url).pathname}`;
    let signed: { principalId: string; keyId: string } | null = null;
    try {
      const token = bearerToken(req);
      if (!isWellFormedKey(token)) throw unauthorized('this route takes an agent key (rk_)');
      const response = await handler(
        {
          token,
          sql: db(),
          params,
          signedIn(who) {
            signed = { principalId: who.principalId, keyId: who.keyId };
          },
          note(detail) {
            Object.assign(audit.detail, detail);
          },
        },
        req,
      );
      audit.detail.status = response.status;
      await writeAudit({ session: signed, workspaceId: null, action, audit, result: 'ok' });
      return response;
    } catch (err) {
      const httpErr = toHttpError(err);
      audit.detail.status = httpErr.status;
      audit.detail.error = httpErr.status >= 500 ? 'internal' : httpErr.message;
      const result = httpErr.status === 401 || httpErr.status === 403 ? 'denied' : 'error';
      await writeAudit({ session: signed, workspaceId: null, action, audit, result });
      if (httpErr.status >= 500) console.error('[rift]', err);
      return errorResponse(httpErr);
    }
  };
}

/** Writes an audit row. A failure here is logged but never hides the real response. */
export async function writeAudit(args: {
  session: { principalId: string; keyId: string } | null;
  workspaceId: string | null;
  action: string;
  audit: AuditState;
  result: 'ok' | 'denied' | 'error';
}): Promise<void> {
  try {
    await timed('audit', () => db()`
      insert into audit_log (principal_id, key_id, workspace_id, action, target, result, detail)
      values (
        ${args.session?.principalId ?? null},
        ${args.session?.keyId ?? null},
        ${args.workspaceId},
        ${args.action},
        ${args.audit.target},
        ${args.result},
        ${db().json(args.audit.detail as Parameters<Sql['json']>[0])}
      )`);
  } catch (err) {
    console.error('[rift] failed to write audit row', err);
  }
}

/** Maps any thrown value to an HTTP error. Storage details never reach the client. */
export function toHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  if (err instanceof LakeFSError) {
    switch (err.status) {
      case 400:
        return new HttpError(400, 'bad_request', err.message);
      case 403:
        return new HttpError(403, 'forbidden', err.message);
      case 404:
        return new HttpError(404, 'not_found', err.message);
      case 409:
        return new HttpError(409, 'conflict', err.message);
      case 412:
        return new HttpError(412, 'precondition_failed', err.message);
      default:
        console.error(`[rift] lakeFS answered ${err.status}: ${err.message}`);
        return new HttpError(502, 'internal', 'storage backend error');
    }
  }
  return new HttpError(500, 'internal', 'internal error');
}
