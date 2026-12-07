import { describe, expect, it } from "vitest";
import { BufferReader, BufferWriter, TruncatedError } from "./buffer";
import { MAX_VAR_INT_8, varintLength } from "./varint";
import type { varint } from "./varint";
import { encode } from "./test_util";

function roundTrip(v: varint): { decoded: varint; bytes: Uint8Array } {
  const bytes = encode((w) => w.writeVarint(v));
  const r = new BufferReader(bytes);
  const decoded = r.readVarint();
  expect(r.remaining).toBe(0);
  return { decoded, bytes };
}

describe("varint", () => {
  const cases: [varint, number][] = [
    [0, 1],
    [63, 1],
    [64, 2],
    [16383, 2],
    [16384, 4],
    [2 ** 30 - 1, 4],
    [2 ** 30, 8],
    [Number.MAX_SAFE_INTEGER, 8],
    [2n ** 62n - 1n, 8],
  ];

  it.each(cases)("round trips %s in %i bytes", (v, length) => {
    const { decoded, bytes } = roundTrip(v);
    expect(bytes.byteLength).toBe(length);
    expect(varintLength(v)).toBe(length);
    expect(BigInt(decoded)).toBe(BigInt(v));
  });

  it("decodes values up to MAX_SAFE_INTEGER as number", () => {
    expect(roundTrip(Number.MAX_SAFE_INTEGER).decoded).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(roundTrip(BigInt(Number.MAX_SAFE_INTEGER)).decoded).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(roundTrip(5n).decoded).toBe(5);
  });

  it("decodes values above MAX_SAFE_INTEGER as bigint", () => {
    const v = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
    expect(roundTrip(v).decoded).toBe(v);
    expect(roundTrip(MAX_VAR_INT_8).decoded).toBe(MAX_VAR_INT_8);
  });

  it("decodes non-minimal encodings of small values as number", () => {
    const encodings = [
      new Uint8Array([0x40, 0x05]),
      new Uint8Array([0x80, 0x00, 0x00, 0x05]),
      new Uint8Array([0xc0, 0, 0, 0, 0, 0, 0, 0x05]),
    ];
    for (const e of encodings) {
      expect(new BufferReader(e).readVarint()).toBe(5);
    }
  });

  it.each([
    -1,
    -1n,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    2n ** 62n,
  ])("rejects %s on encode", (v) => {
    expect(() => new BufferWriter().writeVarint(v)).toThrow();
  });

  it("throws TruncatedError with the needed length", () => {
    const r = new BufferReader(new Uint8Array([0x80, 0x00]));
    try {
      r.readVarint();
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(TruncatedError);
      expect((e as TruncatedError).needed).toBe(4);
    }
    expect(r.offset).toBe(0);
  });
});
