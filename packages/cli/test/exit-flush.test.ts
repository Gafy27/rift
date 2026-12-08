import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// A command that ends by process.exit() must still deliver everything it wrote. Output to a pipe is asynchronous, and
// a script reading `rift grep --json` through a pipe lost the tail of a long answer, summary line included.

const HITS = 20_000;
const READER_DELAY_MS = 500;
const SPACE = 'docs';
const KEY = `rk_${'a'.repeat(43)}`;

let dir: string;
let bundle: string;
let server: Server;
let apiUrl: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'rift-exit-'));
  bundle = join(dir, 'rift.mjs');
  await build({ entryPoints: [join(__dirname, '..', 'src', 'main.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' });

  server = createServer((req, res) => {
    if (req.url === '/v1/agent/session') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ session_token: `rst_${'s'.repeat(43)}`, expires_in: 1800 }));
      return;
    }
    // grep asks for the branch's uncommitted changes first; a clean branch has none.
    if (req.url?.includes('/changes?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    for (let i = 1; i <= HITS; i++) res.write(`${JSON.stringify({ type: 'match', path: 'a.txt', line: i, text: 'x'.repeat(60) })}\n`);
    res.end(`${JSON.stringify({ type: 'summary', files_scanned: 1, files_skipped: 0, skipped: [], matches: HITS, truncated: false, truncated_reason: null })}\n`);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.close();
  await rm(dir, { recursive: true, force: true });
});

describe('exit with output still queued', () => {
  it('delivers every line, the summary last, to a reader that is slow to start', async () => {
    const child = spawn(process.execPath, [bundle, 'grep', '--json', 'x', 'main:'], {
      cwd: dir,
      // No PATH, so no keychain tool: the test never touches the real keychain. Config and credentials stay in `dir`.
      env: { PATH: '', RIFT_API_URL: apiUrl, RIFT_INSECURE: '1', RIFT_KEY: KEY, RIFT_SPACE: SPACE, RIFT_CONFIG_DIR: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.pause();
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    const exited = new Promise<number | null>((done) => child.on('close', done));
    await new Promise((done) => setTimeout(done, READER_DELAY_MS));
    child.stdout.resume();

    expect(await exited).toBe(0);
    const lines = Buffer.concat(chunks).toString('utf8').trim().split('\n');
    expect(lines).toHaveLength(HITS + 1);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ type: 'summary', matches: HITS });
  }, 30_000);
});
