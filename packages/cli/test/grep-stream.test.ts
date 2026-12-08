import { afterEach, describe, expect, it, vi } from 'vitest';
import { RiftClient, staticCredential } from '../src/client';

// The client reads POST /grep as NDJSON. A line can arrive split across chunks, and a bad line must not pass.

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

const client = new RiftClient('https://api.example.test', 'space', staticCredential('rk_test'));

async function collect(chunks: string[]) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(streamOf(chunks), { status: 200 })));
  const out: unknown[] = [];
  for await (const e of client.grep({ ref: 'main', pattern: 'x', path: '', flags: {} })) out.push(e);
  return out;
}

afterEach(() => vi.unstubAllGlobals());

describe('RiftClient.grep', () => {
  it('joins a line that is split across chunks', async () => {
    const events = await collect([
      '{"type":"match","path":"a.txt","line":1,"te',
      'xt":"x"}\n{"type":"match","path":"b.txt"}\n',
    ]);
    expect(events).toEqual([
      { type: 'match', path: 'a.txt', line: 1, text: 'x' },
      { type: 'match', path: 'b.txt' },
    ]);
  });

  it('rejects a line that does not match the contract', async () => {
    await expect(collect(['{"type":"surprise"}\n'])).rejects.toThrow(/unexpected grep line/);
  });
});
