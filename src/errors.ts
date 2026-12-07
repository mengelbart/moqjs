import { sanitize } from "./logger";
import type { varint } from "./varint";

export class MoqError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MoqError";
  }
}

// The peer violated the protocol, for example by sending a malformed message.
export class ProtocolError extends MoqError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProtocolError";
  }
}

// The publisher rejected a subscription. reason is the unsanitized peer text.
export class SubscribeError extends MoqError {
  readonly code: varint;
  readonly reason: string;

  constructor(code: varint, reason: string) {
    super(`subscribe error ${code}: ${sanitize(reason)}`);
    this.name = "SubscribeError";
    this.code = code;
    this.reason = reason;
  }
}

// The session ended while an operation was pending or a subscription was open.
export class SessionClosedError extends MoqError {
  readonly code: number;
  readonly reason: string;

  constructor(code: number, reason: string, options?: ErrorOptions) {
    super(
      `session closed with code ${code}${reason ? `: ${sanitize(reason)}` : ""}`,
      options,
    );
    this.name = "SessionClosedError";
    this.code = code;
    this.reason = reason;
  }
}
