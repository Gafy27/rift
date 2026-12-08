import { z } from 'zod';

// Limits for `rift mount` (P11.1). Parsed once here, so the API and the mount client read one number each.

export const mountLimits = z
  .object({
    /** Most changes one /changes-since answer may cover. Past it the answer is 410 resync and the client relists. */
    maxChanges: z.number().int().positive().default(10_000),
    /** Most entries in one /changes-since page. */
    pageSize: z.number().int().positive().default(1000),
    /** Most paths a foreign_staged error names. The rest are counted in its message. */
    reportPaths: z.number().int().positive().default(100),
  })
  .refine((l) => l.pageSize <= l.maxChanges, 'a page cannot be larger than maxChanges')
  .parse({});
