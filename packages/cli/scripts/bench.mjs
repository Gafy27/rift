#!/usr/bin/env node
// P2.3 D3: times `ls`, `cat`, `push` and `clone` through the built CLI against a running Rift API, then probes the
// API for its Server-Timing breakdown. Nothing is read from ~/.config/rift: the CLI runs with an empty config dir.
//
//   npm run build -w @rift/cli
//   RIFT_API_URL=http://localhost:3100 RIFT_INSECURE=1 RIFT_SPACE=<workspace> RIFT_KEY=rk_... \
//     node packages/cli/scripts/bench.mjs --label baseline --out bench-baseline.json
// RIFT_INSECURE=1 is needed only for a local http API; it is passed through to the CLI.
//
// Creates two branches, bench-p23-<id>-small and -large, from the base branch (main). They are kept unless --cleanup.

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

// --- configuration (zod; no literals scattered through the script) --------------

const Env = z.object({
  RIFT_API_URL: z.url(),
  RIFT_SPACE: z.string().min(1),
  RIFT_KEY: z.string().startsWith('rk_', 'RIFT_KEY must be a space key (rk_...)'),
});

const Params = z.object({
  /** Runs per command. Run 1 is the cold one; the rest are warm. */
  runs: z.coerce.number().int().min(2).default(10),
  /** The reference space: 86 files, 573 KiB. */
  smallFiles: z.coerce.number().int().min(1).default(86),
  smallBytes: z.coerce.number().int().min(1).default(573 * 1024),
  largeBytes: z.coerce.number().int().min(1).default(1024 * 1024),
  /** Targets. The 1 MiB target is Q2's proposal, still open in the phase doc. */
  cloneTargetMs: z.number().positive().default(2000),
  largeTargetMs: z.number().positive().default(500),
  /** P2.12: a 1 KiB put and an 11 KiB cat, one call each. The put target is one third below its 318 ms baseline. */
  putBytes: z.coerce.number().int().min(1).default(1024),
  putTargetMs: z.number().positive().default(212),
  catBytes: z.coerce.number().int().min(1).default(11 * 1024),
  baseBranch: z.string().min(1).default('main'),
  branchPrefix: z.string().min(1).default('bench-p23'),
});

const env = Env.safeParse(process.env);
if (!env.success) {
  const names = env.error.issues.map((i) => i.path.join('.')).join(', ');
  console.error(`bench: set RIFT_API_URL, RIFT_SPACE and RIFT_KEY (problems with: ${names})`);
  process.exit(2);
}

const { values: flags } = parseArgs({
  options: {
    label: { type: 'string', default: 'run' },
    out: { type: 'string' },
    cli: { type: 'string', default: join(repoRoot, 'apps', 'api', 'public', 'cli', 'rift.mjs') },
    runs: { type: 'string' },
    cleanup: { type: 'boolean', default: false },
  },
});
const params = Params.parse({ runs: flags.runs });
const API = env.data.RIFT_API_URL.replace(/\/$/, '');
const WS = env.data.RIFT_SPACE;
const KEY = env.data.RIFT_KEY;

// --- helpers ----------------------------------------------------------------------

/** Seeded PRNG (mulberry32), so every run builds the same fixture. */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bytesFrom(rand, size) {
  const out = Buffer.alloc(size);
  for (let i = 0; i < size; i++) out[i] = Math.floor(rand() * 256);
  return out;
}

/** `count` sizes that sum to `total`, varied so the shape is not uniform. Each is at least 1 byte. */
function splitSizes(rand, count, total) {
  const weights = Array.from({ length: count }, () => 1 + Math.floor(rand() * 10));
  const sum = weights.reduce((a, b) => a + b, 0);
  const sizes = weights.map((w) => Math.max(1, Math.floor((total * w) / sum)));
  sizes[count - 1] += total - sizes.reduce((a, b) => a + b, 0);
  return sizes;
}

const kib = (n) => `${n / 1024} KiB`;

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** With 10 samples this is the slowest run, which is the honest p95 at that size. */
const p95 = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
};

/** Runs the built CLI with an isolated config dir. Returns wall time in ms and stdout. Throws on a non-zero exit. */
function runCli(args, cwd, configDir) {
  const start = performance.now();
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [flags.cli, ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        RIFT_API_URL: API,
        RIFT_INSECURE: process.env.RIFT_INSECURE,
        RIFT_SPACE: WS,
        RIFT_KEY: KEY,
        RIFT_CONFIG_DIR: configDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      const stderr = Buffer.concat(err).toString('utf8');
      if (code !== 0) reject(new Error(`rift ${args[0]} exited ${code}: ${stderr.trim().slice(0, 300)}`));
      else resolveRun({ ms: performance.now() - start, stdout: Buffer.concat(out) });
    });
  });
}

/** Direct API call for setup and the Server-Timing probe. Workspace routes take a session, not the rk_ key. */
let sessionToken
async function sessionBearer() {
  if (sessionToken) return sessionToken
  const res = await fetch(`${API}/v1/agent/session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: '{}',
  })
  if (!res.ok) throw new Error(`could not mint a session: HTTP ${res.status}`)
  sessionToken = (await res.json()).session_token
  return sessionToken
}

function api(method, path, body) {
  return sessionBearer().then((token) =>
    fetch(`${API}/v1/ws/${encodeURIComponent(WS)}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  )
}

function parseServerTiming(header) {
  const out = {};
  for (const part of (header ?? '').split(',')) {
    const m = /^\s*([a-z]+);dur=([\d.]+)/.exec(part);
    if (m) out[m[1]] = Number(m[2]);
  }
  return out;
}

/** Writes the given files. No rule file is needed: `.riftignore` is optional. */
async function writeFixture(dir, rand, sizes, names) {
  for (let i = 0; i < names.length; i++) {
    const target = join(dir, names[i]);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytesFrom(rand, sizes[i]));
  }
}

// --- run --------------------------------------------------------------------------

const runId = Date.now().toString(36);
const smallBranch = `${params.branchPrefix}-${runId}-small`;
const largeBranch = `${params.branchPrefix}-${runId}-large`;
const workDir = await mkdtemp(join(tmpdir(), 'rift-bench-'));
const configDir = join(workDir, 'config');
await mkdir(configDir);

const rand = prng(0x0573);
const smallNames = Array.from({ length: params.smallFiles }, (_, i) => `dir${i % 6}/file-${String(i).padStart(3, '0')}.bin`);
const smallSizes = splitSizes(rand, params.smallFiles, params.smallBytes);
const largeName = 'large.bin';
const cli = (args, cwd = workDir) => runCli(args, cwd, configDir);

const results = [];
const probes = [];
let measured = { files: 0, bytes: 0 };

async function timeRuns(command, target, once) {
  const samples = [];
  for (let i = 0; i < params.runs; i++) samples.push(await once(i));
  results.push({ command, target, samples, median: median(samples), p95: p95(samples), cold: samples[0] });
  console.error(`bench: ${command}: median ${median(samples).toFixed(1)} ms`);
}

async function probe(endpoint, send) {
  const phases = { auth: [], db: [], lakefs: [], audit: [] };
  for (let i = 0; i < params.runs; i++) {
    const res = await send();
    await res.arrayBuffer();
    const timing = parseServerTiming(res.headers.get('server-timing'));
    for (const phase of Object.keys(phases)) if (timing[phase] !== undefined) phases[phase].push(timing[phase]);
  }
  const medians = Object.fromEntries(Object.entries(phases).map(([k, xs]) => [k, xs.length ? median(xs) : null]));
  probes.push({ endpoint, ...medians });
}

try {
  for (const name of [smallBranch, largeBranch]) {
    const res = await api('POST', '/branches', { name, from: params.baseBranch });
    if (!res.ok) throw new Error(`could not create ${name} from ${params.baseBranch}: HTTP ${res.status}`);
  }

  // Seed the small branch (the 86-file space) and the large branch (one 1 MiB file).
  const smallDir = join(workDir, 'seed-small');
  await cli(['clone', `${WS}/${smallBranch}`, smallDir]);
  await writeFixture(smallDir, rand, smallSizes, smallNames);
  await cli(['push', '-m', 'bench fixture (small)'], smallDir);

  const largeDir = join(workDir, 'seed-large');
  await cli(['clone', `${WS}/${largeBranch}`, largeDir]);
  await writeFixture(largeDir, rand, [params.largeBytes], [largeName]);
  await cli(['push', '-m', 'bench fixture (large)'], largeDir);

  // What the clone will actually fetch: base-branch content counts too.
  const tree = await (await api('GET', `/tree?ref=${encodeURIComponent(smallBranch)}&path=&recursive=true&limit=1000`)).json();
  const objects = tree.results.filter((e) => e.type === 'object');
  measured = { files: objects.length, bytes: objects.reduce((sum, e) => sum + (e.size_bytes ?? 0), 0) };

  await timeRuns('ls (root)', undefined, async () => (await cli(['ls', `${smallBranch}:`])).ms);

  await timeRuns('cat (1 MiB)', params.largeTargetMs, async () => {
    const { ms, stdout } = await cli(['cat', `${largeBranch}:${largeName}`]);
    if (stdout.length !== params.largeBytes) throw new Error(`cat returned ${stdout.length} bytes, expected ${params.largeBytes}`);
    return ms;
  });

  await timeRuns('push (one 1 MiB file)', params.largeTargetMs, async (i) => {
    await writeFixture(largeDir, rand, [params.largeBytes], [`push/run-${i}.bin`]);
    return (await cli(['push', '-m', `bench push ${i}`], largeDir)).ms;
  });

  await timeRuns('clone (small branch)', params.cloneTargetMs, async (i) => {
    const dir = join(workDir, `clone-${i}`);
    const { ms } = await cli(['clone', `${WS}/${smallBranch}`, dir]);
    await rm(dir, { recursive: true, force: true });
    return ms;
  });

  // P2.7: after the clone row, so these writes do not change what the clone fetched.
  await timeRuns(`push (${params.smallFiles} new files)`, undefined, async (i) => {
    const names = Array.from({ length: params.smallFiles }, (_, k) => `batch-${i}/file-${String(k).padStart(3, '0')}.bin`);
    await writeFixture(smallDir, rand, splitSizes(rand, params.smallFiles, params.smallBytes), names);
    return (await cli(['push', '-m', `bench batch push ${i}`], smallDir)).ms;
  });

  await timeRuns('pull (no change)', undefined, async () => (await cli(['pull'], smallDir)).ms);

  // P2.12: one-call put and cat. Last, so the seed commit below cannot change what the pushes and pulls above saw.
  const catFile = join(workDir, 'cat-seed.bin');
  const catPath = 'bench/cat.bin';
  await writeFile(catFile, bytesFrom(rand, params.catBytes));
  await cli(['put', catFile, `${largeBranch}:${catPath}`]);
  await cli(['commit', largeBranch, '-m', 'bench fixture (cat)']);

  const putFile = join(workDir, 'put-seed.bin');
  await timeRuns(`put ${kib(params.putBytes)}`, params.putTargetMs, async (i) => {
    await writeFile(putFile, bytesFrom(rand, params.putBytes));
    return (await cli(['put', putFile, `${largeBranch}:bench/put-${i}.bin`])).ms;
  });

  await timeRuns(`cat ${kib(params.catBytes)}`, undefined, async () => {
    const { ms, stdout } = await cli(['cat', `${largeBranch}:${catPath}`]);
    if (stdout.length !== params.catBytes) throw new Error(`cat returned ${stdout.length} bytes, expected ${params.catBytes}`);
    return ms;
  });

  const firstPath = [...smallNames].sort()[0];
  const ref = encodeURIComponent(smallBranch);
  await probe('GET /branches', () => api('GET', '/branches'));
  await probe('GET /tree', () => api('GET', `/tree?ref=${ref}&path=&recursive=false&limit=1000`));
  await probe('POST /download-url', () => api('POST', '/download-url', { ref: smallBranch, path: firstPath }));
  await probe('GET /stat', () => api('GET', `/stat?ref=${ref}&path=${encodeURIComponent(firstPath)}`));
} finally {
  if (flags.cleanup) {
    for (const name of [smallBranch, largeBranch]) {
      await api('DELETE', `/branches?name=${encodeURIComponent(name)}`).catch(() => null);
    }
  }
  await rm(workDir, { recursive: true, force: true });
}

// --- output -----------------------------------------------------------------------

const fmt = (x) => (x === null || x === undefined ? 'n/a' : x.toFixed(1));
const verdict = (r) =>
  r.target === undefined ? '' : r.median <= r.target ? `meets ${r.target} ms` : `over ${r.target} ms`;

const lines = [
  `## Bench: ${flags.label}`,
  '',
  `Runs per command: ${params.runs} (run 1 cold, the rest warm). Small branch as measured: ${measured.files} files, ${measured.bytes} bytes (base-branch content included). Large file: ${params.largeBytes} bytes.`,
  `Targets: clone ${params.cloneTargetMs} ms median; 1 MiB cat and push ${params.largeTargetMs} ms median (proposed, Q2 open).`,
  '',
  '| Command | Median (ms) | p95 (ms) | Cold (ms) | Target |',
  '|---------|-------------|----------|-----------|--------|',
  ...results.map((r) => `| ${r.command} | ${fmt(r.median)} | ${fmt(r.p95)} | ${fmt(r.cold)} | ${verdict(r)} |`),
  '',
  '### Server-Timing (median ms per phase)',
  '',
  '| Endpoint | auth | db | lakefs | audit |',
  '|----------|------|----|--------|-------|',
  ...probes.map((p) => `| ${p.endpoint} | ${fmt(p.auth)} | ${fmt(p.db)} | ${fmt(p.lakefs)} | ${fmt(p.audit)} |`),
  '',
  flags.cleanup
    ? 'Bench branches removed (--cleanup).'
    : `Bench branches kept: ${smallBranch}, ${largeBranch}. Remove them when done.`,
];
console.log(lines.join('\n'));

if (flags.out) {
  await writeFile(flags.out, JSON.stringify({ label: flags.label, params, measured, results, probes }, null, 2) + '\n');
  console.error(`bench: wrote ${flags.out}`);
}
