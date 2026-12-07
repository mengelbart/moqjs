import { describe, expect, it } from "vitest";
import { Reader, TruncatedError, Writer } from "./buffer";
import { SessionErrorCode, WireError } from "./errors";
import {
  DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  encodeControlMessage,
  parseBody,
  readControlMessageFrame,
} from "./framing";
import { expectCode, hex } from "./test_util";

describe("control message framing", () => {
  it("encodes type, length and body", () => {
    const bytes = encodeControlMessage(0x2f00, (w) => {
      w.writeVi64(300);
      w.writeUint8(7);
    });
    expect(bytes).toEqual(hex("af00 03 812c 07"));
  });

  it("round trips and leaves following bytes unread", () => {
    const msg = encodeControlMessage(0x10, (w) =>
      w.writeBytes(new Uint8Array(200).fill(9)),
    );
    const r = new Reader(new Uint8Array([...msg, 0x42]));
    const frame = readControlMessageFrame(r, DEFAULT_MAX_CONTROL_MESSAGE_SIZE);
    expect(frame.type).toBe(0x10);
    expect(frame.body).toEqual(new Uint8Array(200).fill(9));
    expect(r.remaining).toBe(1);
  });

  it("throws TruncatedError until the whole message is buffered", () => {
    const msg = encodeControlMessage(0x3, (w) => w.writeVi64(1234567));
    for (let n = 0; n < msg.byteLength; n++) {
      expect(() =>
        readControlMessageFrame(new Reader(msg.subarray(0, n)), 100),
      ).toThrow(TruncatedError);
    }
  });

  it("rejects messages larger than the limit before buffering them", () => {
    // Length 65536 with no body bytes present.
    expectCode(
      () =>
        readControlMessageFrame(
          new Reader(hex("03 c10000")),
          DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
        ),
      SessionErrorCode.FieldLengthExceeded,
    );
  });

  it("requires the body to be consumed exactly", () => {
    expect(parseBody(hex("05"), (r) => r.readVi64())).toBe(5);
    expectCode(
      () => parseBody(hex("05 06"), (r) => r.readVi64()),
      SessionErrorCode.MalformedMessage,
    );
    expectCode(
      () => parseBody(hex("80"), (r) => r.readVi64()),
      SessionErrorCode.MalformedMessage,
    );
  });

  it("rejects encoding a body larger than maxSize", () => {
    const write = (w: Writer) => w.writeBytes(new Uint8Array(5));
    expect(encodeControlMessage(1, write, 5).byteLength).toBe(7);
    expect(() => encodeControlMessage(1, write, 4)).toThrow(RangeError);
  });

  it("passes other errors through", () => {
    expectCode(
      () =>
        parseBody(hex("00"), () => {
          throw new WireError(SessionErrorCode.InvalidParameter, "x");
        }),
      SessionErrorCode.InvalidParameter,
    );
  });
});
