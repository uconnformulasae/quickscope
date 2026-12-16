/**
 * Frame rate from the file itself.
 *
 * MP4/MOV keep it in the video track's time-to-sample table.
 * WebM/MKV keep it as a frame rate or a per-frame duration on the video track.
 * The media bytes are skipped; only box and element headers are read.
 */

export interface ByteReader {
  size: number;
  read(start: number, length: number): Promise<Uint8Array>;
}

const ISO_CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
const MAX_LEAF_BYTES = 256 * 1024;

interface TrackTiming {
  timescale: number;
  isVideo: boolean;
  sampleDelta: number;
}

/** Frames per second, or null when the container doesn't say. */
export async function detectFrameRate(reader: ByteReader): Promise<number | null> {
  if (reader.size < 12) return null;
  const head = await reader.read(0, 12);
  if (isEbml(head)) return detectMatroskaFrameRate(reader);
  if (!looksLikeIsoBmff(head)) return null;
  return detectIsoFrameRate(reader);
}

export function frameRateFromFile(file: File): Promise<number | null> {
  return detectFrameRate({
    size: file.size,
    read: async (start, length) => bytesFromBlob(file.slice(start, start + length)),
  });
}

async function bytesFromBlob(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer());
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read video bytes'));
    reader.readAsArrayBuffer(blob);
  });
}

/** Range-request the container metadata. A server that ignores Range is not read in full. */
export async function frameRateFromUrl(url: string): Promise<number | null> {
  const probe = await fetch(url, { headers: { Range: 'bytes=0-0' } });
  if (probe.status !== 206) return null;
  const size = totalFromContentRange(probe.headers.get('content-range'));
  await probe.arrayBuffer();
  if (size == null || size < 12) return null;
  return detectFrameRate({
    size,
    read: async (start, length) => {
      const end = Math.min(size, start + length) - 1;
      if (end < start) return new Uint8Array();
      const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
      if (res.status !== 206 && res.status !== 200) return new Uint8Array();
      return new Uint8Array(await res.arrayBuffer());
    },
  });
}

function totalFromContentRange(header: string | null): number | null {
  const match = header?.match(/\/(\d+)\s*$/);
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isFinite(total) ? total : null;
}

function isEbml(head: Uint8Array): boolean {
  return head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
}

function looksLikeIsoBmff(head: Uint8Array): boolean {
  if (head.length < 8) return false;
  const type = ascii(head, 4, 4);
  return type === 'ftyp' || type === 'moov' || type === 'mdat' || type === 'free' || type === 'wide' || type === 'skip';
}

function acceptableFps(fps: number): number | null {
  if (!Number.isFinite(fps) || fps < 1 || fps > 480) return null;
  return fps;
}

async function detectIsoFrameRate(reader: ByteReader): Promise<number | null> {
  return walkIso(reader, 0, reader.size, null);
}

async function walkIso(
  reader: ByteReader,
  start: number,
  end: number,
  track: TrackTiming | null,
): Promise<number | null> {
  let offset = start;
  while (offset + 8 <= end) {
    const header = await reader.read(offset, 16);
    if (header.length < 8) return null;
    const view = dataView(header);
    let size = view.getUint32(0);
    const type = ascii(header, 4, 4);
    let headerSize = 8;
    if (size === 1) {
      if (header.length < 16) return null;
      size = Number(view.getBigUint64(8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (!Number.isFinite(size) || size < headerSize || offset + size > end) return null;

    const childStart = offset + headerSize;
    const childEnd = offset + size;
    if (type === 'trak') {
      const found = await walkIso(reader, childStart, childEnd, { timescale: 0, isVideo: false, sampleDelta: 0 });
      if (found != null) return found;
    } else if (ISO_CONTAINERS.has(type)) {
      const found = await walkIso(reader, childStart, childEnd, track);
      if (found != null) return found;
    } else if (track && (type === 'mdhd' || type === 'hdlr' || type === 'stts')) {
      const payload = await reader.read(childStart, Math.min(childEnd - childStart, MAX_LEAF_BYTES));
      if (type === 'mdhd') track.timescale = timescaleFromMdhd(payload);
      else if (type === 'hdlr') track.isVideo = isVideoHandler(payload);
      else track.sampleDelta = dominantSampleDelta(payload);
    }
    offset += size;
  }
  if (track?.isVideo && track.timescale > 0 && track.sampleDelta > 0) {
    return acceptableFps(track.timescale / track.sampleDelta);
  }
  return null;
}

function timescaleFromMdhd(payload: Uint8Array): number {
  if (payload.length < 16) return 0;
  const view = dataView(payload);
  const version = payload[0];
  const offset = version === 1 ? 20 : 12;
  if (payload.length < offset + 4) return 0;
  return view.getUint32(offset);
}

function isVideoHandler(payload: Uint8Array): boolean {
  return payload.length >= 12 && ascii(payload, 8, 4) === 'vide';
}

/** The sample duration that covers the most frames. Variable-rate video uses that mode. */
function dominantSampleDelta(payload: Uint8Array): number {
  if (payload.length < 8) return 0;
  const view = dataView(payload);
  const entries = view.getUint32(4);
  let bestCount = 0;
  let bestDelta = 0;
  for (let i = 0; i < entries; i++) {
    const offset = 8 + i * 8;
    if (offset + 8 > payload.length) break;
    const count = view.getUint32(offset);
    const delta = view.getUint32(offset + 4);
    if (delta > 0 && count >= bestCount) {
      bestCount = count;
      bestDelta = delta;
    }
  }
  return bestDelta;
}

const ID_SEGMENT = [0x18, 0x53, 0x80, 0x67];
const ID_TRACKS = [0x16, 0x54, 0xae, 0x6b];
const ID_TRACK_ENTRY = [0xae];
const ID_TRACK_TYPE = [0x83];
const ID_VIDEO = [0xe0];
const ID_FRAME_RATE = [0x23, 0x83, 0xb9];
const ID_DEFAULT_DURATION = [0x23, 0xe3, 0x83];

interface MatroskaTrack {
  isVideo: boolean;
  frameRate: number | null;
  defaultDurationNs: number | null;
}

async function detectMatroskaFrameRate(reader: ByteReader): Promise<number | null> {
  return walkMatroska(reader, 0, reader.size, 'root', null);
}

type MatroskaKind = 'root' | 'segment' | 'tracks' | 'entry' | 'video';

async function walkMatroska(
  reader: ByteReader,
  start: number,
  end: number,
  kind: MatroskaKind,
  track: MatroskaTrack | null,
): Promise<number | null> {
  let offset = start;
  let guard = 0;
  while (offset + 2 <= end && guard < 10000) {
    guard += 1;
    const header = await reader.read(offset, 16);
    const id = readVint(header, 0, true);
    const size = id ? readVint(header, id.length, false) : null;
    if (!id || !size) return null;
    const dataStart = offset + id.length + size.length;
    const dataEnd = size.value == null ? end : dataStart + size.value;
    if (dataEnd < dataStart || dataEnd > end) return null;
    const idBytes = header.subarray(0, id.length);

    if (kind === 'entry' && track && sameBytes(idBytes, ID_TRACK_TYPE)) {
      const payload = await reader.read(dataStart, 1);
      track.isVideo = payload[0] === 1;
    } else if (kind === 'entry' && track && sameBytes(idBytes, ID_DEFAULT_DURATION)) {
      const payload = await reader.read(dataStart, Math.min(8, dataEnd - dataStart));
      track.defaultDurationNs = unsignedBE(payload);
    } else if (kind === 'video' && track && sameBytes(idBytes, ID_FRAME_RATE)) {
      const payload = await reader.read(dataStart, Math.min(8, dataEnd - dataStart));
      track.frameRate = floatBE(payload);
    } else if (shouldDescend(kind, idBytes)) {
      const childKind = childOf(kind, idBytes);
      const childTrack = childKind === 'entry' ? { isVideo: false, frameRate: null, defaultDurationNs: null } : track;
      const found = await walkMatroska(reader, dataStart, dataEnd, childKind, childTrack);
      if (found != null) return found;
      if (childKind === 'entry' && childTrack?.isVideo) {
        const fps = childTrack.frameRate ?? (
          childTrack.defaultDurationNs ? 1e9 / childTrack.defaultDurationNs : null
        );
        const accepted = fps == null ? null : acceptableFps(fps);
        if (accepted != null) return accepted;
      }
    }
    if (size.value == null) return null;
    offset = dataEnd;
  }
  return null;
}

function shouldDescend(kind: MatroskaKind, id: Uint8Array): boolean {
  if (kind === 'root') return sameBytes(id, ID_SEGMENT);
  if (kind === 'segment') return sameBytes(id, ID_TRACKS);
  if (kind === 'tracks') return sameBytes(id, ID_TRACK_ENTRY);
  if (kind === 'entry') return sameBytes(id, ID_VIDEO);
  return false;
}

function childOf(kind: MatroskaKind, id: Uint8Array): MatroskaKind {
  if (sameBytes(id, ID_SEGMENT)) return 'segment';
  if (sameBytes(id, ID_TRACKS)) return 'tracks';
  if (sameBytes(id, ID_TRACK_ENTRY)) return 'entry';
  if (sameBytes(id, ID_VIDEO)) return 'video';
  return kind;
}

/** `keepMarker` is true for element IDs and false for sizes, where all-ones means unknown. */
function readVint(
  data: Uint8Array,
  offset: number,
  keepMarker: boolean,
): { length: number; value: number | null } | null {
  if (offset >= data.length) return null;
  const first = data[offset];
  let length = 1;
  let marker = 0x80;
  while (length <= 8 && (first & marker) === 0) {
    length += 1;
    marker >>= 1;
  }
  if (length > 8 || offset + length > data.length) return null;
  if (keepMarker) return { length, value: 0 };
  let value = first & (marker - 1);
  let unknown = value === marker - 1;
  for (let i = 1; i < length; i++) {
    value = value * 256 + data[offset + i];
    if (data[offset + i] !== 0xff) unknown = false;
  }
  return { length, value: unknown ? null : value };
}

function unsignedBE(bytes: Uint8Array): number {
  let value = 0;
  for (const byte of bytes) value = value * 256 + byte;
  return value;
}

function floatBE(bytes: Uint8Array): number | null {
  if (bytes.length === 4) return dataView(bytes).getFloat32(0);
  if (bytes.length >= 8) return dataView(bytes).getFloat64(0);
  return null;
}

function sameBytes(id: Uint8Array, expected: number[]): boolean {
  if (id.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i++) if (id[i] !== expected[i]) return false;
  return true;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i] ?? 0);
  return out;
}

function dataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
