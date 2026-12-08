import { z } from 'zod';

// Batched transfer (P2.7). The limits are parsed once here; the API and the CLI read the same values, so
// neither side keeps its own copy of a number.

export const transferLimits = z
  .object({
    /** Most paths one batch request may name. More is a 400, and nothing is signed or linked. */
    maxPaths: z.number().int().positive().default(1000),
    /** Paths the CLI sends in one batch request. */
    chunk: z.number().int().positive().default(128),
    /** S3 transfers (GET or PUT) the CLI keeps in flight at once. */
    transfers: z.number().int().positive().default(16),
    /** lakeFS calls (stat, staging, link) one API request keeps in flight at once. */
    lakefsCalls: z.number().int().positive().default(8),
  })
  .refine((l) => l.chunk <= l.maxPaths, 'a chunk cannot be larger than maxPaths')
  .parse({});

// Small files travel in the JSON body (P2.12). One limit set for the API and the CLI.

export const inlineLimits = z
  .object({
    /** Largest file `rift put` sends inline, and the largest /put content. Bigger files take upload-url, S3, link. */
    putMaxBytes: z.number().int().positive().default(1024 * 1024),
    /** Largest /put request body: the base64 of putMaxBytes, plus the JSON around it. Over it: 413, before parsing. */
    putMaxRequestBytes: z.number().int().positive().default(1536 * 1024),
    /** Largest object `rift cat` gets inline. Bigger objects get a presigned URL. */
    catMaxBytes: z.number().int().positive().default(64 * 1024),
  })
  .refine((l) => l.putMaxRequestBytes >= Math.ceil(l.putMaxBytes / 3) * 4, 'putMaxRequestBytes must fit putMaxBytes as base64')
  .parse({});

/** Runs `fn` over `items`, at most `width` at a time. Results keep the order of `items`. The first failure stops new work. */
export async function mapLimit<T, R>(
  items: readonly T[],
  width: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let stopped = false;
  const worker = async (): Promise<void> => {
    while (!stopped && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i] as T);
      } catch (err) {
        stopped = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  return out;
}

/** Splits `items` into consecutive groups of at most `size`. */
export function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
