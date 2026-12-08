import { describe, expect, it, vi } from 'vitest';

// A lakeFS call has a deadline. The HTTP layer is stubbed to never answer, and the call must fail at
// RIFT_LAKEFS_TIMEOUT_MS instead of waiting. No database is needed.

vi.hoisted(() => {
  Object.assign(process.env, {
    DATABASE_URL: 'postgres://unused@127.0.0.1:1/rift_test',
    LAKEFS_ENDPOINT: 'http://lakefs.invalid:8000',
    LAKEFS_ACCESS_KEY_ID: 'unused',
    LAKEFS_SECRET_ACCESS_KEY: 'unused',
    RIFT_PUBLIC_URL: 'https://api.example.test',
    GOOGLE_CLIENT_ID: 'unused',
    GOOGLE_CLIENT_SECRET: 'unused',
    SMTP_HOST: 'smtp.invalid',
    SMTP_PORT: '465',
    SMTP_USER: 'unused',
    SMTP_PASS: 'unused',
    MAIL_FROM: 'unused@example.test',
    RIFT_S3_BUCKET: 'rift-test-bucket',
    RIFT_LAKEFS_TIMEOUT_MS: '50',
  });
});

vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  // A request that stops answering: it ends only when its signal aborts.
  fetch: (_url: string, init: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    }),
}));

describe('lakeFS calls have a deadline', () => {
  it('a call that never answers fails with a timeout at RIFT_LAKEFS_TIMEOUT_MS', async () => {
    const { lakefs } = await import('../lib/lakefs');
    const started = Date.now();
    const err = await lakefs.createRepository('demo', 's3://rift-test-bucket/demo/', 'main').catch((e: unknown) => e);
    expect((err as Error).name).toBe('TimeoutError');
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
