import type { Reader, Writer } from "./buffer";
import { SessionErrorCode, WireError } from "./errors";
import { addVi64, compareVi64, subVi64 } from "./vi64";
import type { varint } from "./vi64";

export const MAX_KEY_VALUE_LENGTH = 0xffff;

// Even types carry a vi64 value, odd types carry bytes.
export type KeyValuePair =
  | { type: varint; value: varint }
  | { type: varint; value: Uint8Array };

export function isOddType(type: varint): boolean {
  return typeof type === "bigint" ? (type & 1n) === 1n : type % 2 === 1;
}

// Reads one pair whose type is a delta from prevType.
export function readKeyValuePair(r: Reader, prevType: varint): KeyValuePair {
  const type = addVi64(prevType, r.readVi64());
  if (type === undefined) {
    throw new WireError(
      SessionErrorCode.DeltaEncodingOverflow,
      "key-value type delta overflows 2^64-1",
    );
  }
  if (isOddType(type)) {
    return {
      type,
      value: r.readLengthPrefixedBytes(MAX_KEY_VALUE_LENGTH, "key-value"),
    };
  }
  return { type, value: r.readVi64() };
}

// Reads pairs until r is exhausted.
export function readKeyValuePairs(r: Reader): KeyValuePair[] {
  const pairs: KeyValuePair[] = [];
  let prev: varint = 0;
  while (r.remaining > 0) {
    const kv = readKeyValuePair(r, prev);
    pairs.push(kv);
    prev = kv.type;
  }
  return pairs;
}

// Writes pairs sorted by type with delta-encoded types.
export function writeKeyValuePairs(w: Writer, pairs: KeyValuePair[]) {
  const sorted = [...pairs].sort((a, b) => compareVi64(a.type, b.type));
  let prev: varint = 0;
  for (const kv of sorted) {
    w.writeVi64(subVi64(kv.type, prev));
    prev = kv.type;
    const odd = isOddType(kv.type);
    if (kv.value instanceof Uint8Array) {
      if (!odd) {
        throw new Error(`key-value type ${kv.type} is even but value is bytes`);
      }
      if (kv.value.byteLength > MAX_KEY_VALUE_LENGTH) {
        throw new Error(`key-value length ${kv.value.byteLength} too large`);
      }
      w.writeLengthPrefixedBytes(kv.value);
    } else {
      if (odd) {
        throw new Error(`key-value type ${kv.type} is odd but value is vi64`);
      }
      w.writeVi64(kv.value);
    }
  }
}
