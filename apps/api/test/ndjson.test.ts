import { describe, expect, it } from 'vitest';
import { ndjsonResponse } from '../lib/http';

async function* events(items: unknown[], failAfter?: number) {
  for (const [i, item] of items.entries()) {
    if (i === failAfter) throw new Error('boom');
    yield item;
  }
}

describe('ndjsonResponse', () => {
  it('writes one JSON object per line and settles once with no error', async () => {
    let settled: { called: boolean; error?: unknown } = { called: false };
    const res = ndjsonResponse(events([{ a: 1 }, { b: 'x' }]), (error) => {
      settled = { called: true, error };
    });
    expect(res.headers.get('Content-Type')).toBe('application/x-ndjson');
    expect(await res.text()).toBe('{"a":1}\n{"b":"x"}\n');
    expect(settled).toEqual({ called: true, error: undefined });
  });

  it('settles with the error when the stream fails, so the audit row records it', async () => {
    let failure: unknown;
    const res = ndjsonResponse(events([{ a: 1 }, { b: 2 }], 1), (error) => {
      failure = error;
    });
    await expect(res.text()).rejects.toThrow('boom');
    expect((failure as Error).message).toBe('boom');
  });

  it('settles when the client cancels', async () => {
    let settled = false;
    const res = ndjsonResponse(events([{ a: 1 }, { b: 2 }, { c: 3 }]), () => {
      settled = true;
    });
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(settled).toBe(true);
  });
});
