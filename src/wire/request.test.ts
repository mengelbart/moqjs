import { describe, expect, it } from "vitest";
import { Reader } from "./buffer";
import { ControlMessageType, REQUEST_MESSAGE_TYPES } from "./control";
import { SessionErrorCode } from "./errors";
import {
  DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  encodeControlMessage,
  readControlMessageFrame,
} from "./framing";
import { writeMessageParameters } from "./parameters";
import {
  ErrorDetailType,
  RequestErrorCode,
  encodePublish,
  encodePublishDone,
  encodePublishStateNotify,
  encodeRedirect,
  encodeRequestError,
  encodeRequestOk,
  encodeRequestUpdate,
  encodeSubscribe,
  encodeSubscribeOk,
  encodeTrackStatus,
  encodeTrackStatusOk,
  parsePublish,
  parsePublishDone,
  parsePublishStateNotify,
  parseRequestError,
  parseRequestId,
  parseRequestOk,
  parseRequestUpdate,
  parseSubscribe,
  parseSubscribeOk,
  parseTrackStatus,
  parseTrackStatusOk,
} from "./request";
import type { Publish, RequestUpdate, Subscribe } from "./request";
import { expectCode, hex } from "./test_util";

// Returns the body of an encoded message after checking its type.
function body(bytes: Uint8Array, type: number): Uint8Array {
  const f = readControlMessageFrame(
    new Reader(bytes),
    DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  );
  expect(f.type).toBe(type);
  return f.body;
}

const text = (s: string) => new TextEncoder().encode(s);

describe("SUBSCRIBE", () => {
  it("encodes the wire format", () => {
    expect(
      encodeSubscribe({
        requestId: 0,
        track: { namespace: [text("a")], name: text("b") },
        parameters: { subscriberPriority: 5 },
      }),
    ).toEqual(hex("03 09 00 01 01 61 01 62 01 20 05"));
  });

  it("round trips", () => {
    const m: Subscribe = {
      requestId: 2n ** 62n,
      track: { namespace: [text("x"), text("yz")], name: new Uint8Array() },
      parameters: {
        subscriberPriority: 255,
        groupOrder: 2,
        locationFilter: { type: 0x2, start: { group: 1, object: 2 } },
        authorizationTokens: [new Uint8Array([1]), new Uint8Array([2])],
      },
    };
    expect(
      parseSubscribe(body(encodeSubscribe(m), ControlMessageType.Subscribe)),
    ).toEqual(m);
  });

  it("enforces the size limit", () => {
    const m: Subscribe = {
      requestId: 0,
      track: { namespace: [], name: new Uint8Array(100) },
      parameters: {},
    };
    expect(() => encodeSubscribe(m, 100)).toThrow(RangeError);
  });

  it("rejects parameters not allowed in SUBSCRIBE", () => {
    const bytes = encodeControlMessage(ControlMessageType.Subscribe, (w) => {
      w.writeVi64(0);
      w.writeVi64(0);
      w.writeVi64(0);
      writeMessageParameters(w, { expires: 1 });
    });
    expectCode(
      () => parseSubscribe(body(bytes, ControlMessageType.Subscribe)),
      SessionErrorCode.InvalidParameter,
    );
  });
});

describe("SUBSCRIBE_OK", () => {
  it("round trips with parameters and track properties", () => {
    const m = {
      trackAlias: 9,
      parameters: { expires: 100, largestObject: { group: 3, object: 4 } },
      trackProperties: [
        { type: 0x2, value: 7 },
        { type: 0x3, value: new Uint8Array([1, 2]) },
      ],
    };
    expect(
      parseSubscribeOk(
        body(encodeSubscribeOk(m), ControlMessageType.SubscribeOk),
      ),
    ).toEqual(m);
  });

  it("rejects parameters not allowed in SUBSCRIBE_OK", () => {
    const bytes = encodeSubscribeOk({
      trackAlias: 1,
      parameters: { groupOrder: 1 },
      trackProperties: [],
    });
    expectCode(
      () => parseSubscribeOk(body(bytes, ControlMessageType.SubscribeOk)),
      SessionErrorCode.InvalidParameter,
    );
  });

  it("rejects truncated track properties", () => {
    const bytes = encodeControlMessage(ControlMessageType.SubscribeOk, (w) => {
      w.writeVi64(1);
      w.writeVi64(0);
      w.writeVi64(0x3);
      w.writeVi64(5);
    });
    expectCode(
      () => parseSubscribeOk(body(bytes, ControlMessageType.SubscribeOk)),
      SessionErrorCode.MalformedMessage,
    );
  });
});

describe("REQUEST_UPDATE", () => {
  it("encodes the wire format", () => {
    expect(
      encodeRequestUpdate({
        requestId: 2,
        parameters: { paused: true, subscriberPriority: 5 },
      }),
    ).toEqual(hex("02 06 02 02 11 01 0f 05"));
  });

  it("round trips", () => {
    const m: RequestUpdate = {
      requestId: 2n ** 62n,
      parameters: {
        paused: false,
        subscriberPriority: 0,
        locationFilter: { type: 0x0 },
        authorizationTokens: [new Uint8Array([1])],
        newGroupRequest: 4,
      },
    };
    expect(
      parseRequestUpdate(
        body(encodeRequestUpdate(m), ControlMessageType.RequestUpdate),
      ),
    ).toEqual(m);
  });

  it("enforces the size limit", () => {
    const m: RequestUpdate = {
      requestId: 0,
      parameters: { authorizationTokens: [new Uint8Array(100)] },
    };
    expect(() => encodeRequestUpdate(m, 100)).toThrow(RangeError);
  });

  it("rejects parameters not allowed in REQUEST_UPDATE", () => {
    const bytes = encodeRequestUpdate({
      requestId: 0,
      parameters: { groupOrder: 1 },
    });
    expectCode(
      () => parseRequestUpdate(body(bytes, ControlMessageType.RequestUpdate)),
      SessionErrorCode.InvalidParameter,
    );
  });
});

describe("REQUEST_OK", () => {
  it("encodes the wire format", () => {
    expect(
      encodeRequestOk({ parameters: { expires: 100 }, trackProperties: [] }),
    ).toEqual(hex("07 03 01 08 64"));
  });

  it("round trips with parameters and track properties", () => {
    const m = {
      parameters: { expires: 5, largestObject: { group: 3, object: 4 } },
      trackProperties: [{ type: 0x2, value: 7 }],
    };
    expect(
      parseRequestOk(body(encodeRequestOk(m), ControlMessageType.RequestOk)),
    ).toEqual(m);
  });

  it("rejects parameters not allowed in REQUEST_OK", () => {
    const bytes = encodeRequestOk({
      parameters: { paused: true },
      trackProperties: [],
    });
    expectCode(
      () => parseRequestOk(body(bytes, ControlMessageType.RequestOk)),
      SessionErrorCode.InvalidParameter,
    );
  });
});

describe("REQUEST_ERROR", () => {
  it("round trips and ignores unknown details", () => {
    const m = {
      errorCode: RequestErrorCode.DoesNotExist,
      retryInterval: 0,
      reason: "nope",
      details: [
        { type: ErrorDetailType.UnsupportedProperty, value: 4 },
        { type: 0x41, value: new Uint8Array([1]) },
      ],
    };
    expect(
      parseRequestError(
        body(encodeRequestError(m), ControlMessageType.RequestError),
      ),
    ).toEqual(m);
  });

  it("decodes REDIRECT", () => {
    const redirect = {
      connectUri: "",
      track: { namespace: [text("a")], name: text("b") },
    };
    const m = parseRequestError(
      body(
        encodeRequestError({
          errorCode: RequestErrorCode.Redirect,
          retryInterval: 0,
          reason: "",
          details: [encodeRedirect(redirect)],
        }),
        ControlMessageType.RequestError,
      ),
    );
    expect(m.redirect).toEqual(redirect);
  });

  it("requires a REDIRECT detail with code REDIRECT", () => {
    const bytes = encodeRequestError({
      errorCode: RequestErrorCode.Redirect,
      retryInterval: 0,
      reason: "",
      details: [],
    });
    expectCode(
      () => parseRequestError(body(bytes, ControlMessageType.RequestError)),
      SessionErrorCode.MalformedMessage,
    );
  });

  it("rejects a malformed REDIRECT detail", () => {
    const bytes = encodeRequestError({
      errorCode: RequestErrorCode.Redirect,
      retryInterval: 0,
      reason: "",
      details: [{ type: ErrorDetailType.Redirect, value: hex("00 00 00 00") }],
    });
    expectCode(
      () => parseRequestError(body(bytes, ControlMessageType.RequestError)),
      SessionErrorCode.MalformedMessage,
    );
  });

  it("collects UNSUPPORTED_PROPERTY details for UNSUPPORTED_EXTENSION", () => {
    const m = parseRequestError(
      body(
        encodeRequestError({
          errorCode: RequestErrorCode.UnsupportedExtension,
          retryInterval: 0,
          reason: "",
          details: [
            { type: ErrorDetailType.UnsupportedProperty, value: 0x40 },
            { type: ErrorDetailType.UnsupportedProperty, value: 0x42 },
          ],
        }),
        ControlMessageType.RequestError,
      ),
    );
    expect(m.unsupportedProperties).toEqual([0x40, 0x42]);
  });
});

describe("PUBLISH_DONE", () => {
  it("encodes the wire format and round trips", () => {
    const m = { statusCode: 2, streamCount: 3, reason: "ok" };
    const bytes = encodePublishDone(m);
    expect(bytes).toEqual(hex("0b 05 02 03 02 6f6b"));
    expect(
      parsePublishDone(body(bytes, ControlMessageType.PublishDone)),
    ).toEqual(m);
  });

  it("rejects trailing bytes", () => {
    expectCode(
      () => parsePublishDone(hex("00 00 00 00")),
      SessionErrorCode.MalformedMessage,
    );
  });
});

describe("PUBLISH_STATE_NOTIFY", () => {
  it("round trips", () => {
    const p = { largestObject: { group: 1, object: 2 }, paused: true };
    expect(
      parsePublishStateNotify(
        body(
          encodePublishStateNotify(p),
          ControlMessageType.PublishStateNotify,
        ),
      ),
    ).toEqual(p);
  });

  it("rejects parameters not allowed in PUBLISH_STATE_NOTIFY", () => {
    expectCode(
      () =>
        parsePublishStateNotify(
          body(
            encodePublishStateNotify({ expires: 1 }),
            ControlMessageType.PublishStateNotify,
          ),
        ),
      SessionErrorCode.InvalidParameter,
    );
  });
});

describe("TRACK_STATUS", () => {
  it("encodes the wire format", () => {
    expect(
      encodeTrackStatus({
        requestId: 2,
        track: { namespace: [text("a")], name: text("b") },
        parameters: { includeProperties: false },
      }),
    ).toEqual(hex("0d 09 02 01 01 61 01 62 01 35 00"));
  });

  it("round trips", () => {
    const m: Subscribe = {
      requestId: 4,
      track: { namespace: [text("x")], name: text("yz") },
      parameters: {
        authorizationTokens: [new Uint8Array([1])],
        includeProperties: true,
      },
    };
    expect(
      parseTrackStatus(
        body(encodeTrackStatus(m), ControlMessageType.TrackStatus),
      ),
    ).toEqual(m);
  });

  it("enforces the size limit", () => {
    const m: Subscribe = {
      requestId: 0,
      track: { namespace: [], name: new Uint8Array(100) },
      parameters: {},
    };
    expect(() => encodeTrackStatus(m, 100)).toThrow(RangeError);
  });

  it("rejects delivery parameters", () => {
    const bytes = encodeTrackStatus({
      requestId: 0,
      track: { namespace: [], name: new Uint8Array() },
      parameters: { subscriberPriority: 1 },
    });
    expectCode(
      () => parseTrackStatus(body(bytes, ControlMessageType.TrackStatus)),
      SessionErrorCode.InvalidParameter,
    );
  });
});

describe("TRACK_STATUS_OK", () => {
  it("encodes a REQUEST_OK", () => {
    expect(
      encodeTrackStatusOk({
        parameters: { expires: 5, largestObject: { group: 1, object: 2 } },
        trackProperties: [{ type: 0x2, value: 7 }],
      }),
    ).toEqual(hex("07 08 02 08 05 01 01 02 02 07"));
  });

  it("round trips with parameters and track properties", () => {
    const m = {
      parameters: { expires: 100, largestObject: { group: 3, object: 4 } },
      trackProperties: [
        { type: 0x2, value: 7 },
        { type: 0x3, value: new Uint8Array([1, 2]) },
      ],
    };
    expect(
      parseTrackStatusOk(
        body(encodeTrackStatusOk(m), ControlMessageType.RequestOk),
      ),
    ).toEqual(m);
  });

  it("rejects parameters not allowed in TRACK_STATUS_OK", () => {
    const bytes = encodeTrackStatusOk({
      parameters: { groupOrder: 1 },
      trackProperties: [],
    });
    expectCode(
      () => parseTrackStatusOk(body(bytes, ControlMessageType.RequestOk)),
      SessionErrorCode.InvalidParameter,
    );
  });

  it("rejects truncated track properties", () => {
    expectCode(
      () => parseTrackStatusOk(hex("00 03 05")),
      SessionErrorCode.MalformedMessage,
    );
  });
});

describe("request messages", () => {
  it("reads the Request ID", () => {
    expect(parseRequestId(hex("8123 ff"))).toBe(0x123);
    expectCode(
      () => parseRequestId(new Uint8Array()),
      SessionErrorCode.MalformedMessage,
    );
  });

  it("lists the messages that open a request stream", () => {
    expect(
      [...REQUEST_MESSAGE_TYPES].sort((a, b) => Number(a) - Number(b)),
    ).toEqual([0x3, 0x6, 0xd, 0x16, 0x1d, 0x50, 0x51]);
  });
});

describe("PUBLISH", () => {
  it("encodes the wire format", () => {
    expect(
      encodePublish({
        requestId: 1,
        track: { namespace: [text("a")], name: text("b") },
        trackAlias: 4,
        parameters: { subscribeTracksId: 2 },
        trackProperties: [],
      }),
    ).toEqual(hex("1d 0a 01 01 01 61 01 62 04 01 36 02"));
  });

  it("round trips", () => {
    const m: Publish = {
      requestId: 3,
      track: { namespace: [text("x")], name: text("y") },
      trackAlias: 2n ** 63n,
      parameters: {
        expires: 5,
        largestObject: { group: 7, object: 0 },
        groupOrder: 1,
        subgroupFilter: new Uint8Array([1]),
        subscribeTracksId: 0,
      },
      trackProperties: [{ type: 0x3, value: new Uint8Array([4]) }],
    };
    expect(
      parsePublish(body(encodePublish(m), ControlMessageType.Publish)),
    ).toEqual(m);
  });

  it("rejects parameters not allowed in PUBLISH", () => {
    const bytes = encodePublish({
      requestId: 1,
      track: { namespace: [], name: text("t") },
      trackAlias: 0,
      parameters: { newGroupRequest: 1 },
      trackProperties: [],
    });
    expectCode(
      () => parsePublish(body(bytes, ControlMessageType.Publish)),
      SessionErrorCode.InvalidParameter,
    );
  });
});
