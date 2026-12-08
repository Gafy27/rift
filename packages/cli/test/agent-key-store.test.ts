import { beforeEach, describe, expect, it, vi } from 'vitest';

// An agent has one key for all its spaces. `rift agent login` stores it in the machine's agent slot. A key an older
// login stored under a space's own name still works for that space, but the agent slot wins when both exist.

const store = vi.hoisted(() => new Map<string, string>());

vi.mock('../src/config', () => ({
  readConfig: async () => ({}),
  loadSecret: async (api: string, slot: string) => store.get(`${api}|${slot}`) ?? null,
  storeSecret: async () => 'file',
  forgetSecret: async () => undefined,
  storedWhere: () => 'the test store',
  ACCOUNT_SLOT: '@account',
  AGENT_SLOT: '@agent',
  REFRESH_SLOT: '@refresh',
}));

import { storedAgentKey } from '../src/cli/context';

const API = 'https://api.example.test';
const MACHINE_KEY = 'rk_' + 'm'.repeat(43);
const OLD_SPACE_KEY = 'rk_' + 'o'.repeat(43);

beforeEach(() => store.clear());

describe('storedAgentKey', () => {
  it('serves every space from the agent slot', async () => {
    store.set(`${API}|@agent`, MACHINE_KEY);
    expect(await storedAgentKey(API, 'demo-1')).toEqual({ key: MACHINE_KEY, slot: '@agent' });
    expect(await storedAgentKey(API, 'demo-2')).toEqual({ key: MACHINE_KEY, slot: '@agent' });
  });

  it('falls back to a key an older login stored for that space, and reports its slot so a rotation writes back there', async () => {
    store.set(`${API}|demo-1`, OLD_SPACE_KEY);
    expect(await storedAgentKey(API, 'demo-1')).toEqual({ key: OLD_SPACE_KEY, slot: 'demo-1' });
    expect(await storedAgentKey(API, 'demo-2')).toBeNull();
  });

  it('prefers the agent slot when both exist', async () => {
    store.set(`${API}|@agent`, MACHINE_KEY);
    store.set(`${API}|demo-1`, OLD_SPACE_KEY);
    expect((await storedAgentKey(API, 'demo-1'))?.key).toBe(MACHINE_KEY);
  });
});
