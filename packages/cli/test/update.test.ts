import { createHash } from 'node:crypto';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { update } from '../src/cli/update';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

let home: string;
let server: Server;
let base: string;
let files: Record<string, string>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'rift-update-'));
  vi.stubEnv('RIFT_HOME', join(home, 'rift'));
  vi.stubEnv('RIFT_CONFIG_DIR', join(home, 'config'));
  vi.stubEnv('RIFT_INSECURE', '1');
  files = {};
  server = createServer((req, res) => {
    const body = files[req.url ?? ''];
    if (body === undefined) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(home, { recursive: true, force: true });
});

const installed = () => join(home, 'rift', 'bin', 'rift.mjs');

describe('rift update', () => {
  it('installs the served CLI when its checksum matches', async () => {
    const bundle = '#!/usr/bin/env node\nconsole.log("new");\n';
    files['/cli/rift.mjs'] = bundle;
    files['/cli/rift.mjs.sha256'] = `${sha256(bundle)}  rift.mjs\n`;

    expect(await update(['--api', base])).toBe(0);
    expect(await readFile(installed(), 'utf8')).toBe(bundle);
  });

  it('replaces an older install and says nothing changed when it is already current', async () => {
    const bundle = 'console.log("v2");\n';
    files['/cli/rift.mjs'] = bundle;
    files['/cli/rift.mjs.sha256'] = `${sha256(bundle)}  rift.mjs\n`;
    await mkdir(join(home, 'rift', 'bin'), { recursive: true });
    await writeFile(installed(), 'console.log("v1");\n');

    expect(await update(['--api', base])).toBe(0);
    expect(await readFile(installed(), 'utf8')).toBe(bundle);

    // The bundle is no longer served, so a second run must succeed without downloading it.
    delete files['/cli/rift.mjs'];
    expect(await update(['--api', base])).toBe(0);
    expect(await readFile(installed(), 'utf8')).toBe(bundle);
  });

  it('refuses a bundle that does not match its checksum and leaves nothing behind', async () => {
    files['/cli/rift.mjs'] = 'console.log("tampered");\n';
    files['/cli/rift.mjs.sha256'] = `${sha256('console.log("expected");\n')}  rift.mjs\n`;

    await expect(update(['--api', base])).rejects.toThrow(/checksum mismatch/);
    await expect(readFile(installed(), 'utf8')).rejects.toThrow();
  });

  it('fails when the checksum file is not a SHA-256', async () => {
    files['/cli/rift.mjs.sha256'] = '<html>not a checksum</html>';

    await expect(update(['--api', base])).rejects.toThrow(/is not a SHA-256 checksum/);
  });

  it('needs an API address', async () => {
    await expect(update([])).rejects.toThrow(/no Rift API configured/);
  });
});

describe('rift update: rift-fuse', () => {
  const fuseInstalled = () => join(home, 'rift', 'bin', 'rift-fuse');

  beforeEach(() => {
    // rift.mjs is updated first; serve it, already current, so these tests reach rift-fuse.
    const bundle = 'console.log("cli");\n';
    files['/cli/rift.mjs'] = bundle;
    files['/cli/rift.mjs.sha256'] = `${sha256(bundle)}  rift.mjs\n`;
    return mkdir(join(home, 'rift', 'bin'), { recursive: true }).then(() => writeFile(installed(), bundle));
  });

  it.skipIf(process.platform !== 'linux')('installs the served rift-fuse as an executable', async () => {
    const binary = '\x7fELF-test-binary';
    files['/cli/rift-fuse'] = binary;
    files['/cli/rift-fuse.sha256'] = `${sha256(binary)}  rift-fuse\n`;

    expect(await update(['--api', base])).toBe(0);
    expect(await readFile(fuseInstalled(), 'utf8')).toBe(binary);
    expect((await stat(fuseInstalled())).mode & 0o777).toBe(0o755);
  });

  it.skipIf(process.platform !== 'linux')('says so and succeeds when the API does not serve rift-fuse yet', async () => {
    const bundle = 'console.log("cli");\n';
    files['/cli/rift.mjs'] = bundle;
    files['/cli/rift.mjs.sha256'] = `${sha256(bundle)}  rift.mjs\n`;

    expect(await update(['--api', base])).toBe(0);
    await expect(readFile(fuseInstalled(), 'utf8')).rejects.toThrow();
  });

  it.skipIf(process.platform !== 'linux')('refuses a rift-fuse that does not match its checksum', async () => {
    files['/cli/rift-fuse'] = 'tampered';
    files['/cli/rift-fuse.sha256'] = `${sha256('expected')}  rift-fuse\n`;

    await expect(update(['--api', base])).rejects.toThrow(/checksum mismatch for \/cli\/rift-fuse/);
    await expect(readFile(fuseInstalled(), 'utf8')).rejects.toThrow();
  });
});
