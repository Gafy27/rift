import { keyPolicy } from '@rift/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// An agent session is kept between processes in the secret store: one slot per API and space, reused only for the key
// that minted it and only outside its renewal window, dropped when the server refuses it or the key goes away.

const store = vi.hoisted(() => new Map<string, string>());

vi.mock('../src/config', () => ({
  readConfig: async () => ({}),
  loadSecret: async (api: string, slot: string) => store.get(`${api}|${slot}`) ?? null,
  storeSecret: async (api: string, slot: string, value: string) => {
    store.set(`${api}|${slot}`, value);
    return 'file';
  },
  forgetSecret: async (api: string, slot: string) => {
    store.delete(`${api}|${slot}`);
  },
  sessionSlot: (space: string) => `@session:${space}`,
  storedWhere: () => 'the test store',
  ACCOUNT_SLOT: '@account',
  REFRESH_SLOT: '@refresh',
}));

import { RiftClient, agentCredential } from '../src/client';
import { forgetSession, sessionCache } from '../src/session-cache';

const API = 'https://api.example.test';
const SPACE = 'docs';
const SLOT = `${API}|@session:${SPACE}`;
const KEY = `rk_${'a'.repeat(43)}`;
const OTHER_KEY = `rk_${'b'.repeat(43)}`;
const START = new Date('2026-11-21T00:00:00.000Z');
const SESSION_MS = keyPolicy.sessionSeconds * 1000;
const RENEW_MS = keyPolicy.sessionRenewSeconds * 1000;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const whoamiBody = {
  workspace: SPACE,
  principal: { id: '7b9b9d62-7a0e-4a77-9a48-3b0f1c1d2e3f', kind: 'agent', name: 'bot', owner_id: null },
  key: { id: '7b9b9d62-7a0e-4a77-9a48-3b0f1c1d2e3f', role: 'write', expires_at: null },
  session: null,
  branch_prefix: null,
};

let minted: string[];
let sentToFiles: string[];
/** What the files route answers for a session token: 200, or the 401 it is told to give. */
let filesAnswer: (token: string) => Response;

beforeEach(() => {
  store.clear();
  minted = [];
  sentToFiles = [];
  filesAnswer = () => json(200, whoamiBody);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const token = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
      if (url === `${API}/v1/agent/session`) {
        expect([KEY, OTHER_KEY]).toContain(token);
        const session = `rst_${String(minted.length + 1).padStart(43, 'a')}`;
        minted.push(session);
        return json(201, { session_token: session, expires_in: keyPolicy.sessionSeconds });
      }
      sentToFiles.push(token);
      return filesAnswer(token);
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** One `rift` process: a fresh credential (empty memory) over the shared store. */
const command = (key = KEY) => new RiftClient(API, SPACE, agentCredential(API, key, sessionCache(API, SPACE))).whoami();

describe('a kept agent session', () => {
  it('twenty commands in a row mint one session', async () => {
    for (let i = 0; i < 20; i++) await command();
    expect(minted).toHaveLength(1);
    expect(new Set(sentToFiles)).toEqual(new Set(minted));
  });

  it('is stored in the @session slot of the space, not under the space name', async () => {
    await command();
    expect([...store.keys()]).toEqual([SLOT]);
  });

  it('holds the hash of the key, never the key', async () => {
    await command();
    expect(store.get(SLOT)).not.toContain(KEY);
    expect(JSON.parse(store.get(SLOT)!)).toMatchObject({ token: minted[0], key_hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it('is minted again inside the last renewal window, and the new one is what the next command uses', async () => {
    await command();
    vi.setSystemTime(new Date(START.getTime() + SESSION_MS - RENEW_MS - 1000));
    await command();
    expect(minted).toHaveLength(1);
    vi.setSystemTime(new Date(START.getTime() + SESSION_MS - RENEW_MS + 1000));
    await command();
    await command();
    expect(minted).toHaveLength(2);
    expect(sentToFiles.slice(-2)).toEqual([minted[1], minted[1]]);
  });

  it('is not sent for a different key', async () => {
    await command();
    await command(OTHER_KEY);
    expect(minted).toHaveLength(2);
    expect(sentToFiles).toEqual([minted[0], minted[1]]);
  });

  it('is minted over when the stored value is damaged', async () => {
    store.set(SLOT, 'not json');
    await command();
    store.set(SLOT, JSON.stringify({ token: 'rst_x' }));
    await command();
    expect(minted).toHaveLength(2);
  });

  it('is replaced on token_expired: dropped, minted once, retried once', async () => {
    await command();
    filesAnswer = (token) => (token === minted[0] ? json(401, { code: 'token_expired', message: 'expired' }) : json(200, whoamiBody));
    await command();
    expect(minted).toHaveLength(2);
    expect(sentToFiles).toEqual([minted[0], minted[0], minted[1]]);
    expect(JSON.parse(store.get(SLOT)!).token).toBe(minted[1]);
  });

  it('is dropped on any other 401, without a retry', async () => {
    await command();
    filesAnswer = () => json(401, { code: 'unauthorized', message: 'revoked' });
    await expect(command()).rejects.toMatchObject({ status: 401 });
    expect(sentToFiles).toHaveLength(2);
    expect(store.has(SLOT)).toBe(false);

    filesAnswer = () => json(200, whoamiBody);
    await command();
    expect(sentToFiles.at(-1)).toBe(minted[1]);
  });

  it('is dropped when the fresh session is refused too, and the call does not loop', async () => {
    await command();
    filesAnswer = () => json(401, { code: 'token_expired', message: 'expired' });
    await expect(command()).rejects.toMatchObject({ status: 401 });
    expect(sentToFiles).toHaveLength(3);
    expect(store.has(SLOT)).toBe(false);
  });

  it('is forgotten by forgetSession, so the next command mints', async () => {
    await command();
    await forgetSession(API, SPACE);
    await command();
    expect(minted).toHaveLength(2);
    expect(sentToFiles).toEqual(minted);
  });

  it('keeps one slot per space', async () => {
    await command();
    await forgetSession(API, 'other');
    expect(store.has(SLOT)).toBe(true);
  });
});
