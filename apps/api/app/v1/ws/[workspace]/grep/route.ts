import { type GrepEvent, dirPrefix, grepRequest } from '@rift/shared';
import { env } from '@/lib/env';
import { compilePattern, PatternError, runGrep } from '@/lib/grep';
import { lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { badRequest, ndjsonResponse, notFound, parseBody } from '@/lib/http';

// Searches file text at one snapshot and streams the hits as NDJSON (P2.6 D3). The ref is resolved to a commit
// first, so one run reads one snapshot. Bytes come from S3 through presigned reads; the budgets are in env.ts.
export const POST = workspaceRoute(async (ctx, req) => {
  const body = await parseBody(req, grepRequest);
  ctx.require('grep', { branch: body.ref });
  const { pattern, flags } = body;
  const cfg = env();

  let re;
  try {
    re = compilePattern(pattern, { ignoreCase: flags.ignore_case, fixed: flags.fixed });
  } catch (err) {
    if (err instanceof PatternError) throw badRequest(`pattern: ${err.message}`);
    throw err;
  }

  // A resume cursor pins the snapshot the stopped run scanned (P2.15 D2). Fails with 404 before the stream opens, so a
  // bad ref is an error response and not a broken stream.
  const at = body.resume?.commit ?? body.ref;
  const [head] = await lakefs.log(ctx.repo, at, 1);
  if (!head) throw notFound(`no ref ${at}`);
  // The pattern itself is never audited (P2.6 D6). Its length and the flags are enough to tell runs apart.
  ctx.note({ pattern_length: pattern.length, flags, commit_id: head.id });

  const prefix = dirPrefix(body.path);
  const events = runGrep({
    commit: head.id,
    resume: body.resume,
    files: lakefs.listFiles(ctx.repo, head.id, prefix, body.resume?.path),
    read: (path) => lakefs.readObject(ctx.repo, head.id, path, cfg.RIFT_GREP_FILE_BYTES),
    re,
    options: { prefix, glob: body.glob, filesOnly: flags.files_only, maxCount: flags.max_count },
    budgets: {
      scanBytes: cfg.RIFT_GREP_SCAN_BYTES,
      fileBytes: cfg.RIFT_GREP_FILE_BYTES,
      maxMatches: cfg.RIFT_GREP_MAX_MATCHES,
      timeoutMs: cfg.RIFT_GREP_TIMEOUT_MS,
      binaryProbeBytes: cfg.RIFT_GREP_BINARY_PROBE_BYTES,
    },
  });

  let settle!: (error?: unknown) => void;
  ctx.holdAudit(
    new Promise<void>((resolve, reject) => {
      settle = (error) => (error === undefined ? resolve() : reject(error));
    }),
  );
  return ndjsonResponse(recordSummary(events, ctx), settle);
});

/** Copies the summary's counts into the audit row as the events pass. Only counts, never text or the pattern. */
async function* recordSummary(
  events: AsyncIterable<GrepEvent>,
  ctx: { note(detail: Record<string, unknown>): void },
): AsyncGenerator<GrepEvent> {
  for await (const event of events) {
    if (event.type === 'summary') {
      ctx.note({ files_scanned: event.files_scanned, files_skipped: event.files_skipped, matches: event.matches, truncated_reason: event.truncated_reason });
    }
    yield event;
  }
}
