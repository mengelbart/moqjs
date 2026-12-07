import { describe, expect, it } from "vitest";
import { StreamReader } from "./stream_reader";
import { byteChunks, streamOf } from "./test_util";
import { TruncatedError } from "./wire/buffer";

const data = new Uint8Array(100).map((_, i) => i);

function readBytes(r: StreamReader, n: number): Promise<Uint8Array> {
  return r.read((b) => b.readBytes(n));
}

describe("StreamReader", () => {
  it("reads bytes across chunk boundaries", async () => {
    const r = new StreamReader(streamOf(byteChunks(data)));
    expect(await readBytes(r, 10)).toEqual(data.slice(0, 10));
    expect(await readBytes(r, 0)).toEqual(new Uint8Array());
    expect(await readBytes(r, 90)).toEqual(data.slice(10));
    expect(await r.atEof()).toBe(true);
  });

  it("returns copies that later reads do not modify", async () => {
    const r = new StreamReader(
      streamOf([data.slice(0, 50), data.slice(50), data.slice(0, 50)]),
    );
    const first = await readBytes(r, 40);
    await readBytes(r, 60);
    await readBytes(r, 50);
    expect(first).toEqual(data.slice(0, 40));
  });

  it("reports EOF only at the end of the stream", async () => {
    const r = new StreamReader(streamOf([new Uint8Array(), data.slice(0, 1)]));
    expect(await r.atEof()).toBe(false);
    await readBytes(r, 1);
    expect(await r.atEof()).toBe(true);
    expect(await r.atEof()).toBe(true);
  });

  it("throws TruncatedError when the stream ends mid-value", async () => {
    const r = new StreamReader(streamOf([data.slice(0, 3)]));
    await expect(r.need(4)).rejects.toBeInstanceOf(TruncatedError);
    const empty = new StreamReader(streamOf([]));
    await expect(empty.read((b) => b.readVi64())).rejects.toBeInstanceOf(
      TruncatedError,
    );
  });

  it("reads vi64 values split across chunks", async () => {
    const bytes = new Uint8Array([0x81, 0x00, 0x25]);
    const r = new StreamReader(streamOf(byteChunks(bytes)));
    expect(await r.read((b) => b.readVi64())).toBe(256);
    expect(await r.read((b) => b.readVi64())).toBe(37);
    expect(await r.atEof()).toBe(true);
  });

  it("discards to the end of the stream", async () => {
    const r = new StreamReader(streamOf(byteChunks(data)));
    await readBytes(r, 5);
    await r.discardToEnd();
    expect(await r.atEof()).toBe(true);
  });

  it("cancels the underlying stream", async () => {
    let reason: unknown;
    const stream = new ReadableStream<Uint8Array>({
      cancel(r) {
        reason = r;
      },
    });
    await new StreamReader(stream).cancel(42);
    expect(reason).toBe(42);
  });
});
