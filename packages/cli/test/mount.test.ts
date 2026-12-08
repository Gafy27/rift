import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountSpec, type MountStatus } from '@rift/shared';
import { buildSpec, defaultDir, describeMount, mountDirs } from '../src/cli/mount';

const input = {
  api: 'https://api.example.test',
  space: 'team',
  branch: 'agent/bot/work',
  principal: 'bot',
  mountpoint: '/home/u/work',
  writable: true,
  readOnlyReason: null,
  source: 'agent' as const,
  home: '/home/u/.rift',
};

afterEach(() => vi.unstubAllEnvs());

describe('mount spec (P11.1)', () => {
  it('builds a spec the shared schema accepts, with the credential slots from the CLI', () => {
    const spec = mountSpec.parse(buildSpec(input));
    expect(spec.credentials).toMatchObject({ source: 'agent', account_slot: '@account', refresh_slot: '@refresh', agent_slots: ['@agent', 'team'] });
    expect(spec.rule_files).toEqual(['.riftignore', '.gitignore']);
    expect(spec.settings.cache_bytes).toBe(10 * 1024 ** 3);
  });

  it('takes the cache size from the config when it is set', () => {
    expect(buildSpec({ ...input, cacheBytes: 100 * 1024 ** 2 }).settings.cache_bytes).toBe(100 * 1024 ** 2);
  });

  it('carries the read-only reason when policy denies writes', () => {
    const spec = buildSpec({ ...input, writable: false, readOnlyReason: 'role read cannot write' });
    expect([spec.writable, spec.read_only_reason]).toEqual([false, 'role read cannot write']);
  });

  it('allows http only when RIFT_INSECURE is set', () => {
    expect(buildSpec(input).insecure).toBe(false);
    vi.stubEnv('RIFT_INSECURE', '1');
    expect(buildSpec(input).insecure).toBe(true);
  });

  it('keeps one cache, state per branch and run per mount point', () => {
    const a = mountDirs('/h', { api: 'x', space: 's', branch: 'b', mountpoint: '/m1' });
    const b = mountDirs('/h', { api: 'x', space: 's', branch: 'b', mountpoint: '/m2' });
    expect(a.cache).toBe(b.cache);
    expect(a.state).toBe(b.state);
    expect(a.run).not.toBe(b.run);
  });

  it('puts a branch with slashes in a folder named with dashes', () => {
    expect(defaultDir('agent/bot/work')).toMatch(/agent-bot-work$/);
  });
});

describe('describeMount', () => {
  const status: MountStatus = {
    version: 1,
    pid: 1,
    state: 'ready',
    mountpoint: '/m',
    space: 'team',
    branch: 'main',
    writable: false,
    read_only_reason: 'role read cannot write',
    head: null,
    staged: 2,
    foreign_staged: ['theirs.txt'],
    unsent: [{ path: 'a.txt', since: 1 }],
    conflicts: [{ path: 'b.txt', copy: 'b (conflict T bot).txt', at: 1 }],
    merges: [{ path: 'c.txt', at: 1 }],
    last_commit: null,
    autocommit_note: 'no commit check. Run: rift commit BRANCH',
    updated_at: 1,
  };

  it('lists why it is read-only, what is unsent, the conflict copies and the foreign paths', () => {
    const text = describeMount(status, true).join('\n');
    expect(text).toContain('read-only: role read cannot write');
    expect(text).toContain('unsent save: a.txt');
    expect(text).toContain('conflict copy: b (conflict T bot).txt');
    expect(text).toContain('merged: c.txt');
    expect(text).toContain('theirs.txt staged by someone else');
    expect(text).toContain('Run: rift commit main');
  });

  it('says what to run when the process is gone', () => {
    expect(describeMount(status, false).join('\n')).toContain('Run: rift umount /m');
  });
});
