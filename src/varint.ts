export const MAX_VAR_INT_1 = 63;
export const MAX_VAR_INT_2 = 16383;
export const MAX_VAR_INT_4 = 1073741823;
export const MAX_VAR_INT_8: bigint = 4611686018427387903n;

// Decoded varints are numbers when <= Number.MAX_SAFE_INTEGER, else bigints.
export type varint = number | bigint;

// Returns the encoded size of v in bytes, throws if v cannot be encoded.
export function varintLength(v: varint): 1 | 2 | 4 | 8 {
  if (typeof v === "number" && !Number.isSafeInteger(v)) {
    throw new Error(`varint must be a safe integer: ${v}`);
  }
  if (v < 0) {
    throw new Error(`varint must not be negative: ${v}`);
  }
  if (v <= MAX_VAR_INT_1) {
    return 1;
  }
  if (v <= MAX_VAR_INT_2) {
    return 2;
  }
  if (v <= MAX_VAR_INT_4) {
    return 4;
  }
  if (v <= MAX_VAR_INT_8) {
    return 8;
  }
  throw new Error(`value too large for varint encoding: ${v}`);
}

// Returns the encoded size of the varint whose first byte is b.
export function varintLengthFromFirstByte(b: number): 1 | 2 | 4 | 8 {
  return (1 << (b >> 6)) as 1 | 2 | 4 | 8;
}

// Writes v at offset and returns the number of bytes written.
export function writeVarint(view: DataView, offset: number, v: varint): number {
  const length = varintLength(v);
  switch (length) {
    case 1:
      view.setUint8(offset, Number(v));
      break;
    case 2:
      view.setUint16(offset, Number(v) | 0x4000);
      break;
    case 4:
      view.setUint32(offset, (Number(v) | 0x80000000) >>> 0);
      break;
    case 8:
      view.setBigUint64(offset, BigInt(v) | 0xc000000000000000n);
      break;
  }
  return length;
}

// Reads a varint at offset, the caller ensures enough bytes are available.
export function readVarint(view: DataView, offset: number): varint {
  const length = varintLengthFromFirstByte(view.getUint8(offset));
  switch (length) {
    case 1:
      return view.getUint8(offset) & 0x3f;
    case 2:
      return view.getUint16(offset) & 0x3fff;
    case 4:
      return view.getUint32(offset) & 0x3fffffff;
    case 8: {
      const v = view.getBigUint64(offset) & 0x3fffffffffffffffn;
      return v <= Number.MAX_SAFE_INTEGER ? Number(v) : v;
    }
  }
}
