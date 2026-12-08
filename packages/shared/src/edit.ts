import { z } from 'zod';

// Server-side partial edit (P2.8). The limits are parsed once here; the API and the CLI read the same values.

export const editLimits = z
  .object({
    /** Most edits one request may name. */
    maxEdits: z.number().int().positive().default(16),
    /** Largest request body. Over it: 413. */
    maxRequestBytes: z.number().int().positive().default(256 * 1024),
    /** Largest file an edit reads or writes. Over it: 413, and nothing is read or written. */
    maxFileBytes: z.number().int().positive().default(4 * 1024 * 1024),
    /** A NUL byte in this many leading bytes marks a file binary. Over it: 415. */
    binaryProbeBytes: z.number().int().positive().default(8 * 1024),
  })
  .parse({});

export interface TextEdit {
  old: string;
  new: string;
}

export type EditOutcome = { ok: true; bytes: Buffer } | { ok: false; index: number; count: number };

/** The 409 message for edit `index` (0-based). It never includes the text of `old`, `new`, or the file. */
export function editConflictMessage(index: number, count: number): string {
  return count === 0 ? `edits[${index}] matched nothing` : `edits[${index}] matched ${count} times`;
}

/** Reads the edit index back out of a 409 message. The CLI uses it to name the --old flag. */
export const EDIT_CONFLICT_INDEX = /^edits\[(\d+)\]/;

/** Every offset where `needle` starts in `hay`, overlapping matches included. An empty needle matches nothing. */
function offsetsOf(hay: Buffer, needle: Buffer): number[] {
  if (needle.length === 0) return [];
  const found: number[] = [];
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + 1)) found.push(at);
  return found;
}

/**
 * Applies the edits in order, each to the result of the one before. Each `old` must match exactly once, byte for
 * byte. The first edit that does not match stops the run and nothing is returned. Bytes outside the replaced span
 * are copied as they are, so BOMs, CRLF and non-UTF-8 bytes survive.
 */
export function applyEdits(file: Uint8Array, edits: readonly TextEdit[]): EditOutcome {
  let current = Buffer.from(file);
  for (const [index, edit] of edits.entries()) {
    const old = Buffer.from(edit.old, 'utf8');
    const starts = offsetsOf(current, old);
    const [at] = starts;
    if (at === undefined || starts.length > 1) return { ok: false, index, count: starts.length };
    current = Buffer.concat([current.subarray(0, at), Buffer.from(edit.new, 'utf8'), current.subarray(at + old.length)]);
  }
  return { ok: true, bytes: current };
}

/** True when a NUL byte appears in the first `probe` bytes. Such a file is never edited or searched as text. */
export function looksBinary(bytes: Uint8Array, probe: number): boolean {
  return bytes.subarray(0, probe).includes(0);
}
