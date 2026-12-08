import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RiftClient, staticCredential } from '../src/client';
import { applyActions } from '../src/cli/sync';
import type { PullAction } from '../src/plan';

// The reference space shape (86 files) and the fetch width the spec asks for (P2.3 D1).
const WORKSPACE = 'ws1';
const FILES = 86;
const WIDTH = 16;
/** How long a download waits for the other 15 before going ahead. Sequential code times out here, and the peak check fails. */
const HOLD_MS = 500;

function fileContent(i: number): Buffer {
  const size = 1 + ((i * 37) % 2000);
  return Buffer.from(Array.from({ length: size }, (_, k) => (i * 31 + k) % 256));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (text += chunk));
    req.on('end', () => resolve(text));
    req.on('error', reject);
  });
}

describe('applyActions with parallel fetches', () => {
  const files = new Map<string, Buffer>();
  for (let i = 0; i < FILES; i++) files.set(`dir${i % 5}/file-${i}.bin`, fileContent(i));

  let server: Server;
  let base = '';
  let inFlight = 0;
  let peak = 0;
  let waiting: Array<() => void> = [];
  const branchQueries: string[] = [];
  /** Batch URL requests received: a clone of 86 files must sign them in one call. */
  let signings = 0;

  /** Holds a download until WIDTH downloads are waiting together (or HOLD_MS passes), so the peak is observable. */
  function holdUntilWidth(): Promise<void> {
    return new Promise((resolve) => {
      waiting.push(resolve);
      if (waiting.length === WIDTH) {
        const all = waiting;
        waiting = [];
        for (const release of all) release();
        return;
      }
      setTimeout(() => {
        const i = waiting.indexOf(resolve);
        if (i !== -1) waiting.splice(i, 1);
        resolve();
      }, HOLD_MS);
    });
  }

  beforeAll(async () => {
    // A loopback stub: plain http is allowed here, as --insecure would allow it.
    vi.stubEnv('RIFT_INSECURE', '1');
    server = createServer(async (req, res) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      res.once('close', () => inFlight--);
      const url = new URL(req.url ?? '/', 'http://stub');

      if (req.method === 'POST' && url.pathname === `/v1/ws/${WORKSPACE}/download-urls`) {
        signings++;
        const body = JSON.parse(await readBody(req)) as { paths: string[] };
        const expires_at = Math.floor(Date.now() / 1000) + 300;
        const results = body.paths.map((path) => ({
          path,
          url: `${base}/blob?path=${encodeURIComponent(path)}`,
          expires_at,
          checksum: 'unused',
          size_bytes: files.get(path)?.length ?? 0,
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ results }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/blob') {
        await holdUntilWidth();
        const bytes = files.get(url.searchParams.get('path') ?? '');
        if (!bytes) res.writeHead(404).end();
        else res.writeHead(200).end(bytes);
        return;
      }
      if (req.method === 'GET' && url.pathname === `/v1/ws/${WORKSPACE}/branches`) {
        const name = url.searchParams.get('name') ?? '';
        branchQueries.push(url.search);
        // The stub answers with a different branch on purpose, to check that the client keeps its exact-name guard.
        const results = name === 'main' ? [{ name: 'main', commit_id: 'c-main' }] : [{ name: 'other', commit_id: 'c-x' }];
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ results }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('keeps exactly 16 requests in flight at the peak, and the files match the source byte for byte', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rift-clone-test-'));
    try {
      const client = new RiftClient(base, WORKSPACE, staticCredential('rk_test_only'));
      const actions: PullAction[] = [...files.keys()].map((path) => ({
        kind: 'download',
        path,
        entry: { checksum: 'unused', size: 0 },
      }));

      const result = await applyActions(client, root, 'c-1', actions, () => {});

      expect(peak).toBe(WIDTH);
      expect(signings).toBe(1);
      expect(result).toEqual({ conflicts: [], downloaded: FILES, deleted: 0 });
      for (const [path, bytes] of files) {
        expect(await readFile(join(root, path))).toEqual(bytes);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('getBranch asks for one name and returns only an exact match', async () => {
    const client = new RiftClient(base, WORKSPACE, staticCredential('rk_test_only'));
    branchQueries.length = 0;

    expect(await client.getBranch('main')).toEqual({ name: 'main', commit_id: 'c-main' });
    expect(branchQueries).toEqual(['?name=main']);
    expect(await client.getBranch('missing')).toBeUndefined();
  });
});
