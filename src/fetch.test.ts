import { describe, expect, it } from "vitest";
import { fetchRange } from "./fetch";
import { MAX_VI64 } from "./wire/vi64";

describe("fetchRange", () => {
  const largest = { group: 5, object: 3 };

  it("is empty without a Largest Object or after it", () => {
    expect(fetchRange(undefined, undefined)).toBeNull();
    expect(fetchRange({ type: "next-object" }, largest)).toBeNull();
    expect(
      fetchRange({ type: "relative-start", startGroup: 0 }, largest),
    ).toBeNull();
    expect(
      fetchRange(
        { type: "absolute-start", startGroup: 5, startObject: 4 },
        largest,
      ),
    ).toBeNull();
  });

  it("ends at the Largest Object", () => {
    expect(fetchRange(undefined, largest)).toEqual({
      start: { group: 0, object: 0 },
      end: largest,
    });
    expect(fetchRange({ type: "latest-group" }, largest)).toEqual({
      start: { group: 5, object: 0 },
      end: largest,
    });
    expect(
      fetchRange({ type: "relative-start", startGroup: 10 }, largest),
    ).toEqual({ start: { group: 0, object: 0 }, end: largest });
    expect(
      fetchRange(
        {
          type: "absolute-range",
          startGroup: 1,
          startObject: 0,
          endGroup: 9,
          endObject: 0,
        },
        largest,
      ),
    ).toEqual({ start: { group: 1, object: 0 }, end: largest });
  });

  it("ends at an earlier requested end", () => {
    expect(
      fetchRange(
        {
          type: "absolute-start-group-end",
          startGroup: 1,
          startObject: 2,
          endGroup: 3,
        },
        largest,
      ),
    ).toEqual({
      start: { group: 1, object: 2 },
      end: { group: 3, object: MAX_VI64 },
    });
  });
});
