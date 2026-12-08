import { keyPolicy } from '@rift/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentCredential } from '../src/client';

// An agent's key becomes session tokens: one is minted when none is held, reused until shortly before it ends, and
// shared by calls that arrive together. The key itself goes only to the session route.

const API = 'https://api.example.test';
const KEY = `rk_${'a'.repeat(43)}`;
const START = new Date('2026-11-21T00:00:00.000Z');
const SESSION_MS = keyPolicy.sessionSeconds * 1000;
const RENEW_MS = keyPolicy.sessionRenewSeconds * 1000;

let minted = 0;

beforeEach(() => {
  minted = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(`${API}/v1/agent/session`);
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${KEY}`);
      minted += 1;
      const token = `rst_${String(minted).padStart(43, 'a')}`;
      return new Response(JSON.stringify({ session_token: token, expires_in: keyPolicy.sessionSeconds }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('agent credential', () => {
  it('mints one session and reuses it while it has time left', async () => {
    const cred = agentCredential(API, KEY);
    const first = await cred.token();
    expect(await cred.token()).toBe(first);
    expect(minted).toBe(1);
    expect(first.startsWith('rst_')).toBe(true);
  });

  it('mints a new session once the old one is inside its renewal window', async () => {
    const cred = agentCredential(API, KEY);
    const first = await cred.token();

    vi.setSystemTime(new Date(START.getTime() + SESSION_MS - RENEW_MS - 1000));
    expect(await cred.token()).toBe(first);

    vi.setSystemTime(new Date(START.getTime() + SESSION_MS - RENEW_MS + 1000));
    expect(await cred.token()).not.toBe(first);
    expect(minted).toBe(2);
  });

  it('calls that arrive together share one minting', async () => {
    const cred = agentCredential(API, KEY);
    const tokens = await Promise.all([cred.token(), cred.token(), cred.token()]);
    expect(new Set(tokens).size).toBe(1);
    expect(minted).toBe(1);
  });

  it('does not let a late cache read replace a session minted while it waited', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stale = `rst_${'c'.repeat(43)}`;
    const cache = {
      async load() {
        await gate;
        return { token: stale, endsAt: START.getTime() + SESSION_MS };
      },
      async save() {},
      async drop() {},
    };
    const cred = agentCredential(API, KEY, cache);
    const pending = cred.token();
    const renewed = await cred.renew!();
    release();
    expect(await pending).toBe(renewed);
    expect(renewed).not.toBe(stale);
  });

  it('renew mints a new session at once, whatever time is left', async () => {
    const cred = agentCredential(API, KEY);
    const first = await cred.token();
    const renewed = await cred.renew!();
    expect(renewed).not.toBe(first);
    expect(await cred.token()).toBe(renewed);
  });
});
