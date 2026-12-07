import { describe, expect, it } from "vitest";
import { Reader, TruncatedError } from "./buffer";
import { decode, encode, hex } from "./test_util";
import { MAX_VI64, addVi64, vi64Length, vi64LengthFromFirstByte } from "./vi64";
import type { varint } from "./vi64";

describe("vi64", () => {
  // Table 4 of draft-ietf-moq-transport-23 §8.1.
  const examples: [string, varint][] = [
    ["25", 37],
    ["8025", 37],
    ["bbbd", 15293],
    ["ed7f3e7d", 226442877],
    ["faa1a0e403d8", 2893212287960],
    ["fc8998abc66bc0", 151288809941952],
    ["fefa318fa8e3ca11", 70423237261249041n],
    ["ffffffffffffffffff", 18446744073709551615n],
  ];

  it.each(examples)("decodes %s as %s", (bytes, value) => {
    expect(decode(hex(bytes), (r) => r.readVi64())).toBe(value);
  });

  it.each(examples.filter(([b]) => b !== "8025"))(
    "encodes %s minimally",
    (bytes, value) => {
      expect(encode((w) => w.writeVi64(value))).toEqual(hex(bytes));
    },
  );

  const boundaries: [varint, number][] = [
    [0, 1],
    [127, 1],
    [128, 2],
    [16383, 2],
    [16384, 3],
    [2 ** 21 - 1, 3],
    [2 ** 21, 4],
    [2 ** 28 - 1, 4],
    [2 ** 28, 5],
    [2 ** 35 - 1, 5],
    [2 ** 35, 6],
    [2 ** 42 - 1, 6],
    [2 ** 42, 7],
    [2 ** 49 - 1, 7],
    [2 ** 49, 8],
    [Number.MAX_SAFE_INTEGER, 8],
    [2n ** 56n - 1n, 8],
    [2n ** 56n, 9],
    [MAX_VI64, 9],
  ];

  it.each(boundaries)("round trips %s in %i bytes", (v, length) => {
    const bytes = encode((w) => w.writeVi64(v));
    expect(bytes.byteLength).toBe(length);
    expect(vi64Length(v)).toBe(length);
    expect(vi64LengthFromFirstByte(bytes[0]!)).toBe(length);
    expect(BigInt(decode(bytes, (r) => r.readVi64()))).toBe(BigInt(v));
  });

  it("decodes safe integers as number and larger values as bigint", () => {
    const safe = encode((w) => w.writeVi64(BigInt(Number.MAX_SAFE_INTEGER)));
    expect(decode(safe, (r) => r.readVi64())).toBe(Number.MAX_SAFE_INTEGER);
    const big = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
    expect(
      decode(
        encode((w) => w.writeVi64(big)),
        (r) => r.readVi64(),
      ),
    ).toBe(big);
  });

  it("decodes every non-minimal encoding of 0 and 5", () => {
    for (let length = 1; length <= 9; length++) {
      const zero = new Uint8Array(length);
      zero[0] = length === 9 ? 0xff : (0xff00 >> (length - 1)) & 0xff;
      expect(decode(zero, (r) => r.readVi64())).toBe(0);
      const five = zero.slice();
      five[length - 1] = (five[length - 1] ?? 0) | 5;
      expect(decode(five, (r) => r.readVi64())).toBe(5);
    }
  });

  it("rejects values that cannot be encoded", () => {
    for (const v of [
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      MAX_VI64 + 1n,
      -1n,
    ]) {
      expect(() => encode((w) => w.writeVi64(v))).toThrow();
    }
  });

  it("throws TruncatedError with the needed length", () => {
    const bytes = hex("ffffffffffffffffff");
    for (let n = 0; n < bytes.byteLength; n++) {
      const r = new Reader(bytes.subarray(0, n));
      try {
        r.readVi64();
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(TruncatedError);
        expect((e as TruncatedError).needed).toBe(n === 0 ? 1 : 9);
      }
    }
  });

  it("adds with overflow detection", () => {
    expect(addVi64(1, 2)).toBe(3);
    expect(addVi64(Number.MAX_SAFE_INTEGER, 1)).toBe(2n ** 53n);
    expect(addVi64(MAX_VI64 - 1n, 1)).toBe(MAX_VI64);
    expect(addVi64(MAX_VI64, 1)).toBeUndefined();
  });
});
