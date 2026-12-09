import { describe, expect, it } from "vitest";
import { Reader, TruncatedError } from "./buffer";
import { ControlMessageType } from "./control";
import { SessionErrorCode } from "./errors";
import {
  EndOfRange,
  encodeFetch,
  encodeFetchOk,
  nextFetchPrior,
  parseFetch,
  parseFetchOk,
  readFetchEntry,
  readFetchHeader,
  writeFetchEntry,
  writeFetchHeader,
} from "./fetch";
import type { Fetch, FetchEntry, FetchPrior } from "./fetch";
import {
  DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  encodeControlMessage,
  readControlMessageFrame,
} from "./framing";
import { GroupOrder, writeMessageParameters } from "./parameters";
import { StreamType } from "./streams";
import { decode, encode, expectCode, hex } from "./test_util";
import { MAX_VI64 } from "./vi64";

function body(bytes: Uint8Array, type: number): Uint8Array {
  const f = readControlMessageFrame(
    new Reader(bytes),
    DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  );
  expect(f.type).toBe(type);
  return f.body;
}

const text = (s: string) => new TextEncoder().encode(s);

// Decodes all entries in bytes.
function readAll(
  bytes: Uint8Array,
  order: GroupOrder = GroupOrder.Ascending,
): FetchEntry[] {
  const r = new Reader(bytes);
  const out: FetchEntry[] = [];
  let prior: FetchPrior | undefined;
  while (r.remaining > 0) {
    const e = readFetchEntry(r, prior, order);
    prior = nextFetchPrior(prior, e);
    out.push(e);
  }
  return out;
}

function writeAll(
  entries: FetchEntry[],
  order: GroupOrder = GroupOrder.Ascending,
): Uint8Array {
  return encode((w) => {
    let prior: FetchPrior | undefined;
    for (const e of entries) {
      writeFetchEntry(w, e, prior, order);
      prior = nextFetchPrior(prior, e);
    }
  });
}

function obj(
  groupId: number,
  objectId: number,
  o: Partial<Extract<FetchEntry, { type: "object" }>> = {},
): FetchEntry {
  return {
    type: "object",
    groupId,
    subgroupId: 0,
    objectId,
    publisherPriority: 128,
    properties: [],
    payload: new Uint8Array(),
    ...o,
  };
}

describe("FETCH", () => {
  it("encodes the wire format", () => {
    expect(
      encodeFetch({
        requestId: 2,
        track: { namespace: [text("a")], name: text("b") },
        parameters: {
          locationFilter: {
            type: 0x4,
            start: { group: 1, object: 2 },
            end: { group: 3, object: 4 },
          },
        },
      }),
    ).toEqual(hex("16 0d 02 01 01 61 01 62 01 21 04 01 02 02 04"));
  });

  it("round trips", () => {
    const m: Fetch = {
      requestId: 4,
      track: { namespace: [text("x")], name: text("y") },
      parameters: {
        subscriberPriority: 1,
        groupOrder: 2,
        fillTimeout: 100,
        locationFilter: { type: 0x2, start: { group: 5, object: 0 } },
      },
    };
    expect(parseFetch(body(encodeFetch(m), ControlMessageType.Fetch))).toEqual(
      m,
    );
  });

  it("rejects parameters not allowed in FETCH", () => {
    const bytes = encodeControlMessage(ControlMessageType.Fetch, (w) => {
      w.writeVi64(0);
      w.writeVi64(0);
      w.writeVi64(0);
      writeMessageParameters(w, { paused: true });
    });
    expectCode(
      () => parseFetch(body(bytes, ControlMessageType.Fetch)),
      SessionErrorCode.InvalidParameter,
    );
  });
});

describe("FETCH_OK", () => {
  it("round trips as REQUEST_OK", () => {
    const m = {
      parameters: { expires: 10, largestObject: { group: 3, object: 4 } },
      trackProperties: [{ type: 2, value: 1 }],
    };
    const bytes = encodeFetchOk(m);
    expect(bytes[0]).toBe(ControlMessageType.RequestOk);
    expect(parseFetchOk(body(bytes, ControlMessageType.RequestOk))).toEqual(m);
  });

  it("rejects parameters not allowed in FETCH_OK", () => {
    const bytes = encodeFetchOk({
      parameters: { subscriberPriority: 1 },
      trackProperties: [],
    });
    expectCode(
      () => parseFetchOk(body(bytes, ControlMessageType.RequestOk)),
      SessionErrorCode.InvalidParameter,
    );
  });
});

describe("FETCH_HEADER", () => {
  it("encodes the stream type and Request ID", () => {
    const bytes = encode((w) => writeFetchHeader(w, 6));
    expect(bytes).toEqual(hex("05 06"));
    const r = new Reader(bytes);
    expect(r.readVi64()).toBe(StreamType.FetchHeader);
    expect(readFetchHeader(r)).toBe(6);
  });
});

describe("fetch objects", () => {
  it("decodes absolute IDs in the first object", () => {
    // Flags 0x1f: subgroup present, object and group delta, priority.
    expect(readAll(hex("1f 05 03 07 40 02 61 62"))).toEqual([
      obj(5, 7, {
        subgroupId: 3,
        publisherPriority: 0x40,
        payload: text("ab"),
      }),
    ]);
  });

  it("decodes deltas and prior fields", () => {
    const bytes = hex(
      // {1, 0} subgroup 0, priority 9
      "1c 01 00 09 00" +
        // {1, 1}: same group, next object, prior subgroup and priority
        "01 00" +
        // {1, 4}: object delta 1 means prior + 1 + 2, subgroup prior + 1
        "06 01 00" +
        // {3, 4}: group delta 1 means prior + 2, object ID prior + 1 = 5
        "08 01 00" +
        // {4, 2}: group and object delta, properties, datagram
        "6c 00 02 02 02 01 01 78",
    );
    expect(readAll(bytes)).toEqual([
      obj(1, 0, { publisherPriority: 9 }),
      obj(1, 1, { publisherPriority: 9 }),
      obj(1, 4, { publisherPriority: 9, subgroupId: 1 }),
      obj(3, 5, { publisherPriority: 9, subgroupId: 0 }),
      {
        type: "object",
        groupId: 4,
        objectId: 2,
        publisherPriority: 9,
        properties: [{ type: 2, value: 1 }],
        payload: text("x"),
      },
    ]);
  });

  it("decodes group deltas in descending order", () => {
    expect(
      readAll(hex("1c 09 00 05 00 0c 02 03 00"), GroupOrder.Descending),
    ).toEqual([
      obj(9, 0, { publisherPriority: 5 }),
      obj(6, 3, { publisherPriority: 5 }),
    ]);
  });

  it("decodes end of range indicators", () => {
    const bytes = hex(
      // End of Gone Range at {2, 3}, absolute as first entry
      "84 0c 02 03" +
        // object at {2, 5}
        "14 00 01 00" +
        // End of Unknown Range: group delta 0, object 5 + 1 + 1 = 7
        "81 0c 00 01" +
        // End of Non-Existent Range: group delta 2, absolute object 4
        "80 8c 02 04",
    );
    expect(readAll(bytes)).toEqual([
      {
        type: "end-of-range",
        status: EndOfRange.Gone,
        groupId: 2,
        objectId: 3,
      },
      obj(2, 5, { publisherPriority: 1 }),
      {
        type: "end-of-range",
        status: EndOfRange.Unknown,
        groupId: 2,
        objectId: 7,
      },
      {
        type: "end-of-range",
        status: EndOfRange.NonExistent,
        groupId: 4,
        objectId: 4,
      },
    ]);
  });

  it("keeps the prior subgroup and priority across an end of range", () => {
    const entries = readAll(hex("1f 01 02 00 07 00 82 0c 00 00 01 00"));
    expect(entries[2]).toEqual(
      obj(1, 2, { subgroupId: 2, publisherPriority: 7 }),
    );
  });

  it("decodes end of group and end of track", () => {
    const entries = readAll(hex("1c 01 00 01 00 80 80 0c 00 00 00 80 81"));
    expect(entries.map((e) => e.type)).toEqual([
      "object",
      "end-of-group",
      "object",
      "end-of-track",
    ]);
    expect(entries[2]).toMatchObject({ groupId: 2, objectId: 0 });
    let prior = nextFetchPrior(undefined, entries[0]!);
    prior = nextFetchPrior(prior, entries[1]!);
    expect(prior.objectId).toBe(MAX_VI64);
  });

  it("closes with MALFORMED_OBJECT on prior references in the first entry", () => {
    for (const b of [
      "14 01 01 00",
      "18 01 01 00",
      "0d 01 01 00",
      "0c 01 01 00",
      "80 80",
    ]) {
      expectCode(() => readAll(hex(b)), SessionErrorCode.MalformedObject);
    }
  });

  it("closes with MALFORMED_OBJECT on a prior subgroup after a datagram", () => {
    expectCode(
      () => readAll(hex("5c 01 00 01 00 01 00")),
      SessionErrorCode.MalformedObject,
    );
  });

  it("closes with MALFORMED_OBJECT on a prior priority after only a range", () => {
    expectCode(
      () => readAll(hex("80 8c 01 00 00 00")),
      SessionErrorCode.MalformedObject,
    );
  });

  it("closes with MALFORMED_OBJECT on unknown flags above 127", () => {
    expectCode(() => readAll(hex("80 82")), SessionErrorCode.MalformedObject);
    expectCode(() => readAll(hex("80 cc")), SessionErrorCode.MalformedObject);
  });

  it("closes with DELTA_ENCODING_OVERFLOW on out of range IDs", () => {
    // Descending group below 0.
    expectCode(
      () => readAll(hex("1c 01 00 01 00 08 01 00"), GroupOrder.Descending),
      SessionErrorCode.DeltaEncodingOverflow,
    );
    // Object after End of Group without an object delta.
    expectCode(
      () => readAll(hex("1c 01 00 01 00 80 80 00 00")),
      SessionErrorCode.DeltaEncodingOverflow,
    );
    // End of range below group 0.
    expectCode(
      () => readAll(hex("1c 00 00 01 00 80 8c 01 00"), GroupOrder.Descending),
      SessionErrorCode.DeltaEncodingOverflow,
    );
  });

  it("throws TruncatedError on partial entries", () => {
    const bytes = writeAll([obj(1, 2, { payload: text("abc") })]);
    for (let i = 0; i < bytes.byteLength; i++) {
      expect(() =>
        readFetchEntry(new Reader(bytes.subarray(0, i)), undefined, 1),
      ).toThrow(TruncatedError);
    }
  });

  it("round trips with the shortest encoding", () => {
    const entries: FetchEntry[] = [
      {
        type: "end-of-range",
        status: EndOfRange.Unknown,
        groupId: 0,
        objectId: 4,
      },
      obj(1, 0, { subgroupId: 5, publisherPriority: 1 }),
      obj(1, 1, { subgroupId: 5, publisherPriority: 1 }),
      obj(1, 9, { subgroupId: 6, publisherPriority: 2 }),
      { type: "end-of-group" },
      obj(2, 0, { subgroupId: 0, properties: [{ type: 4, value: 2 }] }),
      {
        type: "end-of-range",
        status: EndOfRange.TimedOut,
        groupId: 2,
        objectId: 3,
      },
      {
        type: "end-of-range",
        status: EndOfRange.Gone,
        groupId: 5,
        objectId: 0,
      },
      {
        type: "object",
        groupId: 2n ** 62n,
        objectId: MAX_VI64,
        publisherPriority: 0,
        properties: [],
        payload: text("z"),
      },
      { type: "end-of-track" },
    ];
    const bytes = writeAll(entries);
    expect(readAll(bytes)).toEqual(entries);
    // Second object: flags only, no fields.
    expect(writeAll(entries.slice(1, 3)).subarray(-2)).toEqual(hex("01 00"));

    const desc: FetchEntry[] = [obj(9, 3), obj(9, 4), obj(2, 0), obj(0, 7)];
    expect(readAll(writeAll(desc, 2), 2)).toEqual(desc);
  });

  it("rejects entries out of group order when writing", () => {
    expect(() => writeAll([obj(2, 0), obj(1, 0)])).toThrow();
    expect(() => writeAll([obj(2, 3), obj(2, 1)])).toThrow();
  });

  it("decodes through the test helper", () => {
    expect(
      decode(hex("1c 00 00 01 00"), (r) => readFetchEntry(r, undefined, 1)),
    ).toEqual(obj(0, 0, { publisherPriority: 1 }));
  });
});
