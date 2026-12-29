import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PREVIEW_IMAGE_MAX_BYTES, PREVIEW_SCHEME, PREVIEW_STREAM_TOKEN_MAX } from '../src/shared/preview';
import { PreviewStreamRegistry, issuePreviewStream } from '../src/main/preview-stream';

let temp: string;
const PNG_1X1 = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');

function pathResolver(files: Record<string, string>) {
  return async (_sid: string, rel: string) => {
    const file = files[rel];
    if (!file) throw new Error('missing test file');
    return file;
  };
}

beforeAll(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-preview-stream-'));
  fs.writeFileSync(path.join(temp, 'shot.png'), PNG_1X1);
  fs.writeFileSync(path.join(temp, 'fake.png'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const huge = Buffer.from(PNG_1X1.subarray(0, 24));
  huge.writeUInt32BE(6400, 16);
  huge.writeUInt32BE(6400, 20);
  fs.writeFileSync(path.join(temp, 'huge-pixels.png'), huge);
  fs.writeFileSync(path.join(temp, 'too-big.png'), PNG_1X1);
  fs.truncateSync(path.join(temp, 'too-big.png'), PREVIEW_IMAGE_MAX_BYTES + 1);
  fs.writeFileSync(path.join(temp, 'clip.mp4'), Buffer.from([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70, 0, 0]));
  fs.writeFileSync(
    path.join(temp, 'clip.wav'),
    Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(8)]),
  );
  fs.writeFileSync(path.join(temp, 'fake.mp4'), 'not a video');
  fs.writeFileSync(path.join(temp, 'note.txt'), 'plain text');
});
afterAll(() => {
  fs.rmSync(temp, { recursive: true, force: true });
});

describe('preview stream tokens', () => {
  it('serves images and media with full, suffix, open and bounded ranges', async () => {
    const registry = new PreviewStreamRegistry();
    const resolver = pathResolver({
      'shot.png': path.join(temp, 'shot.png'),
      'clip.mp4': path.join(temp, 'clip.mp4'),
      'clip.wav': path.join(temp, 'clip.wav'),
    });
    const image = await issuePreviewStream(registry, resolver, 's1', 'shot.png');
    expect(image.url.startsWith(`${PREVIEW_SCHEME}://stream/`)).toBe(true);
    expect(image.mimeType).toBe('image/png');
    expect(image.sizeBytes).toBe(PNG_1X1.length);

    const full = await registry.handle(new Request(image.url));
    expect(full.status).toBe(200);
    expect(full.headers.get('content-type')).toBe('image/png');
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(full.headers.get('cache-control')).toBe('no-store');
    expect(full.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await full.arrayBuffer()).equals(PNG_1X1)).toBe(true);

    const range = await registry.handle(new Request(image.url, { headers: { range: 'bytes=2-5' } }));
    expect(range.status).toBe(206);
    expect(range.headers.get('content-range')).toBe(`bytes 2-5/${PNG_1X1.length}`);
    expect(range.headers.get('content-length')).toBe('4');
    expect(Buffer.from(await range.arrayBuffer()).equals(PNG_1X1.subarray(2, 6))).toBe(true);

    const suffix = await registry.handle(new Request(image.url, { headers: { range: 'bytes=-4' } }));
    expect(suffix.status).toBe(206);
    expect(Buffer.from(await suffix.arrayBuffer()).equals(PNG_1X1.subarray(-4))).toBe(true);

    const open = await registry.handle(new Request(image.url, { headers: { range: 'bytes=5-' } }));
    expect(open.status).toBe(206);
    expect(Buffer.from(await open.arrayBuffer()).equals(PNG_1X1.subarray(5))).toBe(true);

    const head = await registry.handle(new Request(image.url, { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String(PNG_1X1.length));
    expect(await head.text()).toBe('');

    const headRange = await registry.handle(
      new Request(image.url, { method: 'HEAD', headers: { range: 'bytes=0-1' } }),
    );
    expect(headRange.status).toBe(206);
    expect(await headRange.text()).toBe('');

    const post = await registry.handle(new Request(image.url, { method: 'POST' }));
    expect(post.status).toBe(405);

    const malformed = await registry.handle(new Request(image.url, { headers: { range: 'bytes=abc' } }));
    expect(malformed.status).toBe(416);
    const beyond = await registry.handle(new Request(image.url, { headers: { range: 'bytes=999-' } }));
    expect(beyond.status).toBe(416);
    expect(beyond.headers.get('content-range')).toBe(`bytes */${PNG_1X1.length}`);

    const media = await issuePreviewStream(registry, resolver, 's1', 'clip.mp4');
    expect(media.mimeType).toBe('video/mp4');
    const video = await registry.handle(new Request(media.url));
    expect(video.status).toBe(200);
    expect(video.headers.get('content-type')).toBe('video/mp4');
    const wav = await issuePreviewStream(registry, resolver, 's1', 'clip.wav');
    expect(wav.mimeType).toBe('audio/wav');
  });

  it('rejects unknown tokens, wrong schemes, replaced files and expired tokens', async () => {
    let now = 1000;
    const registry = new PreviewStreamRegistry({ ttlMs: 100, now: () => now });
    const resolver = pathResolver({ 'shot.png': path.join(temp, 'shot.png') });
    const issued = await issuePreviewStream(registry, resolver, 's1', 'shot.png');
    const token = new URL(issued.url).pathname.slice(1);
    expect(token).toMatch(/^[0-9a-f]+$/);

    expect((await registry.handle(new Request(`${PREVIEW_SCHEME}://stream/${'0'.repeat(32)}`))).status).toBe(404);
    expect((await registry.handle(new Request(`https://stream/${token}`))).status).toBe(404);
    expect((await registry.handle(new Request(`${PREVIEW_SCHEME}://elsewhere/${token}`))).status).toBe(404);
    expect((await registry.handle(new Request(`${PREVIEW_SCHEME}://stream/not-hex`))).status).toBe(404);

    now += 150;
    expect((await registry.handle(new Request(issued.url))).status).toBe(404);

    now += 1000;
    const dynamicRegistry = new PreviewStreamRegistry();
    const replacedSource = path.join(temp, 'replace-source.png');
    fs.writeFileSync(replacedSource, PNG_1X1);
    const dynamic = await issuePreviewStream(dynamicRegistry, async () => replacedSource, 's1', 'replace-target.png');
    fs.renameSync(replacedSource, path.join(temp, 'replace-target.png'));
    expect((await dynamicRegistry.handle(new Request(dynamic.url))).status).toBe(404);
  });

  it('caps token LRU size', async () => {
    const registry = new PreviewStreamRegistry({ maxEntries: 2, ttlMs: 60_000 });
    const entries = Array.from({ length: 3 }, (_, i) => ({
      path: path.join(temp, 'shot.png'),
      dev: 1,
      ino: i + 1,
      size: 10,
      mimeType: 'image/png',
      kind: 'image' as const,
      maxBytes: PREVIEW_IMAGE_MAX_BYTES,
    }));
    const tokens = entries.map((entry) => registry.mint(entry));
    expect(registry.get(tokens[0])).toBeNull();
    expect(registry.get(tokens[1])).not.toBeNull();
    expect(registry.get(tokens[2])).not.toBeNull();
    expect(PREVIEW_STREAM_TOKEN_MAX).toBe(128);
  });

  it('validates extension, magic, pixels and size before minting', async () => {
    const registry = new PreviewStreamRegistry();
    const resolver = pathResolver({
      'fake.png': path.join(temp, 'fake.png'),
      'huge-pixels.png': path.join(temp, 'huge-pixels.png'),
      'too-big.png': path.join(temp, 'too-big.png'),
      'fake.mp4': path.join(temp, 'fake.mp4'),
      'clip.mp4': path.join(temp, 'clip.mp4'),
      'note.txt': path.join(temp, 'note.txt'),
    });
    await expect(issuePreviewStream(registry, resolver, 's1', 'fake.png')).rejects.toThrow(/Unsupported image/);
    await expect(issuePreviewStream(registry, resolver, 's1', 'huge-pixels.png')).rejects.toThrow(/too many pixels/);
    await expect(issuePreviewStream(registry, resolver, 's1', 'too-big.png')).rejects.toThrow(/too large/);
    await expect(issuePreviewStream(registry, resolver, 's1', 'fake.mp4')).rejects.toThrow(/Unsupported media/);
    await expect(issuePreviewStream(registry, resolver, 's1', 'note.txt')).rejects.toThrow(/Not a streamable preview/);
    await expect(issuePreviewStream(registry, resolver, 's1', 'clip.mp4')).resolves.toMatchObject({
      mimeType: 'video/mp4',
    });
  });
});
