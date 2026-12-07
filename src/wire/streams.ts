import type { varint } from "./vi64";

// Unidirectional stream types (§6.4.1). SUBGROUP_HEADER is a range of types.
export const StreamType = {
  FetchHeader: 0x05,
  Setup: 0x2f00,
  Padding: 0x132b3e28,
} as const;

// True for SUBGROUP_HEADER types, which have the form 0b0XX1XXXX.
export function isSubgroupHeaderType(type: varint): boolean {
  return typeof type === "number" && type < 0x80 && (type & 0x10) !== 0;
}
