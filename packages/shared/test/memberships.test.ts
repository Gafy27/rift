import { describe, expect, it } from 'vitest';
import {
  addMemberRequest,
  createSpaceResponse,
  errorBody,
  listSpacesResponse,
  memberView,
  refreshRequest,
  refreshResponse,
  setMemberRoleRequest,
  signInResponse,
  ACCESS_TOKEN_SECONDS,
  generateAccessToken,
  generateRefreshToken,
} from '../src';

const ID = '7b9b9d62-7a0e-4a77-9a48-3b0f1c1d2e3f';
const NOW = '2026-11-21T10:00:00.000Z';

describe('sign-in and refresh shapes', () => {
  const account = { id: ID, name: 'ana', email: 'ana@example.com' };

  it('a sign-in carries an access token, its lifetime and a refresh token', () => {
    const ok = signInResponse.safeParse({
      account,
      access_token: generateAccessToken(),
      expires_in: ACCESS_TOKEN_SECONDS,
      refresh_token: generateRefreshToken(),
    });
    expect(ok.success).toBe(true);
  });

  it('a sign-in refuses a space key where an access token belongs', () => {
    const bad = signInResponse.safeParse({
      account,
      access_token: 'rk_' + 'a'.repeat(43),
      expires_in: ACCESS_TOKEN_SECONDS,
      refresh_token: generateRefreshToken(),
    });
    expect(bad.success).toBe(false);
  });

  it('a refresh request must carry a refresh token, not an access token', () => {
    expect(refreshRequest.safeParse({ refresh_token: generateRefreshToken() }).success).toBe(true);
    expect(refreshRequest.safeParse({ refresh_token: generateAccessToken() }).success).toBe(false);
  });

  it('a refresh answer is a new access token with the same lifetime', () => {
    expect(refreshResponse.safeParse({ access_token: generateAccessToken(), expires_in: ACCESS_TOKEN_SECONDS }).success).toBe(true);
    expect(refreshResponse.safeParse({ access_token: generateAccessToken(), expires_in: 90 * 86400 }).success).toBe(false);
  });

  it('token_expired is an error code, so the client can tell it from an unknown token', () => {
    expect(errorBody.safeParse({ code: 'token_expired', message: 'access token expired' }).success).toBe(true);
  });
});

describe('spaces and members', () => {
  it('a space in a listing carries the role the person has in it', () => {
    const ok = listSpacesResponse.safeParse({
      results: [{ slug: 'demo-1', role: 'read', created_at: NOW }],
    });
    expect(ok.success).toBe(true);
    expect(listSpacesResponse.safeParse({ results: [{ slug: 'demo-1', created_at: NOW }] }).success).toBe(false);
  });

  it('creating a space returns the space and no key', () => {
    const ok = createSpaceResponse.parse({ space: { slug: 'demo-1', role: 'admin', created_at: NOW } });
    expect(ok).not.toHaveProperty('token');
    expect(createSpaceResponse.safeParse({ space: { slug: 'demo-1', role: 'admin', created_at: NOW }, token: 'rk_x' }).success).toBe(true);
  });

  it('adding a member normalises the address and needs a role', () => {
    const r = addMemberRequest.parse({ email: 'Ana@Example.COM', role: 'write' });
    expect(r.email).toBe('ana@example.com');
    expect(addMemberRequest.safeParse({ email: 'ana@example.com' }).success).toBe(false);
    expect(addMemberRequest.safeParse({ email: 'not-an-address', role: 'read' }).success).toBe(false);
  });

  it('a role change names one of the three roles', () => {
    expect(setMemberRoleRequest.safeParse({ role: 'admin' }).success).toBe(true);
    expect(setMemberRoleRequest.safeParse({ role: 'owner' }).success).toBe(false);
  });

  it('a member lists an email (or none, for a person who has never signed in), a role and a kind', () => {
    expect(memberView.safeParse({ email: 'ana@example.com', role: 'read', kind: 'human' }).success).toBe(true);
    expect(memberView.safeParse({ email: null, role: 'read', kind: 'human' }).success).toBe(true);
    expect(memberView.safeParse({ email: 'ana@example.com', role: 'read', kind: 'robot' }).success).toBe(false);
  });
});
