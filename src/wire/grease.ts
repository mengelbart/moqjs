import { isOddType } from "./key_value";
import type { KeyValuePair } from "./key_value";
import { normalize } from "./vi64";
import type { varint } from "./vi64";

// Grease values are 0x7f * N + 0x9D (§13).
const GREASE_BASE = 0x9dn;
const GREASE_STEP = 0x7fn;
export const MAX_GREASE = 0x3fffffffffffffden;
const MAX_GREASE_N = (MAX_GREASE - GREASE_BASE) / GREASE_STEP;

export function isGrease(v: varint): boolean {
  const b = BigInt(v);
  return (
    b >= GREASE_BASE &&
    b <= MAX_GREASE &&
    (b - GREASE_BASE) % GREASE_STEP === 0n
  );
}

// Returns the grease value for N.
export function greaseValue(n: varint): varint {
  const b = BigInt(n);
  if (b < 0n || b > MAX_GREASE_N) {
    throw new Error(`grease index ${n} out of range`);
  }
  return normalize(GREASE_STEP * b + GREASE_BASE);
}

function randomInt(max: number): number {
  return Math.floor(Math.random() * max);
}

// Returns a random bigint below 2^bits for bits <= 64.
function randomBits(bits: number): bigint {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let v = 0n;
  for (const b of bytes) {
    v = (v << 8n) | BigInt(b);
  }
  return v & ((1n << BigInt(bits)) - 1n);
}

// Returns a random grease value. N has a random bit length so that values of
// every vi64 encoding length occur.
export function randomGrease(): varint {
  const n = randomBits(1 + randomInt(56)) % (MAX_GREASE_N + 1n);
  return greaseValue(n);
}

// Returns count key-value pairs with distinct random grease types and random
// values.
export function greaseKeyValuePairs(count: number): KeyValuePair[] {
  const types = new Set<varint>();
  while (types.size < count) {
    types.add(randomGrease());
  }
  return [...types].map((type) =>
    isOddType(type)
      ? { type, value: crypto.getRandomValues(new Uint8Array(randomInt(17))) }
      : { type, value: normalize(randomBits(1 + randomInt(62))) },
  );
}
