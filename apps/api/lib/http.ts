import type { ZodType } from 'zod';
import { type ErrorBody, type ErrorCode } from '@rift/shared';

export interface HttpErrorDetail {
  conflicts?: string[];
  deletes?: string[];
  staged?: string[];
}

/** An error that maps directly to a JSON `{code, message}` response. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  /** Merge detail: paths that conflict, or paths a merge would delete. Commit detail: the staged paths that were not expected. */
  readonly detail: HttpErrorDetail;

  constructor(status: number, code: ErrorCode, message: string, detail: HttpErrorDetail = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export const unauthorized = (msg = 'missing or invalid API key') => new HttpError(401, 'unauthorized', msg);
export const forbidden = (msg: string) => new HttpError(403, 'forbidden', msg);
export const notFound = (msg: string) => new HttpError(404, 'not_found', msg);
export const badRequest = (msg: string) => new HttpError(400, 'bad_request', msg);
/** The access token is past its lifetime. The client refreshes it once and retries (see the CLI's credential). */
export const tokenExpired = () => new HttpError(401, 'token_expired', 'access token expired');

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

export function errorResponse(err: HttpError): Response {
  const body: ErrorBody = { code: err.code, message: err.message };
  if (err.detail.conflicts) body.conflicts = err.detail.conflicts;
  if (err.detail.deletes) body.deletes = err.detail.deletes;
  if (err.detail.staged) body.staged = err.detail.staged;
  return json(body, err.status);
}

/**
 * Streams one JSON object per line (NDJSON). `settle` runs once: with no argument after the last line, with the
 * error if the stream fails, or with no argument when the client goes away.
 */
export function ndjsonResponse(events: AsyncIterable<unknown>, settle: (error?: unknown) => void): Response {
  const it = events[Symbol.asyncIterator]();
  const encoder = new TextEncoder();
  let settled = false;
  const finish = (error?: unknown) => {
    if (settled) return;
    settled = true;
    settle(error);
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await it.next();
        if (next.done) {
          controller.close();
          finish();
        } else {
          controller.enqueue(encoder.encode(`${JSON.stringify(next.value)}\n`));
        }
      } catch (err) {
        controller.error(err);
        finish(err);
      }
    },
    async cancel() {
      await it.return?.(undefined);
      finish();
    },
  });
  return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' } });
}

/**
 * Parses a JSON body with a zod schema. Bad JSON or bad fields become a 400 with the first problem. A body over
 * `maxBytes` is a 413.
 */
export async function parseBody<T>(req: Request, schema: ZodType<T>, maxBytes = Infinity): Promise<T> {
  const text = await req.text();
  if (Buffer.byteLength(text) > maxBytes) {
    throw new HttpError(413, 'payload_too_large', `request body is larger than ${maxBytes} bytes`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw badRequest('request body must be JSON');
  }
  return parseWith(schema, raw);
}

/** Parses URL query parameters with a zod schema. */
export function parseQuery<T>(req: Request, schema: ZodType<T>): T {
  const params = Object.fromEntries(new URL(req.url).searchParams.entries());
  return parseWith(schema, params);
}

export function parseWith<T>(schema: ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const where = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
  throw badRequest(`${where}${issue?.message ?? 'invalid request'}`);
}
