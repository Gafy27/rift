import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetSecret, loadSecret, storeSecret } from '../src/config';

// The secret name is the API plus the slot. Host case and a trailing slash are the same API.

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'rift-cfg-'));
  vi.stubEnv('RIFT_CONFIG_DIR', dir);
  vi.stubEnv('PATH', '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe('a secret account', () => {
  it('stores one entry for spellings of the same API', async () => {
    expect(await storeSecret('https://API.example.com/', 'docs', 'k')).toBe('file');
    expect(await loadSecret('https://api.example.com', 'docs')).toBe('k');
    expect(JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8'))).toEqual({ 'https://api.example.com|docs': 'k' });
  });

  it('still reads and forgets an entry stored under an older spelling', async () => {
    await writeFile(join(dir, 'credentials.json'), JSON.stringify({ 'https://API.example.com/|docs': 'old' }));
    expect(await loadSecret('https://api.example.com', 'docs')).toBe('old');
    await forgetSecret('https://api.example.com/', 'docs');
    expect(await loadSecret('https://API.example.com/', 'docs')).toBeNull();
  });
});
