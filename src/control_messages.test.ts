import { describe, expect, it } from "vitest";
import {
  BufferReader,
  MAX_PARAMETER_VALUE_LENGTH,
  MAX_STRING_LENGTH,
} from "./buffer";
import {
  decodeClientSetup,
  decodeControlMessage,
  encodeControlMessage,
} from "./control_messages";
import type { ControlMessage } from "./control_messages";
import { CURRENT_SUPPORTED_DRAFT, MessageType } from "./message_type";
import { controlMessages, encode, params } from "./test_util";

function decodeAll(bytes: Uint8Array): ControlMessage {
  const r = new BufferReader(bytes);
  const m = decodeControlMessage(r);
  expect(r.remaining).toBe(0);
  return m;
}

describe("control messages", () => {
  it.each(controlMessages.map((m) => [MessageType[m.type], m] as const))(
    "round trips %s",
    (_, m) => {
      const bytes = encode((w) => encodeControlMessage(w, m));
      expect(decodeAll(bytes)).toEqual(m);
    },
  );

  it("round trips CLIENT_SETUP", () => {
    const m: ControlMessage = {
      type: MessageType.ClientSetup,
      versions: [CURRENT_SUPPORTED_DRAFT, 0xff000004],
      parameters: params,
    };
    const r = new BufferReader(encode((w) => encodeControlMessage(w, m)));
    expect(r.readVarint()).toBe(MessageType.ClientSetup);
    expect(decodeClientSetup(r)).toEqual(m);
    expect(r.remaining).toBe(0);
  });

  it("rejects CLIENT_SETUP on receipt", () => {
    const bytes = encode((w) =>
      encodeControlMessage(w, {
        type: MessageType.ClientSetup,
        versions: [CURRENT_SUPPORTED_DRAFT],
        parameters: [],
      }),
    );
    expect(() => decodeAll(bytes)).toThrow("unexpected message type: 64");
  });

  it("rejects unknown message types", () => {
    expect(() => decodeAll(encode((w) => w.writeVarint(0x3f)))).toThrow(
      "unexpected message type: 63",
    );
    expect(() => decodeAll(encode((w) => w.writeVarint(2n ** 60n)))).toThrow(
      "unexpected message type",
    );
  });

  it("rejects strings over the length limit", () => {
    const bytes = encode((w) => {
      w.writeVarint(MessageType.GoAway);
      w.writeVarint(MAX_STRING_LENGTH + 1);
    });
    expect(() => decodeAll(bytes)).toThrow("exceeds limit");
  });

  it("rejects parameter values over the length limit", () => {
    const bytes = encode((w) => {
      w.writeVarint(MessageType.Announce);
      w.writeString("ns");
      w.writeVarint(1);
      w.writeVarint(0);
      w.writeVarint(MAX_PARAMETER_VALUE_LENGTH + 1);
    });
    expect(() => decodeAll(bytes)).toThrow("exceeds limit");
  });

  it("rejects out of range byte fields on encode", () => {
    expect(() =>
      encode((w) =>
        encodeControlMessage(w, {
          type: MessageType.SubscribeUpdate,
          subscribeId: 0,
          startGroup: 0,
          startObject: 0,
          endGroup: 0,
          endObject: 0,
          subscriberPriority: 256,
          subscribeParameters: [],
        }),
      ),
    ).toThrow("out of range");
  });
});
