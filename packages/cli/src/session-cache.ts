import { createHash } from 'node:crypto';
import { z } from 'zod';
import { forgetSecret, loadSecret, sessionSlot, storeSecret } from './config';

// An agent's session token is kept between commands, in the same secret store as the keys (OS keychain, else the 0600
// credentials file), in one slot per API and space. It never goes in config.json or a clone, and is never printed.

/** A session token and the time it ends (ms since the epoch). */
export interface Session {
  token: string;
  endsAt: number;
}

/** Where an agent credential keeps its session between processes. `keyHash` names the key that minted it. */
export interface SessionCache {
  /** The kept session, or null when there is none, it is unreadable, or another key minted it. */
  load(keyHash: string): Promise<Session | null>;
  save(keyHash: string, session: Session): Promise<void>;
  drop(): Promise<void>;
}

const stored = z.object({ token: z.string().min(1), ends_at: z.number().int(), key_hash: z.string().min(1) });

/** The key itself is never stored beside the session; its hash only tells whether the session is this key's. */
export const keyHash = (key: string): string => createHash('sha256').update(key).digest('hex');

export function sessionCache(api: string, space: string): SessionCache {
  const slot = sessionSlot(space);
  return {
    async load(hash) {
      const raw = await loadSecret(api, slot).catch(() => null);
      if (!raw) return null;
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        return null;
      }
      const parsed = stored.safeParse(value);
      return parsed.success && parsed.data.key_hash === hash ? { token: parsed.data.token, endsAt: parsed.data.ends_at } : null;
    },
    // A cache that cannot be written (read-only home, no keychain) costs a mint on the next command, not a failure.
    async save(hash, session) {
      const value = JSON.stringify({ token: session.token, ends_at: session.endsAt, key_hash: hash });
      await storeSecret(api, slot, value).catch(() => undefined);
    },
    // Not swallowed: a session that could not be forgotten would be sent again, so the failure is shown.
    async drop() {
      await forgetSecret(api, slot);
    },
  };
}

/** Forgets the kept session of a space, when its key is replaced or removed. */
export function forgetSession(api: string, space: string): Promise<void> {
  return sessionCache(api, space).drop();
}
