import { describe, expect, it } from "vitest";
import { Reader, TruncatedError } from "./buffer";
import { SessionErrorCode } from "./errors";
import {
  DEFAULT_PUBLISHER_PRIORITY,
  ObjectStatusCode,
  PADDING_DATAGRAM_TYPE,
  SubgroupIdMode,
  TrackPropertyType,
  defaultPublisherPriority,
  encodeObjectDatagram,
  parseDatagram,
  readSubgroupHeader,
  readSubgroupObject,
  writeSubgroupHeader,
  writeSubgroupObject,
} from "./objects";
import type { ObjectDatagram, SubgroupHeader, WireObject } from "./objects";
import { decode, encode, expectCode, hex } from "./test_util";

function header(bytes: Uint8Array): SubgroupHeader {
  return decode(bytes, (r) => readSubgroupHeader(r, r.readVi64()));
}

function object(
  o: Partial<WireObject> & { objectId: WireObject["objectId"] },
): WireObject {
  return {
    properties: [],
    status: ObjectStatusCode.Normal,
    payload: new Uint8Array(),
    ...o,
  };
}

describe("SUBGROUP_HEADER", () => {
  it("parses the fields selected by the type flags", () => {
    expect(header(hex("30 07 05"))).toEqual({
      trackAlias: 7,
      groupId: 5,
      subgroupIdMode: SubgroupIdMode.Zero,
      publisherPriority: undefined,
      hasProperties: false,
      endOfGroup: false,
      firstObject: false,
    });
    const h = header(hex("7d 07 05 09"));
    expect(h).toMatchObject({
      subgroupIdMode: SubgroupIdMode.Present,
      subgroupId: 9,
      hasProperties: true,
      endOfGroup: true,
      firstObject: true,
    });
    expect(h.publisherPriority).toBeUndefined();
    expect(header(hex("12 07 05 40"))).toMatchObject({
      subgroupIdMode: SubgroupIdMode.FirstObjectId,
      publisherPriority: 0x40,
    });
  });

  it("round-trips", () => {
    const headers: SubgroupHeader[] = [
      {
        trackAlias: 1,
        groupId: 2,
        subgroupIdMode: SubgroupIdMode.Present,
        subgroupId: 3,
        publisherPriority: 4,
        hasProperties: true,
        endOfGroup: true,
        firstObject: true,
      },
      {
        trackAlias: 2n ** 64n - 1n,
        groupId: 0,
        subgroupIdMode: SubgroupIdMode.FirstObjectId,
        hasProperties: false,
        endOfGroup: false,
        firstObject: false,
      },
    ];
    for (const h of headers) {
      expect(header(encode((w) => writeSubgroupHeader(w, h)))).toEqual({
        publisherPriority: undefined,
        ...h,
      });
    }
  });

  it("rejects invalid type flags with INVALID_STREAM_HEADER", () => {
    for (const type of [0x00, 0x0f, 0x16, 0x76, 0x80, 0x90]) {
      expectCode(
        () => readSubgroupHeader(new Reader(hex("07 05 00")), type),
        SessionErrorCode.InvalidStreamHeader,
      );
    }
  });
});

describe("subgroup objects", () => {
  it("decodes Object ID deltas", () => {
    const bytes = hex("05 01 aa 00 01 bb 02 01 cc");
    const r = new Reader(bytes);
    const ids = [];
    let prev;
    while (r.remaining > 0) {
      const o = readSubgroupObject(r, false, prev);
      ids.push(o.objectId);
      prev = o.objectId;
    }
    expect(ids).toEqual([5, 6, 9]);
  });

  it("reads the status of empty objects", () => {
    expect(
      decode(hex("00 00 03"), (r) => readSubgroupObject(r, false)),
    ).toEqual(object({ objectId: 0, status: ObjectStatusCode.EndOfGroup }));
    expect(
      decode(hex("00 00 00"), (r) => readSubgroupObject(r, false)),
    ).toEqual(object({ objectId: 0 }));
  });

  it("reads properties when the header has the PROPERTIES flag", () => {
    expect(
      decode(hex("00 02 02 05 01 aa"), (r) => readSubgroupObject(r, true)),
    ).toEqual(
      object({
        objectId: 0,
        properties: [{ type: 2, value: 5 }],
        payload: hex("aa"),
      }),
    );
    expect(
      decode(hex("00 00 00 04"), (r) => readSubgroupObject(r, true)),
    ).toEqual(object({ objectId: 0, status: ObjectStatusCode.EndOfTrack }));
  });

  it("round-trips", () => {
    const objects = [
      object({ objectId: 3, payload: hex("0102") }),
      object({ objectId: 4, properties: [{ type: 1, value: hex("ff") }] }),
      object({ objectId: 10, status: ObjectStatusCode.EndOfGroup }),
    ];
    for (const hasProperties of [true, false]) {
      const list = hasProperties ? objects : [objects[0]!, objects[2]!];
      const bytes = encode((w) => {
        let prev;
        for (const o of list) {
          writeSubgroupObject(w, o, hasProperties, prev);
          prev = o.objectId;
        }
      });
      const r = new Reader(bytes);
      const out = [];
      let prev;
      while (r.remaining > 0) {
        const o = readSubgroupObject(r, hasProperties, prev);
        out.push(o);
        prev = o.objectId;
      }
      expect(out).toEqual(list);
    }
  });

  it("rejects an unknown status with INVALID_OBJECT_STATUS", () => {
    for (const status of ["01", "02", "05"]) {
      expectCode(
        () => readSubgroupObject(new Reader(hex(`00 00 ${status}`)), false),
        SessionErrorCode.InvalidObjectStatus,
      );
    }
  });

  it("rejects properties on a non-normal object with INVALID_OBJECT_STATUS", () => {
    expectCode(
      () => readSubgroupObject(new Reader(hex("00 02 02 05 00 03")), true),
      SessionErrorCode.InvalidObjectStatus,
    );
  });

  it("rejects truncated properties with MALFORMED_OBJECT", () => {
    expectCode(
      () => readSubgroupObject(new Reader(hex("00 01 03 00")), true),
      SessionErrorCode.MalformedObject,
    );
  });

  it("rejects an Object ID overflow with DELTA_ENCODING_OVERFLOW", () => {
    expectCode(
      () =>
        readSubgroupObject(new Reader(hex("00 01 aa")), false, 2n ** 64n - 1n),
      SessionErrorCode.DeltaEncodingOverflow,
    );
  });

  it("throws TruncatedError on incomplete input", () => {
    for (const bytes of ["", "00", "00 02 aa"]) {
      expect(() => readSubgroupObject(new Reader(hex(bytes)), false)).toThrow(
        TruncatedError,
      );
    }
  });
});

describe("OBJECT_DATAGRAM", () => {
  it("parses a datagram with all optional fields", () => {
    expect(parseDatagram(hex("03 07 05 09 40 02 02 01 aa bb"))).toEqual({
      trackAlias: 7,
      groupId: 5,
      objectId: 9,
      publisherPriority: 0x40,
      properties: [{ type: 2, value: 1 }],
      status: ObjectStatusCode.Normal,
      payload: hex("aa bb"),
      endOfGroup: true,
    });
  });

  it("parses a datagram with a status", () => {
    expect(parseDatagram(hex("2c 07 05 04"))).toEqual({
      trackAlias: 7,
      groupId: 5,
      objectId: 0,
      properties: [],
      status: ObjectStatusCode.EndOfTrack,
      payload: new Uint8Array(),
      endOfGroup: false,
    });
  });

  it("returns null for padding", () => {
    expect(
      parseDatagram(encode((w) => w.writeVi64(PADDING_DATAGRAM_TYPE))),
    ).toBeNull();
  });

  it("round-trips", () => {
    const datagrams: ObjectDatagram[] = [
      {
        trackAlias: 1,
        groupId: 2,
        objectId: 3,
        publisherPriority: 4,
        properties: [{ type: 2, value: 1 }],
        status: ObjectStatusCode.Normal,
        payload: hex("aabb"),
        endOfGroup: true,
      },
      {
        trackAlias: 1,
        groupId: 2,
        objectId: 0,
        properties: [],
        status: ObjectStatusCode.EndOfGroup,
        payload: new Uint8Array(),
        endOfGroup: false,
      },
      {
        trackAlias: 1,
        groupId: 2,
        objectId: 7,
        properties: [],
        status: ObjectStatusCode.Normal,
        payload: new Uint8Array(),
        endOfGroup: false,
      },
    ];
    for (const d of datagrams) {
      expect(parseDatagram(encodeObjectDatagram(d))).toEqual(d);
    }
  });

  it("rejects invalid types with INVALID_STREAM_HEADER", () => {
    for (const type of ["10", "40", "22", "8080"]) {
      expectCode(
        () => parseDatagram(hex(`${type} 07 05 00`)),
        SessionErrorCode.InvalidStreamHeader,
      );
    }
  });

  it("rejects malformed datagrams with MALFORMED_OBJECT", () => {
    for (const bytes of ["0c 07", "0d 07 05 00", "2c 07 05 00 aa"]) {
      expectCode(
        () => parseDatagram(hex(bytes)),
        SessionErrorCode.MalformedObject,
      );
    }
  });

  it("rejects invalid statuses with INVALID_OBJECT_STATUS", () => {
    expectCode(
      () => parseDatagram(hex("2c 07 05 01")),
      SessionErrorCode.InvalidObjectStatus,
    );
    expectCode(
      () => parseDatagram(hex("2d 07 05 02 02 01 03")),
      SessionErrorCode.InvalidObjectStatus,
    );
  });
});

describe("defaultPublisherPriority", () => {
  it("reads the track property or defaults to 128", () => {
    expect(defaultPublisherPriority([])).toBe(DEFAULT_PUBLISHER_PRIORITY);
    expect(
      defaultPublisherPriority([
        { type: TrackPropertyType.DefaultPublisherPriority, value: 3 },
      ]),
    ).toBe(3);
  });

  it("rejects values above 255 with MALFORMED_KEY_VALUE", () => {
    expectCode(
      () =>
        defaultPublisherPriority([
          { type: TrackPropertyType.DefaultPublisherPriority, value: 256 },
        ]),
      SessionErrorCode.MalformedKeyValue,
    );
  });
});
