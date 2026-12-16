// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { detectFrameRate, frameRateFromFile, type ByteReader } from './video-frame-rate';

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function box(type: string, payload: Uint8Array): Uint8Array {
  return concat(u32(8 + payload.length), new TextEncoder().encode(type), payload);
}

function mdhd(timescale: number): Uint8Array {
  const payload = new Uint8Array(24);
  new DataView(payload.buffer).setUint32(12, timescale);
  return payload;
}

function hdlr(kind: 'vide' | 'soun'): Uint8Array {
  const payload = new Uint8Array(12);
  payload.set(new TextEncoder().encode(kind), 8);
  return payload;
}

function stts(delta: number): Uint8Array {
  const payload = new Uint8Array(16);
  const view = new DataView(payload.buffer);
  view.setUint32(4, 1);
  view.setUint32(8, 10);
  view.setUint32(12, delta);
  return payload;
}

function videoTrack(timescale: number, delta: number, kind: 'vide' | 'soun' = 'vide'): Uint8Array {
  const stbl = box('stbl', box('stts', stts(delta)));
  const minf = box('minf', stbl);
  const mdia = box('mdia', concat(box('mdhd', mdhd(timescale)), box('hdlr', hdlr(kind)), minf));
  return box('trak', mdia);
}

function readerFor(file: Uint8Array, readBytes?: { total: number }): ByteReader {
  return {
    size: file.length,
    read: async (start, length) => {
      if (readBytes) readBytes.total += Math.min(length, Math.max(0, file.length - start));
      return file.subarray(start, Math.min(file.length, start + length));
    },
  };
}

describe('detectFrameRate', () => {
  it('reads a constant frame rate from an MP4 video track', async () => {
    const file = concat(box('ftyp', new TextEncoder().encode('isom')), box('moov', videoTrack(30000, 1000)));
    expect(await detectFrameRate(readerFor(file))).toBe(30);
  });

  it('keeps a fractional NTSC rate', async () => {
    const file = concat(box('ftyp', new TextEncoder().encode('isom')), box('moov', videoTrack(30000, 1001)));
    expect(await detectFrameRate(readerFor(file))).toBeCloseTo(30000 / 1001);
  });

  it('skips an audio track and does not read the media payload', async () => {
    const media = new Uint8Array(8000);
    const file = concat(
      box('ftyp', new TextEncoder().encode('isom')),
      box('mdat', media),
      box('moov', concat(videoTrack(48000, 1024, 'soun'), videoTrack(600, 10))),
    );
    const readBytes = { total: 0 };
    expect(await detectFrameRate(readerFor(file, readBytes))).toBe(60);
    expect(readBytes.total).toBeLessThan(media.length);
  });

  it('reads the same rate from a File', async () => {
    const bytes = concat(box('ftyp', new TextEncoder().encode('isom')), box('moov', videoTrack(600, 10)));
    const file = new File([bytes], 'lap.mp4');
    expect(file.size).toBe(bytes.length);
    expect(await frameRateFromFile(file)).toBe(60);
  });

  it('reads a WebM video track default duration', async () => {
    const duration = new Uint8Array(8);
    new DataView(duration.buffer).setBigUint64(0, 20_000_000n);
    const element = (id: number[], payload: Uint8Array) => concat(
      Uint8Array.from(id),
      Uint8Array.of(0x80 | payload.length),
      payload,
    );
    const entry = element([0xae], concat(
      element([0x83], Uint8Array.of(1)),
      element([0x23, 0xe3, 0x83], duration),
    ));
    const file = concat(
      element([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array()),
      element([0x18, 0x53, 0x80, 0x67], element([0x16, 0x54, 0xae, 0x6b], entry)),
    );
    expect(await detectFrameRate(readerFor(file))).toBe(50);
  });
});
