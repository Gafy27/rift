import { describe, expect, it } from 'vitest';
import {
  DAY_MS,
  agentKeyLifetimeSeconds,
  agentKeyMaxSeconds,
  createAgentRequest,
  keyPolicy,
  minRole,
  renewAgentKeyRequest,
} from '../src/index.js';

const DAY_S = DAY_MS / 1000;

describe('agent key lifetime', () => {
  it('is 30 days by default and 90 days at most', () => {
    expect(keyPolicy.agentKeyDefaultDays).toBe(30);
    expect(keyPolicy.agentKeyMaxDays).toBe(90);
    expect(agentKeyLifetimeSeconds()).toBe(30 * DAY_S);
    expect(agentKeyMaxSeconds).toBe(90 * DAY_S);
  });

  it('an agent is bounded by its owner: the lower of the two roles', () => {
    expect(minRole('write', 'read')).toBe('read');
    expect(minRole('read', 'write')).toBe('read');
    expect(minRole('write', 'admin')).toBe('write');
    expect(minRole('write', 'write')).toBe('write');
  });

  it('create and renew accept only 30d or 90d', () => {
    const make = (expires_in?: number) =>
      createAgentRequest.safeParse({ name: 'bot', role: 'write', ...(expires_in === undefined ? {} : { expires_in }) });
    expect(make().success).toBe(true);
    expect(make(30 * DAY_S).success).toBe(true);
    expect(make(90 * DAY_S).success).toBe(true);
    expect(make(7 * DAY_S).success).toBe(false);
    expect(make(1).success).toBe(false);
    expect(make(0).success).toBe(false);
    expect(renewAgentKeyRequest.safeParse({}).success).toBe(true);
    expect(renewAgentKeyRequest.safeParse({ expires_in: 90 * DAY_S }).success).toBe(true);
    expect(renewAgentKeyRequest.safeParse({ expires_in: 7 * DAY_S }).success).toBe(false);
  });
});

describe('session and rotation timing', () => {
  it('a session lasts 30 minutes, and a replaced key keeps opening sessions for 5 minutes', () => {
    expect(keyPolicy.sessionSeconds).toBe(30 * 60);
    expect(keyPolicy.rotationOverlapSeconds).toBe(5 * 60);
  });

  it('the CLI renews a session before it ends', () => {
    expect(keyPolicy.sessionRenewSeconds).toBeLessThan(keyPolicy.sessionSeconds);
  });
});
