import { describe, expect, it } from "vitest";
import { TruncatedError } from "./buffer";
import { StreamReader } from "./stream_reader";
import { byteChunks, streamOf } from "./test_util";

const data = new Uint8Array(100).map((_, i) => i);

describe("StreamReader", () => {
  it("reads bytes across chunk boundaries", async () => {
    const r = new StreamReader(streamOf(byteChunks(data)));
    expect(await r.readBytes(10)).toEqual(data.slice(0, 10));
    expect(await r.readBytes(0)).toEqual(new Uint8Array());
    expect(await r.readBytes(90)).toEqual(data.slice(10));
    expect(await r.atEof()).toBe(true);
  });

  it("returns copies that later reads do not modify", async () => {
    const r = new StreamReader(
      streamOf([data.slice(0, 50), data.slice(50), data.slice(0, 50)]),
    );
    const first = await r.readBytes(40);
    await r.readBytes(60);
    await r.readBytes(50);
    expect(first).toEqual(data.slice(0, 40));
  });

  it("reports EOF only at the end of the stream", async () => {
    const r = new StreamReader(streamOf([new Uint8Array(), data.slice(0, 1)]));
    expect(await r.atEof()).toBe(false);
    await r.readBytes(1);
    expect(await r.atEof()).toBe(true);
    expect(await r.atEof()).toBe(true);
  });

  it("throws TruncatedError when the stream ends mid-need", async () => {
    const r = new StreamReader(streamOf([data.slice(0, 3)]));
    await expect(r.need(4)).rejects.toBeInstanceOf(TruncatedError);
    const empty = new StreamReader(streamOf([]));
    await expect(empty.readVarint()).rejects.toBeInstanceOf(TruncatedError);
  });

  it("reads varints split across chunks", async () => {
    const bytes = new Uint8Array([0xc0, 0, 0, 0, 0, 0, 0x01, 0x00, 0x25]);
    const r = new StreamReader(streamOf(byteChunks(bytes)));
    expect(await r.readVarint()).toBe(256);
    expect(await r.readVarint()).toBe(37);
    expect(await r.atEof()).toBe(true);
  });

  it("reads to the end of the stream", async () => {
    const r = new StreamReader(streamOf(byteChunks(data)));
    await r.readBytes(5);
    expect(await r.readToEnd(95)).toEqual(data.slice(5));
  });

  it("enforces the limit when reading to the end", async () => {
    const r = new StreamReader(streamOf([data]));
    await expect(r.readToEnd(99)).rejects.toThrow("exceeds limit");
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
