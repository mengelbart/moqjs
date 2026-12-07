// Decoded integers are numbers when <= Number.MAX_SAFE_INTEGER, else bigints.
export type varint = number | bigint;

export const MAX_VI64 = 2n ** 64n - 1n;

export type Vi64Length = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

// Converts a bigint to a number if it is a safe integer.
export function normalize(v: bigint): varint {
  return v <= Number.MAX_SAFE_INTEGER ? Number(v) : v;
}

// Returns the minimal encoded size of v in bytes, throws if v cannot be encoded.
export function vi64Length(v: varint): Vi64Length {
  if (typeof v === "number" && !Number.isSafeInteger(v)) {
    throw new Error(`vi64 must be a safe integer: ${v}`);
  }
  if (v < 0) {
    throw new Error(`vi64 must not be negative: ${v}`);
  }
  if (v > MAX_VI64) {
    throw new Error(`value too large for vi64 encoding: ${v}`);
  }
  for (let length = 1; length <= 8; length++) {
    if (v < 2 ** (7 * length)) {
      return length as Vi64Length;
    }
  }
  return 9;
}

// Returns the encoded size of the vi64 whose first byte is b.
export function vi64LengthFromFirstByte(b: number): Vi64Length {
  return (Math.clz32(~(b << 24)) + 1) as Vi64Length;
}

// Writes v at offset in its minimal encoding, returns the number of bytes written.
export function writeVi64(view: DataView, offset: number, v: varint): number {
  const length = vi64Length(v);
  if (length === 9) {
    view.setUint8(offset, 0xff);
    view.setBigUint64(offset + 1, BigInt(v));
    return 9;
  }
  const prefix = (0xff00 >> (length - 1)) & 0xff;
  if (length <= 4) {
    let n = Number(v);
    for (let i = length - 1; i >= 0; i--) {
      view.setUint8(offset + i, n & 0xff);
      n >>>= 8;
    }
  } else {
    let n = BigInt(v);
    for (let i = length - 1; i >= 0; i--) {
      view.setUint8(offset + i, Number(n & 0xffn));
      n >>= 8n;
    }
  }
  view.setUint8(offset, view.getUint8(offset) | prefix);
  return length;
}

// Reads a vi64 at offset, the caller ensures enough bytes are available.
export function readVi64(view: DataView, offset: number): varint {
  const first = view.getUint8(offset);
  const length = vi64LengthFromFirstByte(first);
  if (length === 9) {
    return normalize(view.getBigUint64(offset + 1));
  }
  if (length <= 7) {
    let v = first & (0xff >> length);
    for (let i = 1; i < length; i++) {
      v = v * 256 + view.getUint8(offset + i);
    }
    return v;
  }
  let v = 0n;
  for (let i = 1; i < 8; i++) {
    v = (v << 8n) | BigInt(view.getUint8(offset + i));
  }
  return normalize(v);
}

// Returns a + b, or undefined if the sum exceeds 2^64-1.
export function addVi64(a: varint, b: varint): varint | undefined {
  if (typeof a === "number" && typeof b === "number") {
    const sum = a + b;
    if (Number.isSafeInteger(sum)) {
      return sum;
    }
  }
  const sum = BigInt(a) + BigInt(b);
  return sum > MAX_VI64 ? undefined : normalize(sum);
}

// Returns a - b for a >= b.
export function subVi64(a: varint, b: varint): varint {
  if (typeof a === "number" && typeof b === "number") {
    return a - b;
  }
  return normalize(BigInt(a) - BigInt(b));
}

// Compares two vi64 values, returns a negative, zero or positive number.
export function compareVi64(a: varint, b: varint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
