/** Incremental parser and helpers for local Frigate camera streams. */

export const MAX_MJPEG_FRAME_BYTES = 12 * 1024 * 1024;

const JPEG_SOI_0 = 0xff;
const JPEG_SOI_1 = 0xd8;
const JPEG_EOI_0 = 0xff;
const JPEG_EOI_1 = 0xd9;
const MAX_JPEG_HEADER_BYTES = 2048;
const INITIAL_BUFFER_BYTES = 4096;
const MAX_STALE_URLS = 8;

function findPair(bytes: Uint8Array, from: number, end: number, first: number, second: number): number {
  const last = end - 1;
  for (let i = from; i < last; i++) {
    if (bytes[i] === first && bytes[i + 1] === second) return i;
  }
  return -1;
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  let out = "";
  for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i] ?? 0);
  return out;
}

/** Reads the nearest multipart `Content-Length` before a JPEG SOI, if one is present. */
function contentLengthBefore(bytes: Uint8Array, soi: number): number | null {
  const from = Math.max(0, soi - MAX_JPEG_HEADER_BYTES);
  const header = ascii(bytes, from, soi);
  const match = [...header.matchAll(/content-length\s*:\s*(\d+)/gi)].pop();
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Parses incremental `multipart/x-mixed-replace` JPEG frames, or a single JPEG body.
 * Frames are bounded to `maxFrameBytes`; malformed or oversized frames resync on the next SOI.
 * The buffer grows geometrically and retains SOI/EOI scan offsets so every chunk is not rescanned
 * from byte 0.
 */
export class MjpegParser {
  private buffer = new Uint8Array(0);
  private length = 0;
  private soiPos = -1;
  private soiScan = 0;
  private eoiScan = -1;
  private expectedChecked = false;
  private expectedLength: number | null = null;

  constructor(private readonly maxFrameBytes = MAX_MJPEG_FRAME_BYTES) {}

  push(chunk: Uint8Array): Uint8Array[] {
    if (chunk.length > 0) {
      this.ensureCapacity(this.length + chunk.length);
      this.buffer.set(chunk, this.length);
      this.length += chunk.length;
    }
    const frames: Uint8Array[] = [];
    for (;;) {
      const frame = this.takeFrame();
      if (!frame) break;
      frames.push(frame);
    }
    return frames;
  }

  private ensureCapacity(needed: number) {
    if (needed <= this.buffer.length) return;
    let capacity = Math.max(this.buffer.length, INITIAL_BUFFER_BYTES);
    while (capacity < needed) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(this.buffer.subarray(0, this.length), 0);
    this.buffer = next;
  }

  private drop(count: number) {
    const n = Math.max(0, Math.min(count, this.length));
    if (n === 0) return;
    this.buffer.copyWithin(0, n, this.length);
    this.length -= n;
  }

  private resetFrameScan() {
    this.soiPos = -1;
    this.soiScan = 0;
    this.eoiScan = -1;
    this.expectedChecked = false;
    this.expectedLength = null;
  }

  private trimWaitingFrame() {
    // Keep a bounded amount of multipart headers before the partial JPEG.
    if (this.soiPos <= MAX_JPEG_HEADER_BYTES) return;
    const n = this.soiPos - MAX_JPEG_HEADER_BYTES;
    this.drop(n);
    this.soiPos -= n;
    if (this.eoiScan >= n) this.eoiScan -= n;
    else this.eoiScan = this.soiPos + 2;
  }

  private takeFrame(): Uint8Array | null {
    for (;;) {
      if (this.soiPos < 0) {
        if (this.length < 2) return null;
        const soi = findPair(this.buffer, this.soiScan, this.length, JPEG_SOI_0, JPEG_SOI_1);
        if (soi < 0) {
          this.soiScan = Math.max(0, this.length - 1);
          if (this.length > MAX_JPEG_HEADER_BYTES) {
            const n = this.length - MAX_JPEG_HEADER_BYTES;
            this.drop(n);
            this.soiScan = Math.max(0, this.soiScan - n);
          }
          return null;
        }
        this.soiPos = soi;
        this.soiScan = soi;
        this.eoiScan = soi + 2;
        this.expectedChecked = false;
        this.expectedLength = null;
      }

      const soi = this.soiPos;
      if (!this.expectedChecked) {
        this.expectedChecked = true;
        this.expectedLength = contentLengthBefore(this.buffer, soi);
      }
      const expected = this.expectedLength;
      if (expected !== null) {
        if (expected < 2 || expected > this.maxFrameBytes) {
          this.drop(soi + 2);
          this.resetFrameScan();
          continue;
        }
        if (this.length - soi < expected) {
          this.trimWaitingFrame();
          return null;
        }
        const end = soi + expected;
        if (this.buffer[end - 2] === JPEG_EOI_0 && this.buffer[end - 1] === JPEG_EOI_1) {
          const frame = this.buffer.slice(soi, end);
          this.drop(end);
          this.resetFrameScan();
          return frame;
        }
        // A stale or bogus header length: fall through to marker scanning.
        this.expectedLength = null;
      }

      const eoi = findPair(this.buffer, this.eoiScan, this.length, JPEG_EOI_0, JPEG_EOI_1);
      if (eoi >= 0 && eoi + 2 - soi <= this.maxFrameBytes) {
        const frame = this.buffer.slice(soi, eoi + 2);
        this.drop(eoi + 2);
        this.resetFrameScan();
        return frame;
      }
      if (this.length - soi > this.maxFrameBytes) {
        // Oversized frame with no EOI in range: skip its SOI and resynchronise.
        this.drop(soi + 2);
        this.resetFrameScan();
        continue;
      }
      this.eoiScan = Math.max(soi + 2, this.length - 1);
      this.trimWaitingFrame();
      return null;
    }
  }
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  const tooLarge = () => new Error(`image response too large: exceeds ${maxBytes} bytes`);
  const declared = res.headers.get("Content-Length");
  if (declared !== null) {
    const expected = Number(declared);
    if (Number.isFinite(expected) && expected > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        // Nothing to cancel.
      }
      throw tooLarge();
    }
  }
  if (!res.body) {
    const buffer = await res.arrayBuffer();
    if (buffer.byteLength > maxBytes) throw tooLarge();
    return new Uint8Array(buffer);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      total += value.length;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Already cancelled.
        }
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already cancelled or released.
    }
  }
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/**
 * Reads a response body incrementally and rejects as soon as it exceeds `maxBytes`, so an
 * oversized snapshot or stream image is never buffered in full.
 */
export async function readBoundedBlob(res: Response, maxBytes = MAX_MJPEG_FRAME_BYTES): Promise<Blob> {
  const type = res.headers.get("Content-Type") ?? "";
  const bytes = await readBoundedBytes(res, maxBytes);
  return new Blob([bytes as BlobPart], { type });
}

export type FrameHandler = (bytes: Uint8Array, mimeType: string) => void;

/**
 * Consumes a camera response: a single `image/*` response emits one frame, while a multipart
 * response streams JPEG frames incrementally. When several complete frames arrive in one chunk,
 * only the newest is delivered so a slow consumer never falls behind. Aborting cancels promptly.
 */
export async function pumpMjpegResponse(response: Response, onFrame: FrameHandler, signal?: AbortSignal): Promise<void> {
  const contentType = (response.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (contentType.startsWith("image/")) {
    const bytes = await readBoundedBytes(response, MAX_MJPEG_FRAME_BYTES);
    if (signal?.aborted) return;
    if (bytes.length === 0) throw new Error("empty image response");
    onFrame(bytes, contentType);
    return;
  }
  if (!response.body) throw new Error("camera stream has no body");

  const parser = new MjpegParser();
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done || signal?.aborted) break;
      if (!value?.length) continue;
      const frames = parser.push(value);
      if (frames.length > 0) {
        if (signal?.aborted) return;
        onFrame(frames[frames.length - 1]!, "image/jpeg");
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    try {
      reader.releaseLock();
    } catch {
      // Already cancelled or released.
    }
  }
}

export interface ObjectUrlFactory {
  create: (blob: Blob) => string;
  revoke: (url: string) => void;
}

/**
 * Keeps one active object URL and retires older frame URLs. A retired URL is revoked as soon as
 * the current frame finishes loading (or immediately once too many frames pile up), and every
 * remaining URL is revoked on `clear()` during abort, camera changes and unmount.
 */
export class ObjectUrlPool {
  private currentUrl: string | null = null;
  private readonly stale = new Set<string>();
  private readonly createUrl: (blob: Blob) => string;
  private readonly revokeUrl: (url: string) => void;

  constructor(factory: Partial<ObjectUrlFactory> = {}) {
    this.createUrl = factory.create ?? ((blob) => URL.createObjectURL(blob));
    this.revokeUrl = factory.revoke ?? ((url) => URL.revokeObjectURL(url));
  }

  get current(): string | null {
    return this.currentUrl;
  }

  set(blob: Blob): string {
    const url = this.createUrl(blob);
    if (this.currentUrl) this.stale.add(this.currentUrl);
    this.currentUrl = url;
    while (this.stale.size > MAX_STALE_URLS) {
      const oldest = this.stale.values().next().value;
      if (oldest === undefined) break;
      this.stale.delete(oldest);
      this.revokeUrl(oldest);
    }
    return url;
  }

  /** Called from the image's `onLoad`; stale frames are released once the active frame paints. */
  markLoaded(url?: string): void {
    if (url && url !== this.currentUrl) return;
    for (const staleUrl of [...this.stale]) {
      this.stale.delete(staleUrl);
      this.revokeUrl(staleUrl);
    }
  }

  clear(): void {
    const urls = new Set(this.stale);
    if (this.currentUrl) urls.add(this.currentUrl);
    this.currentUrl = null;
    this.stale.clear();
    for (const url of urls) this.revokeUrl(url);
  }
}
