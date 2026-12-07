import { describe, expect, it } from "vitest";
import { Reader, TruncatedError } from "./buffer";
import { SessionErrorCode } from "./errors";
import {
  FILL_PARAMETER_TYPES,
  GroupOrder,
  LocationFilterType,
  ParameterType,
  readLocationFilter,
  readMessageParameters,
  writeLocationFilter,
  writeMessageParameters,
} from "./parameters";
import type { LocationFilter, MessageParameters } from "./parameters";
import { decode, encode, expectCode, hex } from "./test_util";
import { MAX_VI64 } from "./vi64";

function roundTrip(p: MessageParameters): MessageParameters {
  const bytes = encode((w) => writeMessageParameters(w, p));
  return decode(bytes, (r) => readMessageParameters(r));
}

const te = new TextEncoder();

describe("message parameters", () => {
  it("encodes count and delta types in ascending order", () => {
    const bytes = encode((w) =>
      writeMessageParameters(w, {
        groupOrder: GroupOrder.Descending,
        subscriberPriority: 200,
        expires: 1000,
      }),
    );
    // count 3; 0x08 varint 1000; delta 0x18 uint8 200; delta 0x02 uint8 2
    expect(bytes).toEqual(hex("03 08 83e8 18 c8 02 02"));
  });

  it("round trips every parameter", () => {
    const all: MessageParameters = {
      objectDeliveryTimeout: 100,
      authorizationTokens: [hex("0300"), hex("0101")],
      rendezvousTimeout: 0,
      subgroupDeliveryTimeout: 2n ** 60n,
      expires: 5000,
      largestObject: { group: 10, object: 3 },
      fillTimeout: 7,
      paused: true,
      subscriberPriority: 0,
      locationFilter: {
        type: LocationFilterType.AbsoluteStart,
        start: { group: 1, object: 2 },
      },
      groupOrder: GroupOrder.Ascending,
      fillParameters: {
        fillTimeout: 1,
        subscriberPriority: 3,
        locationFilter: { type: LocationFilterType.NextObject },
        groupOrder: GroupOrder.Descending,
        subgroupFilter: hex("00"),
        objectIdFilter: hex("0102"),
        priorityFilter: new Uint8Array(),
        objectPropertyFilter: hex("ff"),
      },
      subgroupFilter: hex("010203"),
      objectIdFilter: hex("04"),
      priorityFilter: hex("05"),
      objectPropertyFilter: hex("06"),
      trackPropertyFilter: hex("07"),
      newGroupRequest: 0,
      trackNamespacePrefix: [te.encode("a"), te.encode("b")],
      includeProperties: false,
      subscribeTracksId: MAX_VI64,
    };
    expect(roundTrip(all)).toEqual(all);
    expect(roundTrip({})).toEqual({});
  });

  it("allows repeated authorization tokens only", () => {
    // two AUTHORIZATION_TOKENs: delta 3, then delta 0
    const tokens = hex("02 03 0100 00 0101");
    expect(decode(tokens, (r) => readMessageParameters(r))).toEqual({
      authorizationTokens: [hex("00"), hex("01")],
    });
    // two EXPIRES
    expectCode(
      () => decode(hex("02 08 01 00 02"), (r) => readMessageParameters(r)),
      SessionErrorCode.InvalidParameter,
    );
  });

  it("rejects unknown parameter types", () => {
    for (const bytes of ["01 01 00", "01 07 00", "01 3f 00"]) {
      expectCode(
        () => readMessageParameters(new Reader(hex(bytes))),
        SessionErrorCode.InvalidParameter,
      );
    }
  });

  it("rejects types outside the allowed set", () => {
    const allowed = new Set([ParameterType.Expires]);
    expect(
      decode(hex("01 08 05"), (r) => readMessageParameters(r, allowed)),
    ).toEqual({ expires: 5 });
    expectCode(
      () => readMessageParameters(new Reader(hex("01 20 05")), allowed),
      SessionErrorCode.InvalidParameter,
    );
  });

  it("limits FILL_PARAMETERS to its own set", () => {
    expect(FILL_PARAMETER_TYPES.has(ParameterType.FillParameters)).toBe(false);
    // FILL_PARAMETERS containing EXPIRES
    expectCode(
      () => readMessageParameters(new Reader(hex("01 23 01 08 05"))),
      SessionErrorCode.InvalidParameter,
    );
    // FILL_PARAMETERS may repeat a type of the enclosing message
    expect(
      decode(hex("02 20 01 03 01 20 02"), (r) => readMessageParameters(r)),
    ).toEqual({
      subscriberPriority: 1,
      fillParameters: { subscriberPriority: 2 },
    });
  });

  it("validates enumerated values", () => {
    for (const bytes of ["01 22 00", "01 22 03", "01 11 02", "01 35 02"]) {
      expectCode(
        () => readMessageParameters(new Reader(hex(bytes))),
        SessionErrorCode.InvalidParameter,
      );
    }
  });

  it("rejects type delta overflow", () => {
    expectCode(
      () =>
        readMessageParameters(
          new Reader(hex("02 36 00 ffffffffffffffffff 00")),
        ),
      SessionErrorCode.DeltaEncodingOverflow,
    );
  });

  it("throws TruncatedError when the count exceeds the parameters", () => {
    expect(() => readMessageParameters(new Reader(hex("02 08 05")))).toThrow(
      TruncatedError,
    );
  });
});

describe("location filter", () => {
  const filters: [LocationFilter, string][] = [
    [{ type: LocationFilterType.None }, "00"],
    [{ type: LocationFilterType.RelativeStart, startGroup: 2 }, "01 02"],
    [
      {
        type: LocationFilterType.AbsoluteStart,
        start: { group: 5, object: 1 },
      },
      "02 05 01",
    ],
    [
      {
        type: LocationFilterType.AbsoluteStartGroupEnd,
        start: { group: 5, object: 1 },
        endGroup: 8,
      },
      "03 05 01 03",
    ],
    [
      {
        type: LocationFilterType.AbsoluteRange,
        start: { group: 5, object: 1 },
        end: { group: 5, object: 9 },
      },
      "04 05 01 00 09",
    ],
    [{ type: LocationFilterType.NextObject }, "05"],
  ];

  it.each(filters)("encodes %j as %s", (f, bytes) => {
    expect(encode((w) => writeLocationFilter(w, f))).toEqual(hex(bytes));
    expect(decode(hex(bytes), readLocationFilter)).toEqual(f);
  });

  it("rejects unknown filter types", () => {
    expectCode(
      () => readLocationFilter(new Reader(hex("06"))),
      SessionErrorCode.InvalidParameter,
    );
  });

  it("rejects end group overflow", () => {
    expectCode(
      () => readLocationFilter(new Reader(hex("03 ffffffffffffffffff 00 01"))),
      SessionErrorCode.DeltaEncodingOverflow,
    );
  });

  it("rejects an end group before the start group on encode", () => {
    const f: LocationFilter = {
      type: LocationFilterType.AbsoluteStartGroupEnd,
      start: { group: 5, object: 0 },
      endGroup: 4,
    };
    expect(() => encode((w) => writeLocationFilter(w, f))).toThrow();
  });
});
