import { describe, expect, it } from 'vitest';
import { type Actor, authorize, BRANCH_PROTECTION_ENABLED } from '../src/index.js';

const human = (role: Actor['role'], id = 'h1'): Actor => ({ principalId: id, kind: 'human', name: id, role });
const agent = (role: Actor['role'], name = 'bot', id = 'a1'): Actor => ({ principalId: id, kind: 'agent', name, role });

describe('role matrix (spec section 6)', () => {
  it('read can read but not write', () => {
    expect(authorize(human('read'), 'tree_list').allowed).toBe(true);
    expect(authorize(human('read'), 'download_url').allowed).toBe(true);
    expect(authorize(human('read'), 'log').allowed).toBe(true);
    expect(authorize(human('read'), 'upload_url', { branch: 'feature' }).allowed).toBe(false);
    expect(authorize(human('read'), 'commit', { branch: 'feature' }).allowed).toBe(false);
    expect(authorize(human('read'), 'merge', { branch: 'feature' }).allowed).toBe(false);
  });

  it('write can upload, commit and merge into non-protected branches', () => {
    expect(authorize(human('write'), 'upload_url', { branch: 'feature' }).allowed).toBe(true);
    expect(authorize(human('write'), 'link', { branch: 'feature' }).allowed).toBe(true);
    expect(authorize(human('write'), 'object_delete', { branch: 'feature' }).allowed).toBe(true);
    expect(authorize(human('write'), 'commit', { branch: 'feature' }).allowed).toBe(true);
    expect(authorize(human('write'), 'merge', { branch: 'feature' }).allowed).toBe(true);
    expect(authorize(human('write'), 'branch_create').allowed).toBe(true);
  });

  it.skipIf(!BRANCH_PROTECTION_ENABLED)('only a human admin writes to main, directly or by merge; nobody deletes it', () => {
    expect(authorize(human('admin'), 'upload_url', { branch: 'main' }).allowed).toBe(true);
    expect(authorize(human('admin'), 'link', { branch: 'main' }).allowed).toBe(true);
    expect(authorize(human('admin'), 'commit', { branch: 'main' }).allowed).toBe(true);
    expect(authorize(human('admin'), 'merge', { branch: 'main' }).allowed).toBe(true);
    expect(authorize(human('write'), 'commit', { branch: 'main' }).allowed).toBe(false);
    expect(authorize(human('write'), 'link', { branch: 'main' }).allowed).toBe(false);
    expect(authorize(human('write'), 'merge', { branch: 'main' }).allowed).toBe(false);
    expect(authorize(agent('write'), 'commit', { branch: 'main' }).allowed).toBe(false);
    expect(authorize(agent('write'), 'merge', { branch: 'main' }).allowed).toBe(false);
    expect(authorize(human('admin'), 'branch_delete', { branch: 'main' }).allowed).toBe(false);
  });

  it('only human admins delete branches', () => {
    expect(authorize(human('admin'), 'branch_delete', { branch: 'feature' }).allowed).toBe(true);
    expect(authorize(human('write'), 'branch_delete', { branch: 'feature' }).allowed).toBe(false);
  });
});

describe('agents (spec section 4)', () => {
  it('an agent row holding the admin role is denied for every action', () => {
    expect(authorize(agent('admin'), 'whoami').allowed).toBe(false);
    expect(authorize(agent('admin'), 'tree_list').allowed).toBe(false);
  });

  it('an agent can do ordinary writes on its own branch', () => {
    expect(authorize(agent('write'), 'commit', { branch: 'agent/bot/topic' }).allowed).toBe(true);
    expect(authorize(agent('read'), 'commit', { branch: 'agent/bot/topic' }).allowed).toBe(false);
  });
});

describe('agent branch namespace (agent/<name>/ only)', () => {
  const bot = agent('write', 'bot');

  it('an agent creates branches only under its own agent/<name>/, with a segment after it', () => {
    expect(authorize(bot, 'branch_create', { branch: 'agent/bot/t1' }).allowed).toBe(true);
    expect(authorize(bot, 'branch_create', { branch: 'agent/bot/deep/t1' }).allowed).toBe(true);
    expect(authorize(bot, 'branch_create', { branch: 'instinct' }).allowed).toBe(false);
    expect(authorize(bot, 'branch_create', { branch: 'agent/other/t1' }).allowed).toBe(false);
    expect(authorize(bot, 'branch_create', { branch: 'agent/bo/t1' }).allowed).toBe(false);
    expect(authorize(bot, 'branch_create', { branch: 'agent/bot' }).allowed).toBe(false);
  });

  it('an agent deletes only its own branches, never main or another agent', () => {
    expect(authorize(bot, 'branch_delete', { branch: 'agent/bot/t1' }).allowed).toBe(true);
    expect(authorize(bot, 'branch_delete', { branch: 'instinct' }).allowed).toBe(false);
    expect(authorize(bot, 'branch_delete', { branch: 'agent/other/t1' }).allowed).toBe(false);
    expect(authorize(bot, 'branch_delete', { branch: 'main' }).allowed).toBe(false);
    expect(authorize(bot, 'branch_delete').allowed).toBe(false);
  });

  it('an agent with only read may not create or delete', () => {
    expect(authorize(agent('read', 'bot'), 'branch_create', { branch: 'agent/bot/t1' }).allowed).toBe(false);
    expect(authorize(agent('read', 'bot'), 'branch_delete', { branch: 'agent/bot/t1' }).allowed).toBe(false);
  });

  it.skipIf(!BRANCH_PROTECTION_ENABLED)('humans create any valid name; a human admin deletes any unprotected branch; a human writer cannot delete', () => {
    expect(authorize(human('write'), 'branch_create', { branch: 'instinct' }).allowed).toBe(true);
    expect(authorize(human('admin'), 'branch_delete', { branch: 'instinct' }).allowed).toBe(true);
    expect(authorize(human('admin'), 'branch_delete', { branch: 'main' }).allowed).toBe(false);
    expect(authorize(human('write'), 'branch_delete', { branch: 'agent/bot/t1' }).allowed).toBe(false);
  });

  it('gives the spec refusal text', () => {
    const d = authorize(bot, 'branch_create', { branch: 'instinct' });
    expect(d).toEqual({ allowed: false, reason: 'agents may only create or delete branches under agent/bot/' });
  });
});
