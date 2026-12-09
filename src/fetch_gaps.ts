import { GroupOrder } from "./wire/parameters";
import type { Location } from "./wire/primitives";
import { MAX_VI64, normalize } from "./wire/vi64";

// State of objects the publisher did not serialize on a fetch stream (§2.1.2).
export enum GapStatus {
  DoesNotExist = "does-not-exist",
  Unknown = "unknown",
  TimedOut = "timed-out",
  Gone = "gone",
}

// Objects from start to end inclusive, in Location order, have status.
export interface FetchGap {
  type: "gap";
  status: GapStatus;
  start: Location;
  end: Location;
}

interface Loc {
  g: bigint;
  o: bigint;
}

function loc(l: Location): Loc {
  return { g: BigInt(l.group), o: BigInt(l.object) };
}

function cmp(a: Loc, b: Loc): number {
  if (a.g !== b.g) {
    return a.g < b.g ? -1 : 1;
  }
  return a.o < b.o ? -1 : a.o > b.o ? 1 : 0;
}

// Derives the gaps of a fetch stream from the entries it carries (§3.2.2).
// Gaps are reported in stream order and clipped to the fetch range.
export class FetchGapTracker {
  private order: GroupOrder;
  private start: Loc;
  private end?: Loc;
  private unmarked: GapStatus;
  // Next expected Location in stream order, null once past the end and
  // undefined while unknown.
  private next: Loc | null | undefined;

  // end is the End Location of the fetch, undefined if unknown. unmarked is
  // the status of gaps without an End of Range indicator.
  constructor(
    order: GroupOrder,
    start: Location,
    end: Location | undefined,
    unmarked: GapStatus,
  ) {
    this.order = order;
    this.start = loc(start);
    this.end = end && loc(end);
    this.unmarked = unmarked;
    if (order === GroupOrder.Ascending) {
      this.next = this.start;
    } else if (this.end) {
      this.next = { g: this.end.g, o: 0n };
    }
  }

  // Returns the gaps before an object at l.
  object(l: Location): FetchGap[] {
    const at = loc(l);
    const prev = this.pred(at);
    const gaps = prev ? this.range(prev, this.unmarked) : [];
    this.advance(this.succ(at));
    return gaps;
  }

  // Returns the gaps up to and including l marked by an End of Range.
  endOfRange(l: Location, status: GapStatus): FetchGap[] {
    const at = loc(l);
    const gaps = this.range(at, status);
    this.advance(this.succ(at));
    return gaps;
  }

  endOfGroup(group: bigint) {
    if (this.order === GroupOrder.Ascending) {
      this.advance(group < MAX_VI64 ? { g: group + 1n, o: 0n } : null);
    } else {
      this.advance(group > 0n ? { g: group - 1n, o: 0n } : null);
    }
  }

  endOfTrack() {
    this.next = null;
  }

  // Returns the gaps after the last entry of a stream that ended with FIN.
  finish(): FetchGap[] {
    const last =
      this.order === GroupOrder.Ascending
        ? this.end
        : { g: this.start.g, o: MAX_VI64 };
    const gaps = last ? this.range(last, this.unmarked) : [];
    this.next = null;
    return gaps;
  }

  // Compares Locations in stream order.
  private streamCmp(a: Loc, b: Loc): number {
    if (this.order === GroupOrder.Descending && a.g !== b.g) {
      return a.g > b.g ? -1 : 1;
    }
    return cmp(a, b);
  }

  private advance(to: Loc | null) {
    if (this.next === null) {
      return;
    }
    if (to === null || !this.next || this.streamCmp(to, this.next) > 0) {
      this.next = to;
    }
  }

  private succ(l: Loc): Loc | null {
    if (l.o < MAX_VI64) {
      return { g: l.g, o: l.o + 1n };
    }
    if (this.order === GroupOrder.Ascending) {
      return l.g < MAX_VI64 ? { g: l.g + 1n, o: 0n } : null;
    }
    return l.g > 0n ? { g: l.g - 1n, o: 0n } : null;
  }

  private pred(l: Loc): Loc | null {
    if (l.o > 0n) {
      return { g: l.g, o: l.o - 1n };
    }
    if (this.order === GroupOrder.Ascending) {
      return l.g > 0n ? { g: l.g - 1n, o: MAX_VI64 } : null;
    }
    return l.g < MAX_VI64 ? { g: l.g + 1n, o: MAX_VI64 } : null;
  }

  // Returns the gaps from the next expected Location to last inclusive.
  private range(last: Loc, status: GapStatus): FetchGap[] {
    const first = this.next;
    if (!first || this.streamCmp(first, last) > 0) {
      return [];
    }
    let pieces: [Loc, Loc][];
    if (this.order === GroupOrder.Ascending || first.g === last.g) {
      pieces = [[first, last]];
    } else {
      pieces = [[first, { g: first.g, o: MAX_VI64 }]];
      if (first.g - last.g > 1n) {
        pieces.push([
          { g: last.g + 1n, o: 0n },
          { g: first.g - 1n, o: MAX_VI64 },
        ]);
      }
      pieces.push([{ g: last.g, o: 0n }, last]);
    }
    const clipped: [Loc, Loc][] = [];
    for (const [a, b] of pieces) {
      const s = cmp(a, this.start) < 0 ? this.start : a;
      const e = this.end && cmp(b, this.end) > 0 ? this.end : b;
      if (cmp(s, e) > 0) {
        continue;
      }
      const prev = clipped.at(-1);
      // Pieces of whole groups adjacent in Location order form one gap.
      if (
        prev &&
        prev[0].o === 0n &&
        e.o === MAX_VI64 &&
        e.g + 1n === prev[0].g
      ) {
        prev[0] = s;
      } else {
        clipped.push([s, e]);
      }
    }
    return clipped.map(([s, e]) => ({
      type: "gap",
      status,
      start: { group: normalize(s.g), object: normalize(s.o) },
      end: { group: normalize(e.g), object: normalize(e.o) },
    }));
  }
}
