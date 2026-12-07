import { describe, expect, it } from "vitest";
import { Reader } from "./buffer";
import {
  ControlMessageType,
  SetupOptionType,
  encodeGoAway,
  encodeSetup,
  parseGoAway,
  parseServerSetup,
} from "./control";
import { SessionErrorCode } from "./errors";
import {
  DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  encodeControlMessage,
  readControlMessageFrame,
} from "./framing";
import { writeKeyValuePairs } from "./key_value";
import type { KeyValuePair } from "./key_value";
import { expectCode, hex } from "./test_util";

function frame(bytes: Uint8Array) {
  return readControlMessageFrame(
    new Reader(bytes),
    DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  );
}

function setupBody(pairs: KeyValuePair[]): Uint8Array {
  return frame(
    encodeControlMessage(ControlMessageType.Setup, (w) =>
      writeKeyValuePairs(w, pairs),
    ),
  ).body;
}

describe("SETUP", () => {
  it("encodes options as delta-encoded key-value pairs", () => {
    expect(encodeSetup({ implementation: "ab", maxRequestUpdates: 3 })).toEqual(
      hex("af00 06 07 02 6162 01 03"),
    );
  });

  it("encodes an empty SETUP", () => {
    expect(encodeSetup({})).toEqual(hex("af00 00"));
  });

  it("round trips all options", () => {
    const options = {
      maxAuthTokenCacheSize: 4096,
      maxFilterRanges: 2,
      implementation: "relay/1.0",
      maxRequestUpdates: 8,
      maxControlMessageSize: 2 ** 20,
    };
    const f = frame(encodeSetup(options));
    expect(f.type).toBe(ControlMessageType.Setup);
    expect(parseServerSetup(f.body)).toEqual(options);
  });

  it("ignores unknown options, duplicates included", () => {
    const body = setupBody([
      { type: 0x0a, value: 1 },
      { type: 0x0a, value: 2 },
      { type: 0x3f, value: new Uint8Array([1, 2]) },
      { type: SetupOptionType.AuthorizationToken, value: new Uint8Array(4) },
    ]);
    expect(parseServerSetup(body)).toEqual({});
  });

  it("rejects PATH and AUTHORITY from the server", () => {
    expectCode(
      () =>
        parseServerSetup(
          setupBody([{ type: SetupOptionType.Path, value: hex("2f") }]),
        ),
      SessionErrorCode.InvalidPath,
    );
    expectCode(
      () =>
        parseServerSetup(
          setupBody([{ type: SetupOptionType.Authority, value: hex("61") }]),
        ),
      SessionErrorCode.InvalidAuthority,
    );
  });

  it("rejects duplicate known options", () => {
    const body = setupBody([
      { type: SetupOptionType.MaxRequestUpdates, value: 1 },
      { type: SetupOptionType.MaxRequestUpdates, value: 2 },
    ]);
    expectCode(
      () => parseServerSetup(body),
      SessionErrorCode.ProtocolViolation,
    );
  });

  it("rejects a MAX_CONTROL_MESSAGE_SIZE below 65535", () => {
    const body = setupBody([
      { type: SetupOptionType.MaxControlMessageSize, value: hex("bffe") },
    ]);
    expectCode(
      () => parseServerSetup(body),
      SessionErrorCode.ProtocolViolation,
    );
  });

  it("rejects a malformed MAX_CONTROL_MESSAGE_SIZE value", () => {
    for (const value of [hex(""), hex("80"), hex("05 05")]) {
      const body = setupBody([
        { type: SetupOptionType.MaxControlMessageSize, value },
      ]);
      expectCode(
        () => parseServerSetup(body),
        SessionErrorCode.MalformedKeyValue,
      );
    }
  });

  it("rejects a truncated body", () => {
    expectCode(
      () => parseServerSetup(hex("07 05 61")),
      SessionErrorCode.MalformedMessage,
    );
  });
});

describe("GOAWAY", () => {
  it("round trips", () => {
    const bytes = encodeGoAway({
      newSessionUri: "https://b/moq",
      timeout: 5000,
    });
    const f = frame(bytes);
    expect(f.type).toBe(ControlMessageType.GoAway);
    expect(parseGoAway(f.body)).toEqual({
      newSessionUri: "https://b/moq",
      timeout: 5000,
    });
  });

  it("encodes an empty URI", () => {
    expect(encodeGoAway({ newSessionUri: "", timeout: 0 })).toEqual(
      hex("10 02 00 00"),
    );
  });

  it("rejects a URI longer than 8192 bytes", () => {
    const body = hex("a001 00");
    expectCode(() => parseGoAway(body), SessionErrorCode.FieldLengthExceeded);
  });

  it("rejects trailing bytes", () => {
    expectCode(
      () => parseGoAway(hex("00 00 00")),
      SessionErrorCode.MalformedMessage,
    );
  });
});
