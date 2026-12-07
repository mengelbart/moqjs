import { describe, expect, it } from "vitest";
import { isSubgroupHeaderType } from "./streams";

describe("isSubgroupHeaderType", () => {
  it("matches 0b0XX1XXXX", () => {
    for (let t = 0; t < 0x100; t++) {
      expect(isSubgroupHeaderType(t)).toBe(t < 0x80 && (t & 0x10) !== 0);
    }
    expect(isSubgroupHeaderType(0x10)).toBe(true);
    expect(isSubgroupHeaderType(0x7f)).toBe(true);
    expect(isSubgroupHeaderType(0x05)).toBe(false);
    expect(isSubgroupHeaderType(0x2f00)).toBe(false);
    expect(isSubgroupHeaderType(2n ** 63n)).toBe(false);
  });
});
