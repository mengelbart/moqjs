import { expect } from "vitest";
import { Reader, Writer } from "./buffer";
import { WireError } from "./errors";
import type { SessionErrorCode } from "./errors";

export function hex(s: string): Uint8Array {
  const clean = s.replace(/^0x/, "").replace(/\s/g, "");
  return Uint8Array.from(clean.match(/../g) ?? [], (b) => parseInt(b, 16));
}

export function encode(f: (w: Writer) => void): Uint8Array {
  const w = new Writer();
  f(w);
  return w.finish().slice();
}

// Decodes bytes with parse and checks that all bytes were consumed.
export function decode<T>(bytes: Uint8Array, parse: (r: Reader) => T): T {
  const r = new Reader(bytes);
  const v = parse(r);
  if (r.remaining !== 0) {
    throw new Error(`${r.remaining} trailing bytes`);
  }
  return v;
}

// Asserts that f throws a WireError with code.
export function expectCode(f: () => unknown, code: SessionErrorCode) {
  try {
    f();
    expect.unreachable();
  } catch (e) {
    expect(e).toBeInstanceOf(WireError);
    expect((e as WireError).code).toBe(code);
  }
}
