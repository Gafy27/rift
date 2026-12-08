// Bundles the CLI into one Node file for the installer, and writes its SHA-256 next to it.
// Output goes to apps/api/public/cli/, so the API serves it at /cli/rift.mjs.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', '..', '..', 'apps', 'api', 'public', 'cli');
const outFile = join(outDir, 'rift.mjs');
mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [join(here, '..', 'src', 'main.ts')],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  legalComments: 'none',
  // Pin the commit into the bundle so `rift --version` cannot drift from the API that served it.
  // Unset (local build): the expression stays and reads the environment at run time, which buildCommit defaults.
  define: process.env.RIFT_BUILD_COMMIT ? { 'process.env.RIFT_BUILD_COMMIT': JSON.stringify(process.env.RIFT_BUILD_COMMIT) } : {},
  logLevel: 'warning',
});
chmodSync(outFile, 0o755);

const sum = createHash('sha256').update(readFileSync(outFile)).digest('hex');
writeFileSync(join(outDir, 'rift.mjs.sha256'), `${sum}  rift.mjs\n`);
console.log(`built ${outFile} (sha256 ${sum.slice(0, 12)}…)`);
