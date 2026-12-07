import { describe, expect, it } from "vitest";
import { Reader, TruncatedError } from "./buffer";
import { SessionErrorCode } from "./errors";
import {
  compareLocation,
  readFullTrackName,
  readLocation,
  readReasonPhrase,
  readTrackNamespace,
  writeFullTrackName,
  writeLocation,
  writeReasonPhrase,
  writeTrackNamespace,
} from "./primitives";
import { decode, encode, expectCode, hex } from "./test_util";

const te = new TextEncoder();

describe("location", () => {
  it("round trips", () => {
    const l = { group: 2n ** 64n - 1n, object: 7 };
    const bytes = encode((w) => writeLocation(w, l));
    expect(decode(bytes, readLocation)).toEqual(l);
  });

  it("compares by group, then object", () => {
    const a = { group: 1, object: 9 };
    expect(compareLocation(a, { group: 2, object: 0 })).toBeLessThan(0);
    expect(compareLocation(a, { group: 1, object: 10 })).toBeLessThan(0);
    expect(compareLocation(a, { group: 1n, object: 9 })).toBe(0);
    expect(compareLocation({ group: 2n ** 60n, object: 0 }, a)).toBeGreaterThan(
      0,
    );
  });
});

describe("reason phrase", () => {
  it("round trips UTF-8", () => {
    const bytes = encode((w) => writeReasonPhrase(w, "nicht gefunden ✓"));
    expect(decode(bytes, readReasonPhrase)).toBe("nicht gefunden ✓");
  });

  it("accepts 1024 bytes and rejects 1025", () => {
    const ok = encode((w) => writeReasonPhrase(w, "x".repeat(1024)));
    expect(decode(ok, readReasonPhrase)).toHaveLength(1024);
    expect(() =>
      encode((w) => writeReasonPhrase(w, "x".repeat(1025))),
    ).toThrow();
    expectCode(
      () => readReasonPhrase(new Reader(hex("8401"))),
      SessionErrorCode.FieldLengthExceeded,
    );
  });
});

describe("track namespace", () => {
  it("encodes fields as length-prefixed bytes", () => {
    const ns = [te.encode("a"), te.encode("bc")];
    expect(encode((w) => writeTrackNamespace(w, ns))).toEqual(
      hex("02 0161 026263"),
    );
    expect(decode(hex("02 0161 026263"), readTrackNamespace)).toEqual(ns);
  });

  it("accepts 32 fields and rejects 33", () => {
    const ns = Array.from({ length: 32 }, () => hex("01"));
    const bytes = encode((w) => writeTrackNamespace(w, ns));
    expect(decode(bytes, readTrackNamespace)).toEqual(ns);
    expect(() =>
      encode((w) => writeTrackNamespace(w, [...ns, hex("01")])),
    ).toThrow();
    expectCode(
      () => readTrackNamespace(new Reader(hex("21"))),
      SessionErrorCode.InvalidTrackNamespace,
    );
  });

  it("rejects empty fields", () => {
    expectCode(
      () => readTrackNamespace(new Reader(hex("02 0161 00"))),
      SessionErrorCode.InvalidTrackNamespace,
    );
    expect(() => encode((w) => writeTrackNamespace(w, [hex("")]))).toThrow();
  });

  it("rejects more than 4096 bytes in total", () => {
    const ns = [new Uint8Array(4000).fill(1), new Uint8Array(96).fill(2)];
    const bytes = encode((w) => writeTrackNamespace(w, ns));
    expect(decode(bytes, readTrackNamespace)).toEqual(ns);
    // Second field declares 97 bytes: 4097 in total, checked before reading.
    const tooLong = encode((w) => {
      w.writeVi64(2);
      w.writeLengthPrefixedBytes(ns[0]!);
      w.writeVi64(97);
    });
    expectCode(
      () => readTrackNamespace(new Reader(tooLong)),
      SessionErrorCode.FieldLengthExceeded,
    );
  });

  it("throws TruncatedError on incomplete input", () => {
    expect(() => readTrackNamespace(new Reader(hex("02 0161 02")))).toThrow(
      TruncatedError,
    );
  });
});

describe("full track name", () => {
  it("round trips with an empty track name", () => {
    const t = { namespace: [te.encode("live")], name: new Uint8Array() };
    const bytes = encode((w) => writeFullTrackName(w, t));
    expect(decode(bytes, readFullTrackName)).toEqual(t);
  });

  it("limits namespace plus name to 4096 bytes", () => {
    const t = {
      namespace: [new Uint8Array(4000).fill(1)],
      name: new Uint8Array(96),
    };
    const bytes = encode((w) => writeFullTrackName(w, t));
    expect(decode(bytes, readFullTrackName)).toEqual(t);
    const tooLong = { ...t, name: new Uint8Array(97) };
    expect(() => encode((w) => writeFullTrackName(w, tooLong))).toThrow();
    const bad = encode((w) => {
      writeTrackNamespace(w, t.namespace);
      w.writeLengthPrefixedBytes(tooLong.name);
    });
    expectCode(
      () => readFullTrackName(new Reader(bad)),
      SessionErrorCode.FieldLengthExceeded,
    );
  });
});
