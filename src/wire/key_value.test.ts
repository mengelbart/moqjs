import { describe, expect, it } from "vitest";
import { SessionErrorCode } from "./errors";
import { readKeyValuePairs, writeKeyValuePairs } from "./key_value";
import type { KeyValuePair } from "./key_value";
import { decode, encode, expectCode, hex } from "./test_util";
import { MAX_VI64 } from "./vi64";

describe("key-value pairs", () => {
  it("encodes types as deltas in ascending order", () => {
    const pairs: KeyValuePair[] = [
      { type: 5, value: hex("abcd") },
      { type: 2, value: 300 },
      { type: 5, value: new Uint8Array() },
    ];
    // 2 -> delta 2, value 300; 5 -> delta 3, len 2; 5 -> delta 0, len 0
    expect(encode((w) => writeKeyValuePairs(w, pairs))).toEqual(
      hex("02 812c 03 02abcd 00 00"),
    );
  });

  it("round trips", () => {
    const pairs: KeyValuePair[] = [
      { type: 0, value: 0 },
      { type: 1, value: new Uint8Array(0xffff).fill(1) },
      { type: 0x3800, value: 2n ** 63n },
      { type: MAX_VI64, value: hex("01") },
    ];
    const bytes = encode((w) => writeKeyValuePairs(w, pairs));
    expect(decode(bytes, readKeyValuePairs)).toEqual(pairs);
  });

  it("decodes an empty sequence", () => {
    expect(decode(new Uint8Array(), readKeyValuePairs)).toEqual([]);
  });

  it("rejects type delta overflow", () => {
    expectCode(
      () => decode(hex("ffffffffffffffffff 01 00 01 00"), readKeyValuePairs),
      SessionErrorCode.DeltaEncodingOverflow,
    );
  });

  it("rejects values longer than 2^16-1", () => {
    expectCode(
      () => decode(hex("01 c10000"), readKeyValuePairs),
      SessionErrorCode.FieldLengthExceeded,
    );
  });

  it("rejects mismatched value kinds on encode", () => {
    expect(() =>
      encode((w) => writeKeyValuePairs(w, [{ type: 2, value: hex("00") }])),
    ).toThrow();
    expect(() =>
      encode((w) => writeKeyValuePairs(w, [{ type: 3, value: 1 }])),
    ).toThrow();
  });
});
