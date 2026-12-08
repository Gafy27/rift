import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MINUTE_MS } from '@rift/shared';
import { z } from 'zod';
import { secureApiUrl } from '../client';
import { canonicalApi, readConfig, riftHome } from '../config';
import { argv, fail } from './context';

// `rift update`: replaces the installed rift.mjs, and on Linux rift-fuse (the process behind `rift mount`), with the
// ones the Rift API serves now. Each file comes with its .sha256 from the API, is checked, and is left alone on any
// failure. No sign-in is needed: the files are public.

const FETCH_TIMEOUT_MS = MINUTE_MS;
const SHA256_HEX = z.string().regex(/^[0-9a-f]{64}$/);

/** One file the API serves under /cli/, and the mode install.sh gives it. */
interface Artifact {
  name: string;
  mode: number;
  /** Only installed on Linux. A server that does not serve it yet is reported, not an error. */
  linuxOnly: boolean;
}

const ARTIFACTS: Artifact[] = [
  { name: 'rift.mjs', mode: 0o644, linuxOnly: false },
  { name: 'rift-fuse', mode: 0o755, linuxOnly: true },
];

export async function update(args: string[]): Promise<number> {
  const flags = argv(args, { api: z.string().optional() });
  const config = await readConfig();
  const given = flags.api ?? process.env.RIFT_API_URL ?? config.api_url;
  if (!given) fail('no Rift API configured. Pass --api <url>, the address the installer used (for example https://api.rift.gripe)');
  const api = canonicalApi(given);
  secureApiUrl(api);

  for (const artifact of ARTIFACTS) {
    if (artifact.linuxOnly && process.platform !== 'linux') continue;
    await updateArtifact(api, artifact);
  }
  return 0;
}

async function updateArtifact(api: string, artifact: Artifact): Promise<void> {
  const path = `/cli/${artifact.name}`;
  const target = join(riftHome(), 'bin', artifact.name);

  const sumBytes = await fetchFile(api, `${path}.sha256`);
  if (sumBytes === undefined) {
    if (artifact.linuxOnly) {
      console.log(`${api} does not serve ${artifact.name} yet, so ${target} was not updated.`);
      return;
    }
    fail(`${new URL(`${path}.sha256`, api).toString()} answered HTTP 404`);
  }
  const expected = checksumOf(sumBytes, path, api);

  const current = await readFile(target).catch(() => undefined);
  if (current && sha256(current) === expected) {
    console.log(`${artifact.name} is already up to date (sha256 ${expected.slice(0, 12)}…, ${target}).`);
    return;
  }

  const bytes = await fetchFile(api, path);
  if (bytes === undefined) fail(`${new URL(path, api).toString()} answered HTTP 404 after its checksum was served`);
  if (sha256(bytes) !== expected) fail(`checksum mismatch for ${path} from ${api}; refusing to install. Nothing was changed.`);
  await install(target, bytes, artifact.mode);
  console.log(`Updated ${target} from ${api} (sha256 ${expected.slice(0, 12)}…).`);
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

function checksumOf(bytes: Buffer, path: string, api: string): string {
  const text = bytes.toString('utf8').trim().split(/\s+/)[0] ?? '';
  const parsed = SHA256_HEX.safeParse(text);
  if (!parsed.success) fail(`${path}.sha256 from ${api} is not a SHA-256 checksum`);
  return parsed.data;
}

/** The file's bytes, or undefined when the API answers 404. Other failures stop the update. */
async function fetchFile(api: string, path: string): Promise<Buffer | undefined> {
  const url = new URL(path, api).toString();
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    fail(`could not reach ${api}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (res.status === 404) return undefined;
  if (!res.ok) fail(`${url} answered HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Writes beside the target and renames over it, so a crash never leaves a half-written file. */
async function install(target: string, bytes: Buffer, mode: number): Promise<void> {
  await mkdir(dirname(target), { recursive: true, mode: 0o755 });
  const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temp, bytes, { mode });
    await rename(temp, target);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}
