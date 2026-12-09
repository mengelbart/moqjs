import { describe, expect, it } from "vitest";
import { FetchGapTracker, GapStatus } from "./fetch_gaps";
import type { FetchGap } from "./fetch_gaps";
import { GroupOrder } from "./wire/parameters";
import type { Location } from "./wire/primitives";
import { MAX_VI64 } from "./wire/vi64";

const MAX = MAX_VI64;

function l(group: number | bigint, object: number | bigint): Location {
  return { group, object };
}

function gap(
  start: Location,
  end: Location,
  status = GapStatus.DoesNotExist,
): FetchGap {
  return { type: "gap", status, start, end };
}

describe("FetchGapTracker", () => {
  it("reports unmarked gaps in ascending order", () => {
    const t = new FetchGapTracker(
      GroupOrder.Ascending,
      l(1, 0),
      l(3, 2),
      GapStatus.DoesNotExist,
    );
    expect(t.object(l(1, 2))).toEqual([gap(l(1, 0), l(1, 1))]);
    expect(t.object(l(1, 3))).toEqual([]);
    expect(t.object(l(3, 0))).toEqual([gap(l(1, 4), l(2, MAX))]);
    expect(t.finish()).toEqual([gap(l(3, 1), l(3, 2))]);
  });

  it("uses the unmarked status and marked ranges", () => {
    const t = new FetchGapTracker(
      GroupOrder.Ascending,
      l(0, 0),
      l(5, 0),
      GapStatus.Unknown,
    );
    expect(t.endOfRange(l(0, 3), GapStatus.Gone)).toEqual([
      gap(l(0, 0), l(0, 3), GapStatus.Gone),
    ]);
    expect(t.object(l(0, 5))).toEqual([
      gap(l(0, 4), l(0, 4), GapStatus.Unknown),
    ]);
    t.endOfGroup(0n);
    expect(t.endOfRange(l(2, 1), GapStatus.TimedOut)).toEqual([
      gap(l(1, 0), l(2, 1), GapStatus.TimedOut),
    ]);
    expect(t.object(l(2, 2))).toEqual([]);
    t.endOfTrack();
    expect(t.finish()).toEqual([]);
  });

  it("splits gaps across groups in descending order and clips to the range", () => {
    const t = new FetchGapTracker(
      GroupOrder.Descending,
      l(1, 2),
      l(4, 1),
      GapStatus.DoesNotExist,
    );
    expect(t.object(l(4, 0))).toEqual([]);
    expect(t.object(l(2, 1))).toEqual([
      gap(l(4, 1), l(4, 1)),
      gap(l(3, 0), l(3, MAX)),
      gap(l(2, 0), l(2, 0)),
    ]);
    expect(t.finish()).toEqual([
      gap(l(2, 2), l(2, MAX)),
      gap(l(1, 2), l(1, MAX)),
    ]);
  });

  it("merges skipped groups in descending order", () => {
    const t = new FetchGapTracker(
      GroupOrder.Descending,
      l(0, 0),
      l(9, 0),
      GapStatus.DoesNotExist,
    );
    expect(t.object(l(9, 0))).toEqual([]);
    t.endOfGroup(9n);
    expect(t.object(l(3, 0))).toEqual([gap(l(4, 0), l(8, MAX))]);
    expect(t.endOfRange(l(0, 5), GapStatus.Gone)).toEqual([
      gap(l(3, 1), l(3, MAX), GapStatus.Gone),
      gap(l(1, 0), l(2, MAX), GapStatus.Gone),
      gap(l(0, 0), l(0, 5), GapStatus.Gone),
    ]);
    expect(t.finish()).toEqual([gap(l(0, 6), l(0, MAX))]);
  });

  it("reports no leading gap when the end is unknown in descending order", () => {
    const t = new FetchGapTracker(
      GroupOrder.Descending,
      l(0, 0),
      undefined,
      GapStatus.DoesNotExist,
    );
    expect(t.object(l(5, 3))).toEqual([]);
    expect(t.object(l(5, 5))).toEqual([gap(l(5, 4), l(5, 4))]);
  });

  it("reports no trailing gap when the end is unknown in ascending order", () => {
    const t = new FetchGapTracker(
      GroupOrder.Ascending,
      l(0, 0),
      undefined,
      GapStatus.DoesNotExist,
    );
    expect(t.object(l(0, 1))).toEqual([gap(l(0, 0), l(0, 0))]);
    expect(t.finish()).toEqual([]);
  });

  it("ignores objects that do not advance", () => {
    const t = new FetchGapTracker(
      GroupOrder.Ascending,
      l(0, 0),
      l(0, 9),
      GapStatus.DoesNotExist,
    );
    expect(t.object(l(0, 5))).toEqual([gap(l(0, 0), l(0, 4))]);
    expect(t.object(l(0, 2))).toEqual([]);
    expect(t.object(l(0, 7))).toEqual([gap(l(0, 6), l(0, 6))]);
  });
});
