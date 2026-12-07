import { describe, expect, it } from "vitest";
import { MAX_OBJECT_PAYLOAD_LENGTH, TruncatedError } from "./buffer";
import type { BufferWriter } from "./buffer";
import {
  encodeObjectStreamHeader,
  encodeStreamHeaderGroup,
  encodeStreamHeaderGroupObject,
  encodeStreamHeaderTrack,
  encodeStreamHeaderTrackObject,
} from "./data_messages";
import type { ObjectMsg } from "./data_messages";
import { MessageType } from "./message_type";
import { ObjectStreamDecoder } from "./object_stream";
import { StreamReader } from "./stream_reader";
import {
  byteChunks,
  concat,
  encode,
  randomChunks,
  seededRandom,
  streamOf,
} from "./test_util";

interface Fixture {
  bytes: Uint8Array;
  objects: ObjectMsg[];
  // Offsets at which the stream may end cleanly, mapped to the object count.
  boundaries: Map<number, number>;
}

function build(
  header: (w: BufferWriter) => void,
  objects: { obj: ObjectMsg; enc: (w: BufferWriter) => void }[],
): Fixture {
  const parts = [encode(header)];
  const boundaries = new Map<number, number>();
  let offset = parts[0]!.byteLength;
  boundaries.set(offset, 0);
  objects.forEach(({ enc }, i) => {
    const b = encode(enc);
    parts.push(b);
    offset += b.byteLength;
    boundaries.set(offset, i + 1);
  });
  return {
    bytes: concat(...parts),
    objects: objects.map((o) => o.obj),
    boundaries,
  };
}

const payloads = [
  new Uint8Array([1, 2, 3]),
  new Uint8Array(),
  new Uint8Array(300).fill(0xab),
  new Uint8Array([0xff]),
];

function trackFixture(): Fixture {
  const subscribeId = 7;
  const trackAlias = 2n ** 62n - 1n;
  const publisherPriority = 128;
  return build(
    (w) => {
      w.writeVarint(MessageType.StreamHeaderTrack);
      encodeStreamHeaderTrack(w, {
        type: MessageType.StreamHeaderTrack,
        subscribeId,
        trackAlias,
        publisherPriority,
      });
    },
    payloads.map((objectPayload, i) => {
      const groupId = i * 1000;
      const objectId = i;
      const objectStatus = objectPayload.byteLength === 0 ? 3 : 0;
      return {
        obj: {
          type: MessageType.StreamHeaderTrack,
          subscribeId,
          trackAlias,
          groupId,
          objectId,
          publisherPriority,
          objectStatus,
          objectPayload,
        },
        enc: (w: BufferWriter) =>
          encodeStreamHeaderTrackObject(w, {
            groupId,
            objectId,
            objectStatus,
            objectPayload,
          }),
      };
    }),
  );
}

function groupFixture(): Fixture {
  const subscribeId = 2 ** 30;
  const trackAlias = 1;
  const groupId = 16383;
  const publisherPriority = 0;
  return build(
    (w) => {
      w.writeVarint(MessageType.StreamHeaderGroup);
      encodeStreamHeaderGroup(w, {
        type: MessageType.StreamHeaderGroup,
        subscribeId,
        trackAlias,
        groupId,
        publisherPriority,
      });
    },
    payloads.map((objectPayload, i) => {
      const objectId = 64 + i;
      const objectStatus = objectPayload.byteLength === 0 ? 1 : 0;
      return {
        obj: {
          type: MessageType.StreamHeaderGroup,
          subscribeId,
          trackAlias,
          groupId,
          objectId,
          publisherPriority,
          objectStatus,
          objectPayload,
        },
        enc: (w: BufferWriter) =>
          encodeStreamHeaderGroupObject(w, {
            objectId,
            objectStatus,
            objectPayload,
          }),
      };
    }),
  );
}

const objectStreamObject: ObjectMsg = {
  type: MessageType.ObjectStream,
  subscribeId: 1,
  trackAlias: 2,
  groupId: 3,
  objectId: 4,
  publisherPriority: 5,
  objectStatus: 0,
  objectPayload: new Uint8Array(500).map((_, i) => i & 0xff),
};

function objectStreamHeader(w: BufferWriter) {
  const o = objectStreamObject;
  w.writeVarint(MessageType.ObjectStream);
  encodeObjectStreamHeader(w, {
    type: MessageType.ObjectStream,
    subscribeId: o.subscribeId,
    trackAlias: o.trackAlias,
    groupId: o.groupId,
    objectId: o.objectId,
    publisherPriority: o.publisherPriority,
    objectStatus: o.objectStatus,
  });
}

function objectStreamFixture(): Fixture {
  const header = encode(objectStreamHeader);
  const bytes = concat(header, objectStreamObject.objectPayload);
  return {
    bytes,
    objects: [objectStreamObject],
    boundaries: new Map([[bytes.byteLength, 1]]),
  };
}

async function decodeAll(chunks: Uint8Array[]): Promise<ObjectMsg[]> {
  const decoder = new ObjectStreamDecoder(new StreamReader(streamOf(chunks)));
  const out: ObjectMsg[] = [];
  for (;;) {
    const o = await decoder.next();
    if (!o) {
      break;
    }
    out.push(o);
  }
  expect(await decoder.next()).toBeNull();
  return out;
}

const fixtures: [string, () => Fixture][] = [
  ["track stream", trackFixture],
  ["group stream", groupFixture],
  ["object stream", objectStreamFixture],
];

describe("ObjectStreamDecoder", () => {
  describe.each(fixtures)("%s", (_, fixture) => {
    const f = fixture();

    it("decodes a single chunk", async () => {
      expect(await decodeAll([f.bytes])).toEqual(f.objects);
    });

    it("decodes one byte per chunk", async () => {
      expect(await decodeAll(byteChunks(f.bytes))).toEqual(f.objects);
    });

    it("decodes random splits", async () => {
      const rand = seededRandom(0x6d6f71);
      for (let i = 0; i < 50; i++) {
        expect(await decodeAll(randomChunks(f.bytes, rand))).toEqual(f.objects);
      }
    });

    it("ends cleanly at boundaries and fails on truncation", async () => {
      // An OBJECT_STREAM payload extends to the end, so only header cuts fail.
      const end =
        f.objects[0]!.type === MessageType.ObjectStream
          ? f.bytes.byteLength - objectStreamObject.objectPayload.byteLength
          : f.bytes.byteLength;
      for (let cut = 0; cut < end; cut++) {
        const chunks = byteChunks(f.bytes.subarray(0, cut));
        const count = f.boundaries.get(cut);
        if (count === undefined) {
          await expect(decodeAll(chunks)).rejects.toBeInstanceOf(
            TruncatedError,
          );
        } else {
          expect(await decodeAll(chunks)).toEqual(f.objects.slice(0, count));
        }
      }
    });
  });

  it("returns the remaining bytes of an OBJECT_STREAM as payload", async () => {
    const header = encode(objectStreamHeader);
    expect(await decodeAll([header])).toEqual([
      { ...objectStreamObject, objectPayload: new Uint8Array() },
    ]);
  });

  it("rejects OBJECT_STREAM payloads over the length limit", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    const chunks = [encode(objectStreamHeader)];
    for (let n = 0; n <= MAX_OBJECT_PAYLOAD_LENGTH; n += chunk.byteLength) {
      chunks.push(chunk);
    }
    await expect(decodeAll(chunks)).rejects.toThrow("exceeds limit");
  });

  it("rejects unknown stream types", async () => {
    await expect(
      decodeAll([encode((w) => w.writeVarint(MessageType.Subscribe))]),
    ).rejects.toThrow("unexpected message type: 3");
  });
});
