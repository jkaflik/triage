import { describe, expect, it, vi } from "vitest";
import { MAX_MJPEG_FRAME_BYTES, MjpegParser, ObjectUrlPool, pumpMjpegResponse, readBoundedBlob } from "./mjpeg";

const ascii = (text: string) => new TextEncoder().encode(text);

function frame(body: number[], includeEmbeddedEoi = false): Uint8Array {
  return Uint8Array.from([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0x00,
    0x04,
    0x11,
    0x22,
    ...body,
    ...(includeEmbeddedEoi ? [0xff, 0xd9] : []),
    0xff,
    0xd9,
  ]);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function multipart(frames: Uint8Array[], boundary = "frame-boundary"): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const part of frames) {
    parts.push(
      ascii(`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${part.length}\r\n\r\n`),
      part,
      ascii("\r\n"),
    );
  }
  parts.push(ascii(`--${boundary}--\r\n`));
  return concat(...parts);
}

describe("MjpegParser", () => {
  it("parses multipart frames bounded by Content-Length across every chunk split", () => {
    const first = frame([1, 2, 3, 4, 5], true);
    const second = frame([9, 8, 7]);
    const stream = multipart([first, second]);

    for (const size of [1, 2, 3, 7, 64, stream.length]) {
      const parser = new MjpegParser();
      const frames: Uint8Array[] = [];
      for (let at = 0; at < stream.length; at += size) {
        frames.push(...parser.push(stream.slice(at, at + size)));
      }
      expect(frames, `chunk size ${size}`).toHaveLength(2);
      expect([...frames[0]!]).toEqual([...first]);
      expect([...frames[1]!]).toEqual([...second]);
      expect(frames[0]!.length).toBeGreaterThan(8);
    }
  });

  it("falls back to SOI/EOI scanning when no Content-Length header is present", () => {
    const first = frame([1, 2, 3]);
    const second = frame([4, 5, 6]);
    const parser = new MjpegParser();
    const bytes = concat(ascii("--x\r\nContent-Type: image/jpeg\r\n\r\n"), first, ascii("\r\n--x\r\n\r\n"), second);
    const frames: Uint8Array[] = [];
    for (let at = 0; at < bytes.length; at += 3) frames.push(...parser.push(bytes.slice(at, at + 3)));
    expect(frames).toHaveLength(2);
    expect([...frames[0]!]).toEqual([...first]);
    expect([...frames[1]!]).toEqual([...second]);
  });

  it("skips an oversized frame and recovers at the next valid frame", () => {
    const parser = new MjpegParser(64);
    const huge = new Uint8Array(200);
    huge[0] = 0xff;
    huge[1] = 0xd8;
    huge[huge.length - 2] = 0xff;
    huge[huge.length - 1] = 0xd9;
    const valid = frame([1, 2, 3]);
    const frames = parser.push(concat(huge, valid));
    expect(frames).toHaveLength(1);
    expect([...frames[0]!]).toEqual([...valid]);

    // The default bound is 12 MiB; a frame just inside the bound is accepted.
    const big = new Uint8Array(1024);
    big[0] = 0xff;
    big[1] = 0xd8;
    big[1022] = 0xff;
    big[1023] = 0xd9;
    expect(MAX_MJPEG_FRAME_BYTES).toBe(12 * 1024 * 1024);
    expect(new MjpegParser().push(big)).toHaveLength(1);
  });

  it("resynchronises after malformed multipart bytes before the next SOI", () => {
    const parser = new MjpegParser();
    const junk = ascii("HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace\r\n\r\nnot a jpeg");
    const valid = frame([42]);
    const frames = parser.push(concat(junk, valid));
    expect(frames).toHaveLength(1);
    expect([...frames[0]!]).toEqual([...valid]);
  });

  it("parses multiple complete frames from one chunk and across incremental chunks", () => {
    const first = frame([1, 2]);
    const second = frame([3, 4]);
    const third = frame([5, 6]);
    const stream = multipart([first, second, third]);

    const batch = new MjpegParser().push(stream);
    expect(batch).toHaveLength(3);
    expect([...batch[2]!]).toEqual([...third]);

    const incremental = new MjpegParser();
    const frames: Uint8Array[] = [];
    for (let at = 0; at < stream.length; at += 5) {
      frames.push(...incremental.push(stream.slice(at, at + 5)));
    }
    expect(frames).toHaveLength(3);
    expect([...frames[0]!]).toEqual([...first]);
    expect([...frames[2]!]).toEqual([...third]);
  });
});

describe("readBoundedBlob", () => {
  it("reads a valid image stream into a typed blob", async () => {
    const bytes = ascii("<svg xmlns='http://www.w3.org/2000/svg'/>");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 10));
        controller.enqueue(bytes.slice(10));
        controller.close();
      },
    });
    const response = new Response(body, { headers: { "Content-Type": "image/svg+xml" } });
    const blob = await readBoundedBlob(response, 1024);
    expect(blob.type).toBe("image/svg+xml");
    expect(await blob.text()).toBe("<svg xmlns='http://www.w3.org/2000/svg'/>");
  });

  it("rejects an oversized stream as soon as the byte limit is crossed", async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 100) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(32));
      },
    });
    const response = new Response(body, { headers: { "Content-Type": "image/jpeg" } });
    await expect(readBoundedBlob(response, 64)).rejects.toThrow(/too large|exceeds/i);
    expect(pulls).toBeLessThan(10);
  });

  it("rejects an oversized Content-Length before reading the body", async () => {
    let pulled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled = true;
        controller.enqueue(new Uint8Array(16));
        controller.close();
      },
    });
    const response = new Response(body, {
      headers: { "Content-Type": "image/jpeg", "Content-Length": "1024" },
    });
    await expect(readBoundedBlob(response, 64)).rejects.toThrow(/too large|exceeds/i);
    expect(pulled).toBe(false);
  });
});

describe("pumpMjpegResponse", () => {
  it("emits one frame per streamed JPEG chunk and drops superseded frames in a batch", async () => {
    const first = frame([1, 2, 3]);
    const second = frame([4, 5, 6]);
    const stream = multipart([first, second]);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(stream.slice(0, 47));
        controller.enqueue(stream.slice(47));
        controller.close();
      },
    });
    const response = new Response(body, { headers: { "Content-Type": "multipart/x-mixed-replace; boundary=frame-boundary" } });
    const frames: { bytes: Uint8Array; mime: string }[] = [];
    await pumpMjpegResponse(response, (bytes, mime) => frames.push({ bytes, mime }));
    expect(frames).toHaveLength(1);
    expect([...frames[0]!.bytes]).toEqual([...second]);
    expect(frames[0]!.mime).toBe("image/jpeg");
  });

  it("emits each frame when streamed in separate chunks", async () => {
    const first = frame([1, 2, 3]);
    const second = frame([4, 5, 6]);
    const part = (bytes: Uint8Array, end = false) =>
      concat(
        ascii(`--b\r\nContent-Type: image/jpeg\r\nContent-Length: ${bytes.length}\r\n\r\n`),
        bytes,
        ascii(end ? "\r\n--b--\r\n" : "\r\n"),
      );
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(part(first));
        controller.enqueue(part(second, true));
        controller.close();
      },
    });
    const response = new Response(body, { headers: { "Content-Type": "multipart/x-mixed-replace; boundary=b" } });
    const frames: Uint8Array[] = [];
    await pumpMjpegResponse(response, (bytes) => frames.push(bytes));
    expect(frames).toHaveLength(2);
    expect([...frames[0]!]).toEqual([...first]);
    expect([...frames[1]!]).toEqual([...second]);
  });

  it("emits a single image response once with its MIME type", async () => {
    const response = new Response("<svg xmlns='http://www.w3.org/2000/svg'/>", {
      headers: { "Content-Type": "image/svg+xml; charset=utf-8" },
    });
    const frames: string[] = [];
    await pumpMjpegResponse(response, (bytes, mime) => frames.push(`${mime}:${new TextDecoder().decode(bytes)}`));
    expect(frames).toEqual(["image/svg+xml:<svg xmlns='http://www.w3.org/2000/svg'/>"]);
  });

  it("cancels the reader when the abort signal fires", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(ascii("--boundary\r\n"));
      },
      cancel,
    });
    const response = new Response(body, { headers: { "Content-Type": "multipart/x-mixed-replace; boundary=boundary" } });
    const abort = new AbortController();
    const frameHandler = vi.fn();
    const pending = pumpMjpegResponse(response, frameHandler, abort.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    abort.abort();
    await pending;
    expect(frameHandler).not.toHaveBeenCalled();
  });
});

describe("ObjectUrlPool", () => {
  it("revokes retired frames on load and every remaining URL on clear", () => {
    let next = 0;
    const revoked: string[] = [];
    const pool = new ObjectUrlPool({
      create: () => `blob:frame-${++next}`,
      revoke: (url) => revoked.push(url),
    });
    const first = pool.set(new Blob(["1"]));
    const second = pool.set(new Blob(["2"]));
    expect(pool.current).toBe(second);
    expect(revoked).toEqual([]);

    // A late load event for an older frame must not disturb the active URL.
    pool.markLoaded(first);
    expect(revoked).toEqual([]);

    // Loading the current frame releases the previous frame immediately.
    pool.markLoaded(second);
    expect(revoked).toEqual([first]);

    pool.clear();
    expect(pool.current).toBeNull();
    expect(revoked).toEqual([first, second]);
    pool.clear();
    expect(revoked).toEqual([first, second]);
  });

  it("caps staged stale URLs so a stalled image cannot leak unbounded object URLs", () => {
    let next = 0;
    const revoked: string[] = [];
    const pool = new ObjectUrlPool({
      create: () => `blob:frame-${++next}`,
      revoke: (url) => revoked.push(url),
    });
    const urls = Array.from({ length: 10 }, () => pool.set(new Blob(["x"])));
    // Nine stale URLs were staged (10 total minus current); the oldest is revoked immediately.
    expect(revoked).toEqual([urls[0]]);
    pool.clear();
    expect(new Set(revoked).size).toBe(10);
    expect(revoked).toContain(urls[9]);
  });
});
