import { describe, expect, it } from 'vitest';
import {
  PREVIEW_DOC_MAX_HANDLES,
  PREVIEW_IMAGE_HEADER_MAX_BYTES,
  PREVIEW_INLINE_MAX_BYTES,
  PREVIEW_LOCAL_CONFIRM_MAX,
  PREVIEW_LOCAL_CONFIRM_TTL_MS,
  PREVIEW_RESPONSE_MAX_BYTES,
  PREVIEW_SCHEME,
  PREVIEW_TEXT_MAX_BYTES,
  PREVIEW_XLSX_MAX_SHEET_NAME_CHARS,
  imageDimensions,
  looksLikeMedia,
  previewKindOf,
  previewStreamUrl,
  sniffImageMime,
  stripPreviewProblem,
} from '../src/shared/preview';

describe('shared preview helpers', () => {
  it('classifies preview kinds and unsupported legacy office formats', () => {
    expect(previewKindOf('notes.md')).toBe('text');
    expect(previewKindOf('shot.JPG')).toBe('image');
    expect(previewKindOf('movie.webm')).toBe('media');
    expect(previewKindOf('paper.pdf')).toBe('pdf');
    expect(previewKindOf('report.docx')).toBe('docx');
    expect(previewKindOf('sheet.xlsm')).toBe('xlsx');
    expect(previewKindOf('old.doc')).toBe('unsupported');
    expect(previewKindOf('slides.pptx')).toBe('unsupported');
  });

  it('sniffs raster magic and parses PNG/GIF/BMP/JPEG/WebP header dimensions', () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
    expect(sniffImageMime(png)).toBe('image/png');
    expect(sniffImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(imageDimensions(png)).toEqual({ width: 1, height: 1 });

    const gif = Buffer.alloc(10);
    gif.write('GIF89a', 0, 'latin1');
    gif.writeUInt16LE(291, 6);
    gif.writeUInt16LE(69, 8);
    expect(sniffImageMime(gif)).toBe('image/gif');
    expect(imageDimensions(gif)).toEqual({ width: 291, height: 69 });

    const bmp = Buffer.alloc(30);
    bmp.write('BM', 0, 'latin1');
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(10, 18);
    bmp.writeInt32LE(-20, 22);
    expect(sniffImageMime(bmp)).toBe('image/bmp');
    expect(imageDimensions(bmp)).toEqual({ width: 10, height: 20 });

    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      // APP0 segment with length 16 (2 length bytes + 14 payload bytes).
      Buffer.from([0xff, 0xe0, 0x00, 0x10]),
      Buffer.from('JFIF\0', 'latin1'),
      Buffer.alloc(9),
      // SOF0: length 17, precision 8, height 64, width 48, 3 components.
      Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x40, 0x00, 0x30, 0x03]),
      Buffer.alloc(12),
    ]);
    expect(sniffImageMime(jpeg)).toBe('image/jpeg');
    expect(imageDimensions(jpeg)).toEqual({ width: 48, height: 64 });

    const webp = Buffer.alloc(30);
    webp.write('RIFF', 0, 'latin1');
    webp.writeUInt32LE(22, 4);
    webp.write('WEBP', 8, 'latin1');
    webp.write('VP8X', 12, 'latin1');
    webp.writeUInt32LE(10, 16);
    // canvas width - 1 = 1023, height - 1 = 767
    webp[24] = 0xff;
    webp[25] = 0x03;
    webp[26] = 0x00;
    webp[27] = 0xff;
    webp[28] = 0x02;
    webp[29] = 0x00;
    expect(sniffImageMime(webp)).toBe('image/webp');
    expect(imageDimensions(webp)).toEqual({ width: 1024, height: 768 });

    expect(imageDimensions(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeNull();
  });

  it('uses the approved caps and strips internal actual values', () => {
    expect(PREVIEW_RESPONSE_MAX_BYTES).toBe(24 * 1024 * 1024);
    expect(PREVIEW_INLINE_MAX_BYTES).toBe(12 * 1024 * 1024);
    expect(PREVIEW_TEXT_MAX_BYTES).toBe(20 * 1024 * 1024);
    expect(PREVIEW_DOC_MAX_HANDLES).toBe(8);
    expect(PREVIEW_IMAGE_HEADER_MAX_BYTES).toBe(1024 * 1024);
    expect(PREVIEW_LOCAL_CONFIRM_MAX).toBe(32);
    expect(PREVIEW_LOCAL_CONFIRM_TTL_MS).toBe(30 * 60 * 1000);
    expect(PREVIEW_XLSX_MAX_SHEET_NAME_CHARS).toBe(255);
    expect(previewStreamUrl('abc')).toBe(`${PREVIEW_SCHEME}://stream/abc`);
    expect(stripPreviewProblem({ kind: 'tooLarge', limit: { limit: 5, unit: 'bytes', actual: 9 } })).toEqual({
      kind: 'tooLarge',
      limit: { limit: 5, unit: 'bytes' },
    });
  });

  it('sniffs media magic by extension', () => {
    expect(looksLikeMedia(Buffer.from([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]), 'mp4')).toBe(true);
    expect(looksLikeMedia(Buffer.from('RIFF\0\0\0\0WAVE'), 'wav')).toBe(true);
    expect(looksLikeMedia(Buffer.from('not media'), 'mp4')).toBe(false);
    expect(looksLikeMedia(Buffer.alloc(0), 'mp4')).toBe(false);
  });
});
