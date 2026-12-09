import { describe, expect, it } from "vitest";
import { Reader } from "./buffer";
import { ControlMessageType } from "./control";
import { SessionErrorCode } from "./errors";
import {
  DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  encodeControlMessage,
  readControlMessageFrame,
} from "./framing";
import {
  encodeNamespace,
  encodeNamespaceDone,
  encodePublishSkipped,
  encodeSubscribeNamespace,
  encodeSubscribeTracks,
  joinTrackNamespace,
  parseNamespace,
  parseNamespaceDone,
  parsePublishSkipped,
  parseSubscribeNamespace,
  parseSubscribeTracks,
} from "./namespace";
import type { NamespaceRequest } from "./namespace";
import { writeMessageParameters } from "./parameters";
import {
  MAX_FULL_TRACK_NAME_LENGTH,
  MAX_TRACK_NAMESPACE_FIELDS,
} from "./primitives";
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

function fields(n: number): Uint8Array[] {
  return Array.from({ length: n }, () => text("a"));
}

describe("SUBSCRIBE_NAMESPACE", () => {
  it("encodes the wire format", () => {
    expect(
      encodeSubscribeNamespace({
        requestId: 2,
        prefix: [text("a"), text("bc")],
        parameters: { authorizationTokens: [new Uint8Array([9])] },
      }),
    ).toEqual(hex("50 0b 02 02 01 61 02 62 63 01 03 01 09"));
  });

  it("round trips an empty prefix", () => {
    const m: NamespaceRequest = { requestId: 4, prefix: [], parameters: {} };
    expect(
      parseSubscribeNamespace(
        body(
          encodeSubscribeNamespace(m),
          ControlMessageType.SubscribeNamespace,
        ),
      ),
    ).toEqual(m);
  });

  it("rejects parameters other than AUTHORIZATION_TOKEN", () => {
    const bytes = encodeSubscribeNamespace({
      requestId: 0,
      prefix: [],
      parameters: { subscriberPriority: 1 },
    });
    expectCode(
      () =>
        parseSubscribeNamespace(
          body(bytes, ControlMessageType.SubscribeNamespace),
        ),
      SessionErrorCode.InvalidParameter,
    );
  });

  it("refuses to encode an invalid prefix", () => {
    const m = (prefix: Uint8Array[]) => ({
      requestId: 0,
      prefix,
      parameters: {},
    });
    expect(() => encodeSubscribeNamespace(m([new Uint8Array()]))).toThrow();
    expect(() =>
      encodeSubscribeNamespace(m(fields(MAX_TRACK_NAMESPACE_FIELDS + 1))),
    ).toThrow();
    expect(() =>
      encodeSubscribeNamespace(
        m([new Uint8Array(MAX_FULL_TRACK_NAME_LENGTH + 1)]),
      ),
    ).toThrow();
  });

  it("enforces the size limit", () => {
    const m = { requestId: 0, prefix: [new Uint8Array(100)], parameters: {} };
    expect(() => encodeSubscribeNamespace(m, 100)).toThrow(RangeError);
  });

  it("rejects an empty prefix field", () => {
    const bytes = encodeControlMessage(
      ControlMessageType.SubscribeNamespace,
      (w) => {
        w.writeVi64(0);
        w.writeVi64(1);
        w.writeVi64(0);
        w.writeVi64(0);
      },
    );
    expectCode(
      () =>
        parseSubscribeNamespace(
          body(bytes, ControlMessageType.SubscribeNamespace),
        ),
      SessionErrorCode.InvalidTrackNamespace,
    );
  });
});

describe("SUBSCRIBE_TRACKS", () => {
  it("encodes the wire format", () => {
    expect(
      encodeSubscribeTracks({
        requestId: 6,
        prefix: [text("a")],
        parameters: { subscriberPriority: 3 },
      }),
    ).toEqual(hex("51 07 06 01 01 61 01 20 03"));
  });

  it("round trips with subscription parameters", () => {
    const m: NamespaceRequest = {
      requestId: 8,
      prefix: [text("x")],
      parameters: {
        groupOrder: 2,
        locationFilter: { type: 0x5 },
        trackPropertyFilter: new Uint8Array([1, 2]),
        includeProperties: false,
      },
    };
    expect(
      parseSubscribeTracks(
        body(encodeSubscribeTracks(m), ControlMessageType.SubscribeTracks),
      ),
    ).toEqual(m);
  });

  it("rejects parameters for a single track", () => {
    const bytes = encodeSubscribeTracks({
      requestId: 0,
      prefix: [],
      parameters: { newGroupRequest: 1 },
    });
    expectCode(
      () =>
        parseSubscribeTracks(body(bytes, ControlMessageType.SubscribeTracks)),
      SessionErrorCode.InvalidParameter,
    );
  });
});

describe("NAMESPACE", () => {
  it("encodes the wire format", () => {
    expect(encodeNamespace({ suffix: [text("42")], parameters: {} })).toEqual(
      hex("08 05 01 02 34 32 00"),
    );
  });

  it("round trips an empty suffix", () => {
    const m = { suffix: [], parameters: {} };
    expect(
      parseNamespace(body(encodeNamespace(m), ControlMessageType.Namespace)),
    ).toEqual(m);
  });

  it("rejects more than 32 fields", () => {
    const bytes = encodeControlMessage(ControlMessageType.Namespace, (w) => {
      w.writeVi64(MAX_TRACK_NAMESPACE_FIELDS + 1);
      for (let i = 0; i <= MAX_TRACK_NAMESPACE_FIELDS; i++) {
        w.writeLengthPrefixedBytes(text("a"));
      }
      writeMessageParameters(w, {});
    });
    expectCode(
      () => parseNamespace(body(bytes, ControlMessageType.Namespace)),
      SessionErrorCode.InvalidTrackNamespace,
    );
  });

  it("rejects trailing bytes", () => {
    const bytes = encodeControlMessage(ControlMessageType.Namespace, (w) => {
      w.writeVi64(0);
      w.writeVi64(0);
      w.writeUint8(0);
    });
    expectCode(
      () => parseNamespace(body(bytes, ControlMessageType.Namespace)),
      SessionErrorCode.MalformedMessage,
    );
  });
});

describe("NAMESPACE_DONE", () => {
  it("encodes the wire format and round trips", () => {
    const bytes = encodeNamespaceDone([text("123")]);
    expect(bytes).toEqual(hex("0e 05 01 03 31 32 33"));
    expect(
      parseNamespaceDone(body(bytes, ControlMessageType.NamespaceDone)),
    ).toEqual([text("123")]);
  });

  it("rejects a namespace over 4096 bytes", () => {
    const bytes = encodeControlMessage(
      ControlMessageType.NamespaceDone,
      (w) => {
        w.writeVi64(2);
        w.writeLengthPrefixedBytes(new Uint8Array(4000));
        w.writeLengthPrefixedBytes(new Uint8Array(100));
      },
    );
    expectCode(
      () => parseNamespaceDone(body(bytes, ControlMessageType.NamespaceDone)),
      SessionErrorCode.FieldLengthExceeded,
    );
  });
});

describe("PUBLISH_SKIPPED", () => {
  it("encodes the wire format and round trips", () => {
    const m = { namespace: [text("a")], name: text("t") };
    const bytes = encodePublishSkipped(m);
    expect(bytes).toEqual(hex("0f 05 01 01 61 01 74"));
    expect(
      parsePublishSkipped(body(bytes, ControlMessageType.PublishSkipped)),
    ).toEqual(m);
  });
});

describe("joinTrackNamespace", () => {
  it("appends the suffix to the prefix", () => {
    expect(joinTrackNamespace([text("a")], [text("b"), text("c")])).toEqual([
      text("a"),
      text("b"),
      text("c"),
    ]);
  });

  it("rejects more than 32 fields in total", () => {
    expect(joinTrackNamespace(fields(16), fields(16))).toHaveLength(32);
    expectCode(
      () => joinTrackNamespace(fields(16), fields(17)),
      SessionErrorCode.InvalidTrackNamespace,
    );
  });

  it("rejects more than 4096 bytes in total", () => {
    const half = [new Uint8Array(MAX_FULL_TRACK_NAME_LENGTH / 2)];
    expect(joinTrackNamespace(half, half)).toHaveLength(2);
    expectCode(
      () => joinTrackNamespace(half, half, 1),
      SessionErrorCode.FieldLengthExceeded,
    );
    expectCode(
      () => joinTrackNamespace(half, [...half, text("a")]),
      SessionErrorCode.FieldLengthExceeded,
    );
  });
});
