import { describe, expect, it } from "vitest";
import { Reader } from "./buffer";
import { ControlMessageType } from "./control";
import { SessionErrorCode } from "./errors";
import {
  DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  encodeControlMessage,
  readControlMessageFrame,
} from "./framing";
import { writeMessageParameters } from "./parameters";
import {
  PUBLISH_OK_PARAMETERS,
  SUBSCRIPTION_UPDATE_PARAMETERS,
  encodePublish,
  encodePublishNamespace,
  encodeRequestOk,
  encodeRequestUpdate,
  parsePublish,
  parsePublishNamespace,
  parseRequestOk,
  parseRequestUpdate,
} from "./request";
import type { Publish } from "./request";
import { expectCode, hex } from "./test_util";

function body(bytes: Uint8Array, type: number): Uint8Array {
  const f = readControlMessageFrame(
    new Reader(bytes),
    DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  );
  expect(f.type).toBe(type);
  return f.body;
}

const text = (s: string) => new TextEncoder().encode(s);

describe("PUBLISH", () => {
  it("encodes the wire format", () => {
    expect(
      encodePublish({
        requestId: 1,
        track: { namespace: [text("a")], name: text("b") },
        trackAlias: 2,
        parameters: {},
        trackProperties: [],
      }),
    ).toEqual(hex("1d 08 01 01 01 61 01 62 02 00"));
  });

  it("round trips with parameters and track properties", () => {
    const m: Publish = {
      requestId: 2n ** 62n,
      track: { namespace: [text("x"), text("yz")], name: text("t") },
      trackAlias: 7,
      parameters: {
        largestObject: { group: 4, object: 5 },
        paused: true,
        groupOrder: 2,
        authorizationTokens: [new Uint8Array([1])],
      },
      trackProperties: [
        { type: 0x3, value: new Uint8Array([9]) },
        { type: 0x0e, value: 3 },
      ],
    };
    expect(
      parsePublish(body(encodePublish(m), ControlMessageType.Publish)),
    ).toEqual(m);
  });

  it("enforces the size limit", () => {
    const m: Publish = {
      requestId: 0,
      track: { namespace: [], name: new Uint8Array(100) },
      trackAlias: 0,
      parameters: {},
      trackProperties: [],
    };
    expect(() => encodePublish(m, 100)).toThrow(RangeError);
  });

  it("rejects parameters not allowed in PUBLISH", () => {
    const bytes = encodeControlMessage(ControlMessageType.Publish, (w) => {
      w.writeVi64(1);
      w.writeVi64(0);
      w.writeVi64(0);
      w.writeVi64(0);
      writeMessageParameters(w, { rendezvousTimeout: 1 });
    });
    expectCode(
      () => parsePublish(body(bytes, ControlMessageType.Publish)),
      SessionErrorCode.InvalidParameter,
    );
  });
});

describe("PUBLISH_NAMESPACE", () => {
  it("encodes the wire format and round trips", () => {
    const m = {
      requestId: 1,
      trackNamespacePrefix: [text("a")],
      parameters: {},
    };
    const bytes = encodePublishNamespace(m);
    expect(bytes).toEqual(hex("06 05 01 01 01 61 00"));
    expect(
      parsePublishNamespace(body(bytes, ControlMessageType.PublishNamespace)),
    ).toEqual(m);
  });

  it("round trips authorization tokens", () => {
    const m = {
      requestId: 3,
      trackNamespacePrefix: [],
      parameters: { authorizationTokens: [text("t1"), text("t2")] },
    };
    expect(
      parsePublishNamespace(
        body(encodePublishNamespace(m), ControlMessageType.PublishNamespace),
      ),
    ).toEqual(m);
  });

  it("rejects parameters other than AUTHORIZATION_TOKEN", () => {
    const bytes = encodeControlMessage(
      ControlMessageType.PublishNamespace,
      (w) => {
        w.writeVi64(1);
        w.writeVi64(0);
        writeMessageParameters(w, { expires: 1 });
      },
    );
    expectCode(
      () =>
        parsePublishNamespace(body(bytes, ControlMessageType.PublishNamespace)),
      SessionErrorCode.InvalidParameter,
    );
  });
});

describe("REQUEST_OK", () => {
  it("encodes the wire format and round trips", () => {
    const m = { parameters: { expires: 5 }, trackProperties: [] };
    const bytes = encodeRequestOk(m);
    expect(bytes).toEqual(hex("07 03 01 08 05"));
    expect(
      parseRequestOk(
        body(bytes, ControlMessageType.RequestOk),
        PUBLISH_OK_PARAMETERS,
      ),
    ).toEqual(m);
  });

  it("round trips track properties", () => {
    const m = {
      parameters: {},
      trackProperties: [{ type: 0x2, value: 1 }],
    };
    expect(
      parseRequestOk(
        body(encodeRequestOk(m), ControlMessageType.RequestOk),
        PUBLISH_OK_PARAMETERS,
      ),
    ).toEqual(m);
  });

  it("rejects parameters not allowed for the request", () => {
    const bytes = encodeRequestOk({
      parameters: { largestObject: { group: 1, object: 1 } },
      trackProperties: [],
    });
    expectCode(
      () =>
        parseRequestOk(
          body(bytes, ControlMessageType.RequestOk),
          PUBLISH_OK_PARAMETERS,
        ),
      SessionErrorCode.InvalidParameter,
    );
  });
});

describe("REQUEST_UPDATE", () => {
  it("encodes the wire format and round trips", () => {
    const m = { requestId: 3, parameters: { paused: true } };
    const bytes = encodeRequestUpdate(m);
    expect(bytes).toEqual(hex("02 04 03 01 11 01"));
    expect(
      parseRequestUpdate(
        body(bytes, ControlMessageType.RequestUpdate),
        SUBSCRIPTION_UPDATE_PARAMETERS,
      ),
    ).toEqual(m);
  });

  it("rejects parameters not allowed for a subscription", () => {
    const bytes = encodeRequestUpdate({
      requestId: 3,
      parameters: { groupOrder: 1 },
    });
    expectCode(
      () =>
        parseRequestUpdate(
          body(bytes, ControlMessageType.RequestUpdate),
          SUBSCRIPTION_UPDATE_PARAMETERS,
        ),
      SessionErrorCode.InvalidParameter,
    );
  });
});
