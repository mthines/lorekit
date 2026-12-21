import { describe, it, expect } from 'vitest';
import { measureResponseBody } from './response-size';

describe('measureResponseBody', () => {
  it('counts bytes, not characters', async () => {
    // 'héllo — 日本' is 10 characters but 17 UTF-8 bytes (é=2, —=3, 日=3, 本=3).
    // A `.length` shortcut reports 10 and under-counts egress for any non-ASCII body.
    const { bytes } = await measureResponseBody(new Response('héllo — 日本'));
    expect(bytes).toBe(17);
  });

  it('hands back a body the caller can still send, byte for byte', async () => {
    const { body } = await measureResponseBody(new Response('{"a":"é"}'));
    expect(await new Response(body).text()).toBe('{"a":"é"}');
  });

  it('reports a bodiless response (204/304/HEAD) as zero bytes', async () => {
    const res = new Response(null, { status: 204 });
    expect(await measureResponseBody(res)).toEqual({ bytes: 0, body: null });
  });

  it('leaves an event stream unread and unmeasured', async () => {
    const res = new Response('data: x\n\n', { headers: { 'content-type': 'text/event-stream' } });
    const { bytes, body } = await measureResponseBody(res);
    expect(bytes).toBeNull();
    expect(res.bodyUsed).toBe(false);
    expect(await new Response(body).text()).toBe('data: x\n\n');
  });
});
