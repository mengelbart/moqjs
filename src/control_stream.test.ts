import { describe, expect, it } from "vitest";
import { BufferReader, TruncatedError } from "./buffer";
import { decodeClientSetup, encodeControlMessage } from "./control_messages";
import type { ControlMessage } from "./control_messages";
import { ControlStream } from "./control_stream";
import { CURRENT_SUPPORTED_DRAFT, MessageType } from "./message_type";
import {
  byteChunks,
  concat,
  controlMessages,
  encode,
  randomChunks,
  seededRandom,
  streamOf,
} from "./test_util";

const encoded = controlMessages.map((m) =>
  encode((w) => encodeControlMessage(w, m)),
);
const bytes = concat(...encoded);
// Offsets at which the stream may end cleanly, mapped to the message count.
const boundaries = new Map<number, number>([[0, 0]]);
encoded.reduce((offset, b, i) => {
  boundaries.set(offset + b.byteLength, i + 1);
  return offset + b.byteLength;
}, 0);

function sink(writes: Uint8Array[] = []): WritableStream<Uint8Array> {
  return new WritableStream({
    write(chunk) {
      writes.push(chunk.slice());
    },
  });
}

async function readAll(chunks: Uint8Array[]): Promise<ControlMessage[]> {
  const cs = new ControlStream(streamOf(chunks), sink());
  const out: ControlMessage[] = [];
  for (;;) {
    const m = await cs.read();
    if (!m) {
      return out;
    }
    out.push(m);
  }
}

function serverSetup(version: number): Uint8Array {
  return encode((w) =>
    encodeControlMessage(w, {
      type: MessageType.ServerSetup,
      selectedVersion: version,
      parameters: [],
    }),
  );
}

describe("ControlStream", () => {
  it("decodes a single chunk", async () => {
    expect(await readAll([bytes])).toEqual(controlMessages);
  });

  it("decodes one byte per chunk", async () => {
    expect(await readAll(byteChunks(bytes))).toEqual(controlMessages);
  });

  it("decodes random splits", async () => {
    const rand = seededRandom(0x636f6e);
    for (let i = 0; i < 50; i++) {
      expect(await readAll(randomChunks(bytes, rand))).toEqual(controlMessages);
    }
  });

  it("ends cleanly at boundaries and fails on truncation", async () => {
    for (let cut = 0; cut < bytes.byteLength; cut++) {
      const chunks = byteChunks(bytes.subarray(0, cut));
      const count = boundaries.get(cut);
      if (count === undefined) {
        await expect(readAll(chunks)).rejects.toBeInstanceOf(TruncatedError);
      } else {
        expect(await readAll(chunks)).toEqual(controlMessages.slice(0, count));
      }
    }
  });

  it("sends each message in a single write", async () => {
    const writes: Uint8Array[] = [];
    const cs = new ControlStream(streamOf([]), sink(writes));
    for (const m of controlMessages) {
      await cs.send(m);
    }
    expect(writes).toEqual(encoded);
  });

  it("completes the handshake", async () => {
    const writes: Uint8Array[] = [];
    const cs = new ControlStream(
      streamOf(byteChunks(serverSetup(CURRENT_SUPPORTED_DRAFT))),
      sink(writes),
    );
    await cs.handshake();
    expect(writes).toHaveLength(1);
    const r = new BufferReader(writes[0]!);
    expect(r.readVarint()).toBe(MessageType.ClientSetup);
    expect(decodeClientSetup(r).versions).toEqual([CURRENT_SUPPORTED_DRAFT]);
  });

  it("rejects an unsupported version", async () => {
    const cs = new ControlStream(streamOf([serverSetup(0xff000004)]), sink());
    await expect(cs.handshake()).rejects.toThrow(
      "server selected unsupported version 0xff000004",
    );
  });

  it("rejects a first message other than SERVER_SETUP", async () => {
    const cs = new ControlStream(streamOf([encoded[0]!]), sink());
    await expect(cs.handshake()).rejects.toThrow(
      "invalid first message on control stream",
    );
  });

  it("rejects a closed stream during the handshake", async () => {
    const cs = new ControlStream(streamOf([]), sink());
    await expect(cs.handshake()).rejects.toThrow("control stream closed");
  });

  it("calls onclose when the peer closes the stream", async () => {
    const cs = new ControlStream(streamOf(byteChunks(bytes)), sink());
    const received: ControlMessage[] = [];
    let closed = false;
    cs.onmessage = (m) => received.push(m);
    cs.onclose = () => (closed = true);
    cs.onerror = () => expect.unreachable();
    await cs.runReadLoop();
    expect(received).toEqual(controlMessages);
    expect(closed).toBe(true);
  });

  it("calls onerror when the stream is truncated", async () => {
    const truncated = bytes.subarray(0, bytes.byteLength - 1);
    const cs = new ControlStream(streamOf([truncated]), sink());
    let error: unknown;
    cs.onerror = (e) => (error = e);
    cs.onclose = () => expect.unreachable();
    await expect(cs.runReadLoop()).rejects.toBeInstanceOf(TruncatedError);
    expect(error).toBeInstanceOf(TruncatedError);
  });
});
