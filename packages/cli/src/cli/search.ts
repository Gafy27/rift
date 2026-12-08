import { branchName, dirPrefix, globPattern, grepRequest, type GrepEvent, type GrepMatch, type GrepSummary } from '@rift/shared';
import { z } from 'zod';
import { RiftApiError, type RiftClient } from '../client';
import { argv, args1, context, EXIT_USAGE, fail, issueLine, parseRefPath, show, usage } from './context';

const GREP = 'usage: rift grep [-iFl] [-m N] [--glob G] [--json] [--resume COMMIT:PATH [--line N]] PATTERN [REF:][PATH]';

const EXIT_MATCH = 0;
const EXIT_NO_MATCH = 1;

/**
 * A `--resume` value, COMMIT:PATH, as a stopped grep printed it. A commit id has no colon; a path may. The line is
 * `--line`, so the value has two fields and not three. The request schema checks the commit and the path.
 */
export const resumeFlag = z
  .string()
  .regex(/^[^:]+:.+$/, 'use --resume COMMIT:PATH, as a stopped grep printed it')
  .transform((text) => {
    const at = text.indexOf(':');
    return { commit: text.slice(0, at), path: text.slice(at + 1) };
  });

/**
 * grep(1) codes with one change (P2.15 D1): a budget stop is 2 even when hits were printed, so a script cannot read a
 * partial run as complete. Reaching -m is not a stop and stays 0. An error is also 2, from grep() below.
 */
export function grepExitCode(summary: Pick<GrepSummary, 'truncated' | 'matches'>): number {
  if (summary.truncated) return EXIT_USAGE;
  return summary.matches > 0 ? EXIT_MATCH : EXIT_NO_MATCH;
}

/** rift find [REF:][PATH] [--glob G] [--json]: one path per line under PATH. A glob keeps the names that match. */
export async function find(args: string[]): Promise<number> {
  const { glob, json, _: [spec = ''] } = argv(args, {
    glob: globPattern.optional(),
    json: z.boolean().default(false),
    _: z.array(z.string()),
  });
  const ctx = await context();
  const { ref, path } = parseRefPath(spec, ctx.branch, 'dir');
  const entries = await ctx.client.tree(ref, dirPrefix(path), true, glob);
  for (const e of entries) {
    if (e.type !== 'object') continue;
    show(json, e, e.path);
  }
  return 0;
}

/** The text line for one hit: path:line:text, or the path alone with -l. */
export function renderHit(hit: GrepMatch, filesOnly: boolean): string {
  return filesOnly ? hit.path : `${hit.path}:${hit.line}:${hit.text}`;
}

/**
 * rift grep [-iFl] [-m N] [--glob G] [--resume C:P] [--json] PATTERN REF[:PATH]. Exit codes: see grepExitCode. A
 * pattern error or any other error prints nothing on stdout and exits 2.
 */
export async function grep(args: string[]): Promise<number> {
  try {
    return await runGrep(args);
  } catch (err) {
    const message = err instanceof z.ZodError ? issueLine(err) : (err as Error).message;
    console.error(`rift: ${message}`);
    return EXIT_USAGE;
  }
}

/**
 * grep reads the latest commit of a branch, so uncommitted files are not searched. Names their count on stderr, for text
 * and JSON alike. A ref that is not a branch name is not asked about. A 404 means the ref is a commit id, which can
 * match the branch grammar; that is ignored and the search runs. Any other error is the caller's to report.
 */
async function warnUncommitted(client: RiftClient, ref: string): Promise<void> {
  if (!branchName.safeParse(ref).success) return;
  let changes;
  try {
    changes = await client.changes(ref);
  } catch (err) {
    if (err instanceof RiftApiError && err.status === 404) return;
    throw err;
  }
  if (changes.length > 0) console.error(`rift: ${changes.length} uncommitted file(s) not searched`);
}

async function runGrep(args: string[]): Promise<number> {
  const { i, l, F, m, glob, json, resume, line, _: [pattern, spec = ''] } = argv(args, {
    i: z.boolean().default(false),
    // Accepted for grep compatibility. Line numbers are always in the output.
    n: z.boolean().default(false),
    l: z.boolean().default(false),
    F: z.boolean().default(false),
    m: z.coerce.number().int().positive().optional(),
    glob: globPattern.optional(),
    json: z.boolean().default(false),
    resume: z.string().optional(),
    line: z.coerce.number().int().nonnegative().optional(),
    _: args1(GREP),
  });
  if (line !== undefined && resume === undefined) usage('--line goes with --resume COMMIT:PATH');
  const ctx = await context();
  const { ref, path } = parseRefPath(spec, ctx.branch, 'dir');
  await warnUncommitted(ctx.client, ref);
  const events = ctx.client.grep(
    grepRequest.parse({
      ref,
      pattern,
      path: dirPrefix(path),
      glob,
      resume: resume === undefined ? undefined : { ...resumeFlag.parse(resume), line: line ?? 0 },
      flags: { ignore_case: i, fixed: F, files_only: l, max_count: m },
    }),
  );

  let summary: Extract<GrepEvent, { type: 'summary' }> | undefined;
  for await (const event of events) {
    if (event.type === 'summary') {
      summary = event;
      if (json) console.log(JSON.stringify(event));
      continue;
    }
    show(json, event, renderHit(event, l));
  }
  if (!summary) fail('the search stopped before its summary; the results are incomplete');
  if (!json) {
    if (summary.files_skipped > 0) console.error(`rift: skipped ${summary.files_skipped} file(s) (binary or over the size limit)`);
    if (summary.resume) {
      const { commit, path: from, line: at } = summary.resume;
      const lineFlag = at > 0 ? ` --line ${at}` : '';
      console.error(`rift: stopped early (${summary.truncated_reason} budget); the results are partial. Continue with --resume ${commit}:${from}${lineFlag}`);
    }
  }
  return grepExitCode(summary);
}
