import { describe, expect, it } from 'vitest';
import { downloadUrlRequest, downloadUrlResponse, inlineLimits, putRequest } from '../src';

const B64 = Buffer.from('hello').toString('base64');
const branch = 'agent/bot/topic';

describe('inlineLimits (P2.12)', () => {
  it('defaults: 1 MiB inline put, 1.5 MiB request cap, 64 KiB inline cat', () => {
    expect(inlineLimits).toEqual({ putMaxBytes: 1024 * 1024, putMaxRequestBytes: 1536 * 1024, catMaxBytes: 64 * 1024 });
  });

  it('the request cap holds the base64 of the largest inline put', () => {
    expect(inlineLimits.putMaxRequestBytes).toBeGreaterThanOrEqual(Math.ceil(inlineLimits.putMaxBytes / 3) * 4);
  });
});

describe('putRequest', () => {
  it('accepts base64 content, with or without if_match', () => {
    expect(putRequest.parse({ branch, path: 'a.txt', content_base64: B64 })).toEqual({ branch, path: 'a.txt', content_base64: B64 });
    expect(putRequest.parse({ branch, path: 'a.txt', content_base64: B64, if_match: 'absent' }).if_match).toBe('absent');
    expect(putRequest.parse({ branch, path: 'a.txt', content_base64: B64, if_match: 'c0ffee' }).if_match).toBe('c0ffee');
  });

  it('accepts empty content: a zero-byte file', () => {
    expect(putRequest.parse({ branch, path: 'empty.txt', content_base64: '' }).content_base64).toBe('');
  });

  it('refuses content that is not base64, and an if_match that is neither absent nor a checksum', () => {
    expect(putRequest.safeParse({ branch, path: 'a.txt', content_base64: 'not base64!' }).success).toBe(false);
    expect(putRequest.safeParse({ branch, path: 'a.txt', content_base64: B64, if_match: '' }).success).toBe(false);
    expect(putRequest.safeParse({ branch: 'main/', path: 'a.txt', content_base64: B64 }).success).toBe(false);
  });
});

describe('downloadUrlRequest and downloadUrlResponse (P2.12)', () => {
  it('inline defaults to false', () => {
    expect(downloadUrlRequest.parse({ ref: 'main', path: 'a.txt' }).inline).toBe(false);
  });

  it('a response is either a URL or the bytes, and nothing else', () => {
    expect(downloadUrlResponse.safeParse({ url: 'https://s3.example/x', expires_at: 1_900_000_000 }).success).toBe(true);
    expect(downloadUrlResponse.safeParse({ content_base64: B64 }).success).toBe(true);
    expect(downloadUrlResponse.safeParse({}).success).toBe(false);
    expect(downloadUrlResponse.safeParse({ content_base64: 'not base64!' }).success).toBe(false);
  });
});
