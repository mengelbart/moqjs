import { Reader, TruncatedError, Writer } from "./buffer";
import { SessionErrorCode, WireError } from "./errors";
import type { varint } from "./vi64";

// Message body size limit when the peer sends no MAX_CONTROL_MESSAGE_SIZE.
export const DEFAULT_MAX_CONTROL_MESSAGE_SIZE = 0xffff;

export interface ControlMessageFrame {
  type: varint;
  body: Uint8Array;
}

// Reads Type, Length and Body. Throws TruncatedError until the whole message
// is available, and FIELD_LENGTH_EXCEEDED if Length exceeds maxSize.
export function readControlMessageFrame(
  r: Reader,
  maxSize: number,
): ControlMessageFrame {
  const type = r.readVi64();
  return { type, body: readControlMessageBody(r, maxSize) };
}

// Reads Length and Body of a message whose Type was already read.
export function readControlMessageBody(r: Reader, maxSize: number): Uint8Array {
  const length = r.readVi64();
  if (length > maxSize) {
    throw new WireError(
      SessionErrorCode.FieldLengthExceeded,
      `control message length ${length} exceeds limit of ${maxSize} bytes`,
    );
  }
  return r.readBytes(Number(length));
}

// Parses a message body that must be consumed exactly, else MALFORMED_MESSAGE.
export function parseBody<T>(body: Uint8Array, parse: (r: Reader) => T): T {
  const r = new Reader(body);
  let v: T;
  try {
    v = parse(r);
  } catch (e) {
    if (e instanceof TruncatedError) {
      throw new WireError(
        SessionErrorCode.MalformedMessage,
        "control message body is truncated",
        { cause: e },
      );
    }
    throw e;
  }
  if (r.remaining !== 0) {
    throw new WireError(
      SessionErrorCode.MalformedMessage,
      `control message body has ${r.remaining} trailing bytes`,
    );
  }
  return v;
}

// Encodes a control message with its body written by writeBody. Throws if
// the body exceeds maxSize.
export function encodeControlMessage(
  type: varint,
  writeBody: (w: Writer) => void,
  maxSize = Infinity,
): Uint8Array {
  const body = new Writer();
  writeBody(body);
  const bytes = body.finish();
  if (bytes.byteLength > maxSize) {
    throw new RangeError(
      `control message length ${bytes.byteLength} exceeds the peer limit of ${maxSize} bytes`,
    );
  }
  const w = new Writer(bytes.byteLength + 18);
  w.writeVi64(type);
  w.writeLengthPrefixedBytes(bytes);
  return w.finish();
}
