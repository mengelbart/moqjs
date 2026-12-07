import { SessionErrorCode, WireError } from "./errors";
import {
  readVi64,
  vi64Length,
  vi64LengthFromFirstByte,
  writeVi64,
} from "./vi64";
import type { varint } from "./vi64";

// Thrown when input ends before a value is complete. needed is the number of
// bytes, counted from the start of the input, required to continue.
export class TruncatedError extends Error {
  readonly needed: number;

  constructor(needed: number, message = "stream closed") {
    super(message);
    this.name = "TruncatedError";
    this.needed = needed;
  }
}

// Throws FIELD_LENGTH_EXCEEDED if length exceeds max, else returns it as a number.
export function checkFieldLength(
  length: varint,
  max: number,
  what: string,
): number {
  if (length > max) {
    throw new WireError(
      SessionErrorCode.FieldLengthExceeded,
      `${what} length ${length} exceeds limit of ${max} bytes`,
    );
  }
  return Number(length);
}

// Synchronous cursor over a byte array using vi64 integers.
export class Reader {
  readonly buf: Uint8Array;
  offset = 0;
  private view: DataView;

  constructor(buf: Uint8Array) {
    this.buf = buf;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  get remaining(): number {
    return this.buf.byteLength - this.offset;
  }

  private ensure(n: number) {
    if (this.remaining < n) {
      throw new TruncatedError(this.offset + n);
    }
  }

  readUint8(): number {
    this.ensure(1);
    return this.view.getUint8(this.offset++);
  }

  readVi64(): varint {
    this.ensure(1);
    const length = vi64LengthFromFirstByte(this.view.getUint8(this.offset));
    this.ensure(length);
    const v = readVi64(this.view, this.offset);
    this.offset += length;
    return v;
  }

  // Returns a copy of the next n bytes.
  readBytes(n: number): Uint8Array {
    this.ensure(n);
    const out = this.buf.slice(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  // Reads a vi64 length of at most max followed by that many bytes.
  readLengthPrefixedBytes(max: number, what: string): Uint8Array {
    return this.readBytes(checkFieldLength(this.readVi64(), max, what));
  }
}

// Growable buffer that collects an encoded message for a single write.
export class Writer {
  private buf: Uint8Array;
  private view: DataView;
  private length = 0;

  constructor(capacity = 64) {
    this.buf = new Uint8Array(capacity);
    this.view = new DataView(this.buf.buffer);
  }

  get byteLength(): number {
    return this.length;
  }

  private reserve(n: number) {
    const needed = this.length + n;
    if (needed <= this.buf.byteLength) {
      return;
    }
    const next = new Uint8Array(Math.max(needed, this.buf.byteLength * 2));
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  writeUint8(v: number) {
    if (!Number.isInteger(v) || v < 0 || v > 0xff) {
      throw new Error(`value out of range for uint8: ${v}`);
    }
    this.reserve(1);
    this.view.setUint8(this.length++, v);
  }

  writeVi64(v: varint) {
    this.reserve(vi64Length(v));
    this.length += writeVi64(this.view, this.length, v);
  }

  writeBytes(data: Uint8Array) {
    this.reserve(data.byteLength);
    this.buf.set(data, this.length);
    this.length += data.byteLength;
  }

  writeLengthPrefixedBytes(data: Uint8Array) {
    this.writeVi64(data.byteLength);
    this.writeBytes(data);
  }

  // Returns the encoded bytes, a view that later writes may invalidate.
  finish(): Uint8Array {
    return this.buf.subarray(0, this.length);
  }
}
