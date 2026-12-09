import { describe, expect, it } from "vitest";
import { Reader } from "./buffer";
import { ControlMessageType, encodeSetup, parseServerSetup } from "./control";
import {
  DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  encodeControlMessage,
  readControlMessageFrame,
} from "./framing";
import {
  MAX_GREASE,
  greaseKeyValuePairs,
  greaseValue,
  isGrease,
  randomGrease,
} from "./grease";
import { isOddType, readKeyValuePairs, writeKeyValuePairs } from "./key_value";
import type { KeyValuePair } from "./key_value";
import {
  ObjectStatusCode,
  TrackPropertyType,
  defaultPublisherPriority,
  encodeObjectDatagram,
  parseDatagram,
  readSubgroupObject,
  writeSubgroupObject,
} from "./objects";
import type { ObjectDatagram, WireObject } from "./objects";
import {
  ErrorDetailType,
  RequestErrorCode,
  encodePublishDone,
  encodeRedirect,
  encodeRequestError,
  encodeSubscribeOk,
  parsePublishDone,
  parseRequestError,
  parseSubscribeOk,
} from "./request";
import { decode, encode, hex } from "./test_util";
import { vi64Length } from "./vi64";

function body(bytes: Uint8Array): Uint8Array {
  return readControlMessageFrame(
    new Reader(bytes),
    DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  ).body;
}

// Grease types of several vi64 lengths. Odd types carry bytes.
const GREASE: KeyValuePair[] = [
  { type: greaseValue(0), value: new Uint8Array([1, 2, 3]) },
  { type: greaseValue(1), value: 7 },
  { type: greaseValue(2), value: new Uint8Array() },
  { type: greaseValue(1001), value: 2n ** 63n },
  { type: greaseValue(2n ** 40n), value: hex("ff") },
  { type: MAX_GREASE, value: 0 },
];

describe("grease values", () => {
  it("follow 0x7f * N + 0x9D", () => {
    expect(greaseValue(0)).toBe(0x9d);
    expect(greaseValue(1)).toBe(0x11c);
    expect(greaseValue((MAX_GREASE - 0x9dn) / 0x7fn)).toBe(MAX_GREASE);
    expect(() => greaseValue((MAX_GREASE - 0x9dn) / 0x7fn + 1n)).toThrow();
    expect(() => greaseValue(-1)).toThrow();
  });

  it("are recognized", () => {
    for (const v of [0x9d, 0x11c, 0x19b, MAX_GREASE]) {
      expect(isGrease(v)).toBe(true);
    }
    for (const v of [0, 0x1e, 0x9c, 0x9e, 0x11d, MAX_GREASE + 0x7fn]) {
      expect(isGrease(v)).toBe(false);
    }
  });

  it("are generated at random with varying lengths", () => {
    const lengths = new Set<number>();
    for (let i = 0; i < 2000; i++) {
      const v = randomGrease();
      expect(isGrease(v)).toBe(true);
      lengths.add(vi64Length(v));
    }
    expect(lengths.size).toBeGreaterThan(4);
  });

  it("generates distinct key-value pairs that round trip", () => {
    for (let i = 0; i < 100; i++) {
      const pairs = greaseKeyValuePairs(3);
      expect(new Set(pairs.map((kv) => kv.type)).size).toBe(3);
      for (const kv of pairs) {
        expect(isGrease(kv.type)).toBe(true);
        expect(kv.value instanceof Uint8Array).toBe(isOddType(kv.type));
      }
      const decoded = decode(
        encode((w) => writeKeyValuePairs(w, pairs)),
        readKeyValuePairs,
      );
      expect(new Set(decoded)).toEqual(new Set(pairs));
    }
  });
});

describe("decoders tolerate grease", () => {
  it("SETUP ignores greased options, duplicates included", () => {
    const options = { implementation: "relay", maxRequestUpdates: 2 };
    const pairs = [...GREASE, { type: greaseValue(1), value: 8 }];
    expect(parseServerSetup(body(encodeSetup(options, pairs)))).toEqual(
      options,
    );
  });

  it("SETUP ignores random greased options", () => {
    for (let i = 0; i < 100; i++) {
      const bytes = encodeSetup({ maxFilterRanges: 3 }, greaseKeyValuePairs(2));
      expect(parseServerSetup(body(bytes))).toEqual({ maxFilterRanges: 3 });
    }
  });

  it("SUBSCRIBE_OK keeps greased track properties", () => {
    const m = {
      trackAlias: 1,
      parameters: {},
      trackProperties: [
        { type: TrackPropertyType.DefaultPublisherPriority, value: 9 },
        ...GREASE,
      ],
    };
    const parsed = parseSubscribeOk(body(encodeSubscribeOk(m)));
    expect(parsed.trackProperties).toHaveLength(m.trackProperties.length);
    expect(new Set(parsed.trackProperties)).toEqual(new Set(m.trackProperties));
    expect(defaultPublisherPriority(parsed.trackProperties)).toBe(9);
  });

  it("objects keep greased properties", () => {
    const o: WireObject = {
      objectId: 1,
      properties: GREASE,
      status: ObjectStatusCode.Normal,
      payload: hex("aa"),
    };
    const parsed = decode(
      encode((w) => writeSubgroupObject(w, o, true)),
      (r) => readSubgroupObject(r, true),
    );
    expect(new Set(parsed.properties)).toEqual(new Set(GREASE));

    const d: ObjectDatagram = {
      trackAlias: 1,
      groupId: 2,
      objectId: 3,
      properties: GREASE,
      status: ObjectStatusCode.Normal,
      payload: hex("bb"),
      endOfGroup: false,
    };
    expect(new Set(parseDatagram(encodeObjectDatagram(d))?.properties)).toEqual(
      new Set(GREASE),
    );
  });

  it("REQUEST_ERROR accepts greased codes and ignores greased details", () => {
    const m = parseRequestError(
      body(
        encodeRequestError({
          errorCode: greaseValue(5),
          retryInterval: 0,
          reason: "",
          details: [...GREASE, { type: greaseValue(0), value: hex("01") }],
        }),
      ),
    );
    expect(m.errorCode).toBe(greaseValue(5));
    expect(m.details).toHaveLength(GREASE.length + 1);
    expect(m.redirect).toBeUndefined();
    expect(m.unsupportedProperties).toBeUndefined();
  });

  it("REQUEST_ERROR finds known details among greased ones", () => {
    const redirect = {
      connectUri: "",
      track: { namespace: [hex("61")], name: hex("62") },
    };
    const m = parseRequestError(
      body(
        encodeRequestError({
          errorCode: RequestErrorCode.Redirect,
          retryInterval: 0,
          reason: "",
          details: [...GREASE, encodeRedirect(redirect)],
        }),
      ),
    );
    expect(m.redirect).toEqual(redirect);

    const u = parseRequestError(
      body(
        encodeRequestError({
          errorCode: RequestErrorCode.UnsupportedExtension,
          retryInterval: 0,
          reason: "",
          details: [
            ...GREASE,
            { type: ErrorDetailType.UnsupportedProperty, value: 0x4000 },
          ],
        }),
      ),
    );
    expect(u.unsupportedProperties).toEqual([0x4000]);
  });

  it("PUBLISH_DONE accepts greased status codes", () => {
    const m = { statusCode: MAX_GREASE, streamCount: 0, reason: "" };
    expect(parsePublishDone(body(encodePublishDone(m)))).toEqual(m);
  });

  it("SETUP accepts greased options written by hand", () => {
    // 0x9D (odd, 2 bytes) with a 1-byte value, then 0x11C (even) as delta 0x7f.
    const bytes = encodeControlMessage(ControlMessageType.Setup, (w) =>
      w.writeBytes(hex("809d 01 aa 7f 05")),
    );
    expect(parseServerSetup(body(bytes))).toEqual({});
  });
});
