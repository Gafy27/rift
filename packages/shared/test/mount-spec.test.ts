import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { mountSettings, mountSpec, mountStatus, mountLimits, transferLimits } from '../src';

// packages/fuse reads these two files with serde. They must be what the zod schemas produce, or the Rust side drifts.
const fixture = (name: string) => fileURLToPath(new URL(`../../fuse/tests/fixtures/${name}`, import.meta.url));

const spec = mountSpec.parse({
  version: 1,
  api: 'https://api.example.test',
  insecure: false,
  space: 'team',
  branch: 'agent/bot/work',
  principal: 'bot',
  mountpoint: '/home/user/work',
  writable: true,
  read_only_reason: null,
  credentials: {
    source: 'agent',
    env_var: 'RIFT_KEY',
    config_dir: '/home/user/.config/rift',
    service: 'rift',
    secret_tool: 'secret-tool',
    account_slot: '@account',
    refresh_slot: '@refresh',
    agent_slots: ['@agent', 'team'],
  },
  dirs: { cache: '/home/user/.rift/mount-cache', state: '/home/user/.rift/mounts/state', run: '/home/user/.rift/mounts/run' },
  rule_files: ['.riftignore', '.gitignore'],
  tree_page_size: transferLimits.maxPaths,
  changes_page_size: mountLimits.pageSize,
  settings: mountSettings.parse({}),
});

const status = mountStatus.parse({
  version: 1,
  pid: 4242,
  state: 'ready',
  mountpoint: '/home/user/work',
  space: 'team',
  branch: 'agent/bot/work',
  writable: false,
  read_only_reason: 'role read cannot write',
  head: 'a'.repeat(40),
  staged: 2,
  foreign_staged: ['other.txt'],
  unsent: [{ path: 'a.txt', since: 1 }],
  conflicts: [{ path: 'b.txt', copy: 'b (conflict 20261125T010203Z bot).txt', at: 2 }],
  merges: [{ path: 'c.txt', at: 3 }],
  last_commit: { at: 4, result: 'foreign_staged', count: 2 },
  autocommit_note: 'server too old',
  updated_at: 5,
});

function matches(name: string, value: unknown): void {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (process.env.UPDATE_FIXTURES) writeFileSync(fixture(name), text);
  expect(readFileSync(fixture(name), 'utf8'), `${name} is stale; run UPDATE_FIXTURES=1 npm test -w @rift/shared`).toBe(text);
}

describe('mount spec (P11.1 C1)', () => {
  it('matches the fixture the Rust side parses', () => matches('spec.json', spec));
  it('status matches the fixture the Rust side writes', () => matches('status.json', status));

  it('refuses a field the Rust side does not know', () => {
    expect(mountSpec.safeParse({ ...spec, extra: 1 }).success).toBe(false);
  });

  it('the settings defaults agree with the spec text', () => {
    const s = mountSettings.parse({});
    expect(s.poll_ms).toBe(3000);
    expect(s.cache_bytes).toBe(10 * 1024 ** 3);
    expect(s.autocommit_delay_ms).toBe(10_000);
    expect(s.junk_patterns).toContain('4913');
    expect(s.junk_patterns).toContain('\\#*#');
  });

  it('a page is never larger than its route allows', () => {
    expect(() => mountSpec.parse({ ...spec, tree_page_size: transferLimits.maxPaths + 1 })).toThrow();
  });
});
