import { afterEach, expect, it, vi } from 'vitest';
import { GET } from '../app/v1/health/route';

afterEach(() => vi.unstubAllEnvs());

it('reports the commit the image was built from', async () => {
  vi.stubEnv('RIFT_BUILD_COMMIT', 'abc1234');
  expect(await GET().json()).toEqual({ ok: true, service: 'rift-api', version: 'abc1234' });
});
