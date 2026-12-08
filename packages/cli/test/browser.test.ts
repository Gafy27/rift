import { describe, expect, it } from 'vitest';
import { listenForCode } from '../src/browser';

const STATE = 'b'.repeat(32);

describe('listenForCode', () => {
  it('returns the code when the browser comes back with this terminal’s state', async () => {
    const cb = await listenForCode(STATE);
    try {
      const waiting = cb.wait(5_000);
      const res = await fetch(`${cb.url}?code=the-code&state=${STATE}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('You can close this tab and return to your terminal.');
      expect(html).not.toContain('<script');
      expect(await waiting).toBe('the-code');
    } finally {
      cb.close();
    }
  });

  it('refuses a return with another state, and keeps waiting', async () => {
    const cb = await listenForCode(STATE);
    try {
      const waiting = cb.wait(300);
      const res = await fetch(`${cb.url}?code=the-code&state=${'c'.repeat(32)}`);
      expect(res.status).toBe(400);
      await expect(waiting).rejects.toThrow(/run rift login again/);
    } finally {
      cb.close();
    }
  });

  it('answers 404 on any other path', async () => {
    const cb = await listenForCode(STATE);
    try {
      const other = cb.url.replace('/callback', '/elsewhere');
      expect((await fetch(`${other}?code=x&state=${STATE}`)).status).toBe(404);
    } finally {
      cb.close();
    }
  });

  it('listens on 127.0.0.1 only', async () => {
    const cb = await listenForCode(STATE);
    try {
      expect(new URL(cb.url).hostname).toBe('127.0.0.1');
    } finally {
      cb.close();
    }
  });
});
