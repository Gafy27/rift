import RE2 from 're2';
import { type GrepMatch, type GrepSummary, looksBinary, mapLimit, transferLimits } from '@rift/shared';
import { nameMatches } from './glob';

// The search core for POST /grep (P2.6 D2, D4, D5; the resume cursor of P2.15 D2). Pure: the file list and the reader
// are passed in, so the budgets, skip rules and cursor are tested without lakeFS or S3.

export interface GrepBudgets {
  scanBytes: number;
  fileBytes: number;
  maxMatches: number;
  timeoutMs: number;
  binaryProbeBytes: number;
}

export interface GrepOptions {
  /** The directory searched, in dirPrefix form ("" for the whole branch, else "src/"). */
  prefix: string;
  glob?: string;
  filesOnly: boolean;
  maxCount?: number;
}

export interface FileEntry {
  path: string;
  size: number;
}

export type Truncation = NonNullable<GrepSummary['truncated_reason']>;

/** A pattern the engine refuses. Its message never echoes the pattern, so it is safe in the audit row. */
export class PatternError extends Error {}

/**
 * Compiles the pattern with RE2, which runs in linear time. Backreferences and lookaround are refused, and the
 * message names the construct. RE2's own message can echo the whole pattern, so only the construct is passed on.
 */
export function compilePattern(pattern: string, opts: { ignoreCase: boolean; fixed: boolean }): RE2 {
  const source = opts.fixed ? pattern.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&') : pattern;
  try {
    return new RE2(source, opts.ignoreCase ? 'i' : undefined);
  } catch (err) {
    const construct = /invalid (?:perl operator|escape sequence): (\S{1,8})/.exec((err as Error).message)?.[1];
    throw new PatternError(
      construct ? `RE2 does not support ${construct} (no backreferences or lookaround)` : 'pattern is not valid RE2 syntax',
    );
  }
}

/**
 * lakeFS lists strictly after a path, so a listing that includes `from` starts just below it. Dropping the last
 * character gives a string below `from`; the paths between that and `from` are removed with atOrAfter.
 */
export function listAfter(from: string): string | undefined {
  const below = [...from].slice(0, -1).join('');
  return below === '' ? undefined : below;
}

/** Whether `path` is at or after `from` in lakeFS order, which sorts paths by their UTF-8 bytes. */
export function atOrAfter(path: string, from: string): boolean {
  return Buffer.compare(Buffer.from(path), Buffer.from(from)) >= 0;
}

/** Lines of a file, as grep counts them: a final newline does not start an extra line. Invalid UTF-8 is replaced. */
function linesOf(bytes: Uint8Array): string[] {
  const parts = new TextDecoder().decode(bytes).split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/** Where a stopped run ended: the file to read next, and how many of its lines are done (P2.15 D2). */
export interface Cursor {
  path: string;
  line: number;
}

/** A file of the batch being built, in path order. Only the files that are read have their bytes fetched. */
type Planned = { path: string; read: false } | { path: string; read: true };

/**
 * Scans the files in path order and yields each hit, then one summary. A file over the per-file budget, or one that is
 * binary, is skipped and counted, never partly read. A budget that runs out stops the scan: the summary says which one,
 * and `resume` names the snapshot and where it stopped. `resume` in the input starts a call at that cursor.
 *
 * The files are read a batch at a time, up to lakeFS calls at once, and each batch is matched in path order before the
 * next one is chosen. The skip rules and budgets decide which files are read, exactly as a file-by-file scan would.
 */
export async function* runGrep(input: {
  /** The snapshot the files were listed from. Echoed in `resume`. */
  commit: string;
  files: AsyncIterable<FileEntry>;
  /** The cursor of the call before, if this call continues it. Lines of `path` before `line` are not searched again. */
  resume?: Cursor;
  /** Returns the object's bytes, or null when it is larger than the per-file budget. */
  read: (path: string) => Promise<Uint8Array | null>;
  re: RE2;
  options: GrepOptions;
  budgets: GrepBudgets;
  /** Milliseconds, monotonic. Injected so the time budget can be tested. */
  now?: () => number;
}): AsyncGenerator<GrepMatch | GrepSummary> {
  const { commit, files, resume, read, re, options, budgets } = input;
  const now = input.now ?? (() => performance.now());
  const started = now();
  // Reads in flight at once, and the most files in one batch.
  const width = transferLimits.lakefsCalls;
  const skipped: GrepSummary['skipped'] = [];
  let bytesRead = 0;
  let filesScanned = 0;
  let matches = 0;
  // The budget that stopped the scan, and where: the file to read next and its lines done. A stop between files has
  // line 0. A stop inside a file has the index of the line that was not searched.
  let stop: (Cursor & { reason: Truncation }) | null = null;
  const listing = files[Symbol.asyncIterator]();

  try {
    batches: for (;;) {
      // Choose the batch. Glob, the time budget, the per-file size check and the byte budget decide file by file, in
      // path order, as they do without batching. `planned` is the bytes of this call so far, with the listed size of
      // each file already chosen for this batch, so a file the sequential scan would not read is not read here.
      const batch: Planned[] = [];
      let planned = bytesRead;
      let reads = 0;
      let exhausted = false;
      let chosenStop: (Cursor & { reason: Truncation }) | null = null;
      while (reads < width) {
        const next = await listing.next();
        if (next.done) {
          exhausted = true;
          break;
        }
        const file = next.value;
        if (options.glob !== undefined && !nameMatches(options.glob, file.path, options.prefix)) continue;
        if (now() - started > budgets.timeoutMs) {
          chosenStop = { reason: 'time', path: file.path, line: 0 };
          break;
        }
        if (file.size > budgets.fileBytes) {
          batch.push({ path: file.path, read: false });
          continue;
        }
        // Checked only once a file has been read, so a call always makes progress, even with a byte budget below one file.
        if (planned > 0 && planned + file.size > budgets.scanBytes) {
          chosenStop = { reason: 'bytes', path: file.path, line: 0 };
          break;
        }
        batch.push({ path: file.path, read: true });
        planned += file.size;
        reads++;
      }

      // Fetch the batch's bodies, at most `width` at a time. mapLimit keeps the order of its input.
      const toRead = batch.filter((p): p is Extract<Planned, { read: true }> => p.read);
      const fetched = await mapLimit(toRead, width, (p) => read(p.path));
      const bodies = new Map<Planned, Uint8Array | null>(toRead.map((p, i) => [p, fetched[i] ?? null]));

      // Match the batch in path order. A stop ends the call here: the bodies after it are not scanned.
      for (const item of batch) {
        if (now() - started > budgets.timeoutMs) {
          stop = { reason: 'time', path: item.path, line: 0 };
          break batches;
        }
        if (!item.read) {
          skipped.push({ path: item.path, reason: 'too_large' });
          continue;
        }
        const bytes = bodies.get(item) ?? null;
        if (bytes === null) {
          skipped.push({ path: item.path, reason: 'too_large' });
          continue;
        }
        bytesRead += bytes.byteLength;
        if (looksBinary(bytes, budgets.binaryProbeBytes)) {
          skipped.push({ path: item.path, reason: 'binary' });
          continue;
        }
        filesScanned++;

        // Only the file the previous call stopped in has lines already done.
        const done = resume?.path === item.path ? resume.line : 0;
        for (const [index, text] of linesOf(bytes).entries()) {
          if (index < done) continue;
          if (now() - started > budgets.timeoutMs) {
            stop = { reason: 'time', path: item.path, line: index };
            break batches;
          }
          if (!re.test(text)) continue;
          // Checked when a further hit is found, so exactly `limit` hits with no more is not truncated.
          if (options.maxCount !== undefined && matches >= options.maxCount) break batches;
          if (matches >= budgets.maxMatches) {
            // This line's hit did not fit, so it is not done: the next call returns it.
            stop = { reason: 'matches', path: item.path, line: index };
            break batches;
          }
          matches++;
          yield options.filesOnly ? { type: 'match', path: item.path } : { type: 'match', path: item.path, line: index + 1, text };
          if (options.filesOnly) break;
        }
      }

      // The batch is matched and the scan did not stop inside it. A budget that ended the choice of batch stops here,
      // after the files before it.
      if (chosenStop !== null) {
        stop = chosenStop;
        break;
      }
      if (exhausted) break;
    }
  } finally {
    await listing.return?.();
  }

  yield {
    type: 'summary',
    files_scanned: filesScanned,
    files_skipped: skipped.length,
    skipped,
    matches,
    truncated: stop !== null,
    truncated_reason: stop?.reason ?? null,
    resume: stop ? { commit, path: stop.path, line: stop.line } : undefined,
  };
}
