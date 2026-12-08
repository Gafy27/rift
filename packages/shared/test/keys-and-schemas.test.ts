import { describe, expect, it } from 'vitest';
import {
  branchName,
  createAgentRequest,
  generateKey,
  generateSessionToken,
  hashKey,
  isWellFormedKey,
  isWellFormedSessionToken,
  linkRequest,
  maskKey,
  objectPath,
  workspaceSlug,
} from '../src/index.js';

const UPLOAD = '0b8f3c1e-6d2a-4f7b-9c1e-2a5d8e7f1b30';

describe('keys', () => {
  it('generates rk_ + 43 base62 characters', () => {
    const k = generateKey();
    expect(k).toMatch(/^rk_[0-9A-Za-z]{43}$/);
    expect(isWellFormedKey(k)).toBe(true);
  });

  it('never repeats across a few thousand draws', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 5000; i++) seen.add(generateKey());
    expect(seen.size).toBe(5000);
  });

  it('hashes to a 32-byte SHA-256 digest and is deterministic', () => {
    const k = generateKey();
    expect(hashKey(k)).toHaveLength(32);
    expect(hashKey(k).equals(hashKey(k))).toBe(true);
    expect(hashKey(k).equals(hashKey(k + 'x'))).toBe(false);
  });

  it('rejects malformed tokens', () => {
    expect(isWellFormedKey('rk_short')).toBe(false);
    expect(isWellFormedKey('xx_' + 'a'.repeat(43))).toBe(false);
    expect(isWellFormedKey('rk_' + 'a'.repeat(42) + '!')).toBe(false);
  });

  it('masks keys for display', () => {
    const k = generateKey();
    const masked = maskKey(k);
    expect(masked).not.toBe(k);
    expect(masked.startsWith(k.slice(0, 6))).toBe(true);
  });
});

describe('path and name validation', () => {
  it('accepts normal object paths', () => {
    expect(objectPath.safeParse('data/report.csv').success).toBe(true);
    expect(objectPath.safeParse('a').success).toBe(true);
  });

  it('rejects traversal, absolute and empty segments', () => {
    for (const bad of ['/etc/passwd', 'a/../b', 'a//b', './a', 'dir/', 'a\\b', 'a\nb', '']) {
      expect(objectPath.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('accepts agent branch names and rejects bad ones', () => {
    expect(branchName.safeParse('agent/research-bot/topic-1').success).toBe(true);
    expect(branchName.safeParse('alice/notes').success).toBe(true);
    for (const bad of ['a..b', '/leading', 'trailing/', 'a//b', 'x.lock', 'has space']) {
      expect(branchName.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('uses lakeFS repository naming for workspaces', () => {
    expect(workspaceSlug.safeParse('acme-team').success).toBe(true);
    expect(workspaceSlug.safeParse('AB').success).toBe(false);
    expect(workspaceSlug.safeParse('Has_Caps').success).toBe(false);
  });
});

describe('request contracts', () => {
  it('link checksum and size are validated', () => {
    const ok = linkRequest.safeParse({ branch: 'b1', path: 'a.txt', checksum: 'abc', size: 3, upload_id: UPLOAD });
    expect(ok.success).toBe(true);
    expect(linkRequest.safeParse({ ...ok.data, size: -1 }).success).toBe(false);
    expect(linkRequest.safeParse({ ...ok.data, if_match: 'absent' }).success).toBe(true);
  });

  it('link must name the upload it links: a missing or malformed upload_id is refused', () => {
    const body = { branch: 'b1', path: 'a.txt', checksum: 'abc', size: 3 };
    expect(linkRequest.safeParse(body).success).toBe(false);
    expect(linkRequest.safeParse({ ...body, upload_id: 'not-a-uuid' }).success).toBe(false);
  });

  it('an agent cannot be asked to hold the admin role', () => {
    expect(createAgentRequest.safeParse({ name: 'bot', role: 'admin' }).success).toBe(false);
    expect(createAgentRequest.safeParse({ name: 'bot', role: 'write' }).success).toBe(true);
  });

  it('an agent name must fit the branch grammar, since it names the agent/<name>/ branches', () => {
    expect(createAgentRequest.safeParse({ name: 'research-bot', role: 'read' }).success).toBe(true);
    expect(createAgentRequest.safeParse({ name: 'has space', role: 'read' }).success).toBe(false);
    expect(createAgentRequest.safeParse({ name: 'a--b', role: 'read' }).success).toBe(false);
  });

  it('a session token is refused as a space key, and a key as a session token', () => {
    expect(isWellFormedSessionToken(generateSessionToken())).toBe(true);
    expect(isWellFormedKey(generateSessionToken())).toBe(false);
    expect(isWellFormedSessionToken(generateKey())).toBe(false);
  });
});
