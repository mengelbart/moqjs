import { describe, expect, it } from "vitest";
import {
  BufferReader,
  MAX_OBJECT_PAYLOAD_LENGTH,
  TruncatedError,
} from "./buffer";
import type { BufferWriter } from "./buffer";
import {
  decodeObjectDatagram,
  decodeObjectStreamHeader,
  decodeStreamHeaderGroup,
  decodeStreamHeaderGroupObject,
  decodeStreamHeaderTrack,
  decodeStreamHeaderTrackObject,
  encodeObjectDatagram,
  encodeObjectStreamHeader,
  encodeStreamHeaderGroup,
  encodeStreamHeaderGroupObject,
  encodeStreamHeaderTrack,
  encodeStreamHeaderTrackObject,
} from "./data_messages";
import { MessageType } from "./message_type";
import { encode } from "./test_util";

function roundTrip<T>(
  m: T,
  enc: (w: BufferWriter, m: T) => void,
  dec: (r: BufferReader) => T,
): T {
  const r = new BufferReader(encode((w) => enc(w, m)));
  const decoded = dec(r);
  expect(r.remaining).toBe(0);
  return decoded;
}

describe("data stream messages", () => {
  it("round trips OBJECT_STREAM header", () => {
    const m = {
      type: MessageType.ObjectStream as const,
      subscribeId: 1,
      trackAlias: 2,
      groupId: 2n ** 62n - 1n,
      objectId: 4,
      publisherPriority: 5,
      objectStatus: 3,
    };
    expect(
      roundTrip(m, encodeObjectStreamHeader, decodeObjectStreamHeader),
    ).toEqual(m);
  });

  it("round trips OBJECT_DATAGRAM with payload and with status", () => {
    const withPayload = {
      type: MessageType.ObjectDatagram as const,
      subscribeId: 1,
      trackAlias: 2,
      groupId: 2n ** 62n - 1n,
      objectId: 4,
      publisherPriority: 5,
      objectStatus: 0,
      objectPayload: new Uint8Array(1200).fill(3),
    };
    const withStatus = {
      ...withPayload,
      objectStatus: 3,
      objectPayload: new Uint8Array(),
    };
    for (const m of [withPayload, withStatus]) {
      expect(roundTrip(m, encodeObjectDatagram, decodeObjectDatagram)).toEqual(
        m,
      );
    }
  });

  it("rejects a truncated OBJECT_DATAGRAM header", () => {
    const bytes = encode((w) => {
      w.writeVarint(1);
      w.writeVarint(2);
      w.writeVarint(3);
    });
    expect(() => decodeObjectDatagram(new BufferReader(bytes))).toThrow(
      TruncatedError,
    );
  });

  it("round trips STREAM_HEADER_TRACK", () => {
    const m = {
      type: MessageType.StreamHeaderTrack as const,
      subscribeId: 1,
      trackAlias: 16384,
      publisherPriority: 255,
    };
    expect(
      roundTrip(m, encodeStreamHeaderTrack, decodeStreamHeaderTrack),
    ).toEqual(m);
  });

  it("round trips STREAM_HEADER_GROUP", () => {
    const m = {
      type: MessageType.StreamHeaderGroup as const,
      subscribeId: 1,
      trackAlias: 2,
      groupId: 3,
      publisherPriority: 0,
    };
    expect(
      roundTrip(m, encodeStreamHeaderGroup, decodeStreamHeaderGroup),
    ).toEqual(m);
  });

  it("round trips track objects with payload and with status", () => {
    const withPayload = {
      groupId: 1,
      objectId: 2,
      objectStatus: undefined,
      objectPayload: new Uint8Array([1, 2, 3]),
    };
    const withStatus = {
      groupId: 1,
      objectId: 3,
      objectStatus: 3,
      objectPayload: new Uint8Array(),
    };
    for (const m of [withPayload, withStatus]) {
      expect(
        roundTrip(
          m,
          encodeStreamHeaderTrackObject,
          decodeStreamHeaderTrackObject,
        ),
      ).toEqual(m);
    }
  });

  it("round trips group objects with payload and with status", () => {
    const withPayload = {
      objectId: 2,
      objectStatus: undefined,
      objectPayload: new Uint8Array(1000).fill(9),
    };
    const withStatus = {
      objectId: 3,
      objectStatus: 1,
      objectPayload: new Uint8Array(),
    };
    for (const m of [withPayload, withStatus]) {
      expect(
        roundTrip(
          m,
          encodeStreamHeaderGroupObject,
          decodeStreamHeaderGroupObject,
        ),
      ).toEqual(m);
    }
  });

  it("rejects object payloads over the length limit", () => {
    const bytes = encode((w) => {
      w.writeVarint(0);
      w.writeVarint(MAX_OBJECT_PAYLOAD_LENGTH + 1);
    });
    expect(() =>
      decodeStreamHeaderGroupObject(new BufferReader(bytes)),
    ).toThrow("exceeds limit");
  });
});
