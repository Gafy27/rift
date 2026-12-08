import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A token that expires is renewed once with the stored refresh token, and the call is retried once. Parallel calls
// that find it expired share one renewal. A renewal the server refuses ends the sign-in.

const store = vi.hoisted(() => new Map<string, string>());

vi.mock('../src/config', () => ({
  readConfig: async () => ({}),
  loadSecret: async (api: string, slot: string) => store.get(`${api}|${slot}`) ?? null,
  storeSecret: async (api: string, slot: string, value: string) => {
    store.set(`${api}|${slot}`, value);
    return 'file';
  },
  forgetSecret: async () => undefined,
  storedWhere: () => 'the test store',
  ACCOUNT_SLOT: '@account',
  REFRESH_SLOT: '@refresh',
}));

import { AccountClient, RiftApiError } from '../src/client';
import { accountCredential } from '../src/cli/context';

const API = 'https://api.example.test';
const EXPIRED = { status: 401, body: { code: 'token_expired', message: 'access token expired' } };
const UNKNOWN = { status: 401, body: { code: 'unauthorized', message: 'access token is unknown or revoked' } };

/** A fake API: the account route answers by the bearer token it is given; refresh answers by its body. */
function fakeApi(route: (token: string | null, url: string) => Response) {
  const calls: { url: string; auth: string | null }[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get('authorization');
    calls.push({ url, auth });
    const token = auth?.replace(/^Bearer /, '') ?? null;
    return route(token, url);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const account = { id: '7b9b9d62-7a0e-4a77-9a48-3b0f1c1d2e3f', name: 'ana', email: 'ana@example.com' };
const A_NEW = 'rak_' + 'n'.repeat(43);
const A_OLD = 'rak_' + 'o'.repeat(43);
const R = 'rrt_' + 'r'.repeat(43);

beforeEach(() => {
  store.clear();
  store.set(`${API}|@account`, A_OLD);
  store.set(`${API}|@refresh`, R);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a renewed access token', () => {
  it('renews once on token_expired, stores the new token and retries the call once', async () => {
    const { calls } = fakeApi((token, url) => {
      if (url.endsWith('/v1/auth/refresh')) return json(200, { access_token: A_NEW, expires_in: 43200 });
      return token === A_NEW ? json(200, account) : json(401, EXPIRED.body);
    });

    const got = await new AccountClient(API, accountCredential(API)).account();

    expect(got).toEqual(account);
    expect(store.get(`${API}|@account`)).toBe(A_NEW);
    expect(calls.map((c) => c.url.replace(API, ''))).toEqual(['/v1/account', '/v1/auth/refresh', '/v1/account']);
  });

  it('shares one renewal between calls that find the token expired together', async () => {
    const { calls } = fakeApi((token, url) => {
      if (url.endsWith('/v1/auth/refresh')) return json(200, { access_token: A_NEW, expires_in: 43200 });
      return token === A_NEW ? json(200, account) : json(401, EXPIRED.body);
    });
    const client = new AccountClient(API, accountCredential(API));

    await Promise.all([client.account(), client.account(), client.account()]);

    expect(calls.filter((c) => c.url.endsWith('/v1/auth/refresh'))).toHaveLength(1);
  });

  it('does not renew for any 401 other than token_expired', async () => {
    const { calls } = fakeApi(() => json(401, UNKNOWN.body));
    await expect(new AccountClient(API, accountCredential(API)).account()).rejects.toBeInstanceOf(RiftApiError);
    expect(calls.some((c) => c.url.endsWith('/v1/auth/refresh'))).toBe(false);
  });

  it('a second expiry after the renewal is an error, not another renewal', async () => {
    const { calls } = fakeApi((_token, url) => {
      if (url.endsWith('/v1/auth/refresh')) return json(200, { access_token: A_NEW, expires_in: 43200 });
      return json(401, EXPIRED.body);
    });

    await expect(new AccountClient(API, accountCredential(API)).account()).rejects.toMatchObject({ code: 'token_expired' });
    expect(calls.filter((c) => c.url.endsWith('/v1/auth/refresh'))).toHaveLength(1);
  });

  it('a refresh the server refuses ends the sign-in with the hint to sign in again', async () => {
    fakeApi((_token, url) => {
      if (url.endsWith('/v1/auth/refresh')) return json(401, UNKNOWN.body);
      return json(401, EXPIRED.body);
    });

    await expect(new AccountClient(API, accountCredential(API)).account()).rejects.toThrow(/your sign-in has ended. Run: rift login/);
  });

  it('with no refresh token stored, an expired token ends the sign-in too', async () => {
    store.delete(`${API}|@refresh`);
    fakeApi(() => json(401, EXPIRED.body));
    await expect(new AccountClient(API, accountCredential(API)).account()).rejects.toThrow(/your sign-in has ended/);
  });
});
