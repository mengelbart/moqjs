import {
  readVarint,
  varintLength,
  varintLengthFromFirstByte,
  writeVarint,
} from "./varint";
import type { varint } from "./varint";

export const MAX_STRING_LENGTH = 4096;
export const MAX_OBJECT_PAYLOAD_LENGTH = 16 * 1024 * 1024;
export const MAX_PARAMETER_VALUE_LENGTH = 65535;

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

// Throws if length exceeds max, else returns it as a number.
export function checkLength(length: varint, max: number, what: string): number {
  if (length > max) {
    throw new Error(`${what} length ${length} exceeds limit of ${max} bytes`);
  }
  return Number(length);
}

// Synchronous cursor over a byte array.
export class BufferReader {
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

  readVarint(): varint {
    this.ensure(1);
    const length = varintLengthFromFirstByte(this.view.getUint8(this.offset));
    this.ensure(length);
    const v = readVarint(this.view, this.offset);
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

  // Reads a varint length followed by that many bytes.
  readLengthPrefixedBytes(max: number, what: string): Uint8Array {
    return this.readBytes(checkLength(this.readVarint(), max, what));
  }

  readString(): string {
    const length = checkLength(this.readVarint(), MAX_STRING_LENGTH, "string");
    this.ensure(length);
    const s = new TextDecoder().decode(
      this.buf.subarray(this.offset, this.offset + length),
    );
    this.offset += length;
    return s;
  }
}

// Growable buffer that collects an encoded message for a single write.
export class BufferWriter {
  private buf: Uint8Array;
  private view: DataView;
  private length = 0;

  constructor(capacity = 64) {
    this.buf = new Uint8Array(capacity);
    this.view = new DataView(this.buf.buffer);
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

  writeVarint(v: varint) {
    this.reserve(varintLength(v));
    this.length += writeVarint(this.view, this.length, v);
  }

  writeBytes(data: Uint8Array) {
    this.reserve(data.byteLength);
    this.buf.set(data, this.length);
    this.length += data.byteLength;
  }

  writeLengthPrefixedBytes(data: Uint8Array) {
    this.writeVarint(data.byteLength);
    this.writeBytes(data);
  }

  writeString(s: string) {
    this.writeLengthPrefixedBytes(new TextEncoder().encode(s));
  }

  // Returns the encoded bytes, a view that later writes may invalidate.
  finish(): Uint8Array {
    return this.buf.subarray(0, this.length);
  }
}
