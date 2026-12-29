import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PREVIEW_IMAGE_MAX_BYTES,
  PREVIEW_LOCAL_CONFIRM_MAX,
  PREVIEW_LOCAL_CONFIRM_TTL_MS,
  PREVIEW_SCHEME,
  PREVIEW_STREAM_TOKEN_MAX,
  type PreviewLocalInfo,
  type PreviewStreamInfo,
} from '../src/shared/preview';
import { ConfirmedLocalFiles, PreviewStreamRegistry, issuePreviewStream } from '../src/main/preview-stream';

let temp: string;
const PNG_1X1 = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');

function infoFor(filePath: string, kind: 'image' | 'media' = 'image', mimeType = 'image/png'): PreviewStreamInfo {
  const realPath = fs.realpathSync(filePath);
  const stat = fs.statSync(realPath);
  return { realPath, dev: stat.dev, ino: stat.ino, size: stat.size, kind, mimeType };
}

function localInfo(realPath: string, extra: Partial<PreviewLocalInfo> = {}): PreviewLocalInfo {
  const stat = fs.statSync(realPath);
  return {
    realPath,
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    kind: 'image',
    mimeType: 'image/png',
    streamable: true,
    ...extra,
  };
}

beforeAll(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-preview-stream-'));
  fs.writeFileSync(path.join(temp, 'shot.png'), PNG_1X1);
  fs.writeFileSync(path.join(temp, 'other.png'), PNG_1X1);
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
    const image = issuePreviewStream(registry, infoFor(path.join(temp, 'shot.png')));
    expect(image.url.startsWith(`${PREVIEW_SCHEME}://stream/`)).toBe(true);
    expect(image.mimeType).toBe('image/png');
    expect(image.sizeBytes).toBe(PNG_1X1.length);

    const full = await registry.handle(new Request(image.url));
    expect(full.status).toBe(200);
    expect(full.headers.get('content-type')).toBe('image/png');
    expect(full.headers.get('content-length')).toBe(String(PNG_1X1.length));
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(full.headers.get('cache-control')).toBe('no-store');
    expect(full.headers.get('x-content-type-options')).toBe('nosniff');
    const fullBytes = Buffer.from(await full.arrayBuffer());
    expect(fullBytes.length).toBe(image.sizeBytes);
    expect(fullBytes.equals(PNG_1X1)).toBe(true);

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

    const media = issuePreviewStream(registry, infoFor(path.join(temp, 'clip.mp4'), 'media', 'video/mp4'));
    expect(media.mimeType).toBe('video/mp4');
    const video = await registry.handle(new Request(media.url));
    expect(video.status).toBe(200);
    expect(video.headers.get('content-type')).toBe('video/mp4');
    const wav = issuePreviewStream(registry, infoFor(path.join(temp, 'clip.wav'), 'media', 'audio/wav'));
    expect(wav.mimeType).toBe('audio/wav');
  });

  it('rejects unknown tokens, wrong schemes, replaced or grown files and expired tokens', async () => {
    let now = 1000;
    const registry = new PreviewStreamRegistry({ ttlMs: 100, now: () => now });
    const issued = issuePreviewStream(registry, infoFor(path.join(temp, 'shot.png')));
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
    const replacedTarget = path.join(temp, 'replace-target.png');
    fs.writeFileSync(replacedSource, PNG_1X1);
    const dynamic = issuePreviewStream(dynamicRegistry, infoFor(replacedSource));
    fs.renameSync(replacedSource, replacedTarget);
    expect((await dynamicRegistry.handle(new Request(dynamic.url))).status).toBe(404);

    const growingSource = path.join(temp, 'grow.png');
    fs.writeFileSync(growingSource, PNG_1X1);
    const growingInfo = infoFor(growingSource);
    const growing = issuePreviewStream(dynamicRegistry, growingInfo);
    fs.appendFileSync(growingSource, Buffer.from([1]));
    // The stream is bound to the validated size; a grown file no longer matches the token.
    expect((await dynamicRegistry.handle(new Request(growing.url))).status).toBe(404);

    const samePath = path.join(temp, 'replaced.png');
    fs.writeFileSync(samePath, PNG_1X1);
    const samePathToken = issuePreviewStream(dynamicRegistry, infoFor(samePath));
    const replacement = path.join(temp, 'replaced-new.png');
    fs.writeFileSync(replacement, PNG_1X1);
    fs.renameSync(replacement, samePath);
    // Same realpath and size, but a different inode, must not reuse the token.
    expect((await dynamicRegistry.handle(new Request(samePathToken.url))).status).toBe(404);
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

  it('mints only from a matching agent identity and rechecks realpath/dev/ino/size', () => {
    const registry = new PreviewStreamRegistry();
    const source = path.join(temp, 'shot.png');
    const other = path.join(temp, 'other.png');
    expect(() => issuePreviewStream(registry, { ...infoFor(source), size: PREVIEW_IMAGE_MAX_BYTES + 1 })).toThrow(
      /too large/i,
    );
    expect(() => issuePreviewStream(registry, { ...infoFor(source), ino: infoFor(other).ino })).toThrow(/changed/i);
    expect(() => issuePreviewStream(registry, { ...infoFor(source), dev: infoFor(source).dev + 1 })).toThrow(
      /changed/i,
    );
    expect(() => issuePreviewStream(registry, { ...infoFor(source), size: infoFor(source).size + 1 })).toThrow(
      /changed/i,
    );
    const link = path.join(temp, 'link.png');
    fs.symlinkSync(source, link);
    expect(() => issuePreviewStream(registry, { ...infoFor(source), realPath: link })).toThrow(/path changed/i);
    // No absolute path leaks in the errors main returns to the renderer.
    let message = '';
    try {
      issuePreviewStream(registry, { ...infoFor(source), ino: 1 });
    } catch (err) {
      message = String((err as Error).message);
    }
    expect(message).toMatch(/changed/i);
    expect(message).not.toContain(temp);
  });
});

describe('confirmed local files', () => {
  it('bounds the realpath LRU and expires entries after the TTL', () => {
    let now = 100;
    const confirmed = new ConfirmedLocalFiles({ maxEntries: 2, ttlMs: 100, now: () => now });
    const a = localInfo(fs.realpathSync(path.join(temp, 'shot.png')), { realPath: '/real/a' });
    const b = localInfo(fs.realpathSync(path.join(temp, 'shot.png')), { realPath: '/real/b' });
    const c = localInfo(fs.realpathSync(path.join(temp, 'shot.png')), { realPath: '/real/c' });
    expect(confirmed.get('/real/unconfirmed')).toBeNull();
    expect(confirmed.remember(a).expiresAt).toBe(200);
    confirmed.remember(b);
    expect(confirmed.get('/real/a')?.realPath).toBe('/real/a');
    // Touch made b least recently used, so remembering c evicts it.
    confirmed.remember(c);
    expect(confirmed.get('/real/b')).toBeNull();
    expect(confirmed.get('/real/a')).not.toBeNull();
    expect(confirmed.size).toBe(2);
    now += 101;
    expect(confirmed.get('/real/a')).toBeNull();
    expect(confirmed.get('/real/c')).toBeNull();
    expect(PREVIEW_LOCAL_CONFIRM_MAX).toBe(32);
    expect(PREVIEW_LOCAL_CONFIRM_TTL_MS).toBe(30 * 60 * 1000);
  });
});
