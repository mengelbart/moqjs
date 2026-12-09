import { sanitize } from "./logger";
import type { varint } from "./wire/vi64";
import type { Redirect, RequestError } from "./wire/request";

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

// The publisher rejected a subscription with REQUEST_ERROR. reason is the
// unsanitized peer text.
export class SubscribeError extends MoqError {
  readonly code: varint;
  // Minimum time in milliseconds before retrying, plus one. 0 means do not retry.
  readonly retryInterval: varint;
  readonly reason: string;
  // Where to retry, for code REDIRECT.
  readonly redirect?: Redirect;
  // Mandatory Track Properties the publisher does not understand, for code
  // UNSUPPORTED_EXTENSION.
  readonly unsupportedProperties?: varint[];

  constructor(e: RequestError) {
    super(`subscribe error ${e.errorCode}: ${sanitize(e.reason)}`);
    this.name = "SubscribeError";
    this.code = e.errorCode;
    this.retryInterval = e.retryInterval;
    this.reason = e.reason;
    this.redirect = e.redirect;
    this.unsupportedProperties = e.unsupportedProperties;
  }
}

// The publisher rejected a subscription update with REQUEST_ERROR and ends
// the subscription. reason is the unsanitized peer text.
export class RequestUpdateError extends MoqError {
  readonly code: varint;
  // Minimum time in milliseconds before retrying, plus one. 0 means do not retry.
  readonly retryInterval: varint;
  readonly reason: string;

  constructor(e: RequestError) {
    super(`request update error ${e.errorCode}: ${sanitize(e.reason)}`);
    this.name = "RequestUpdateError";
    this.code = e.errorCode;
    this.retryInterval = e.retryInterval;
    this.reason = e.reason;
  }
}

// The publisher rejected a fetch with REQUEST_ERROR. reason is the
// unsanitized peer text.
export class FetchError extends MoqError {
  readonly code: varint;
  // Minimum time in milliseconds before retrying, plus one. 0 means do not retry.
  readonly retryInterval: varint;
  readonly reason: string;
  // Where to retry, for code REDIRECT.
  readonly redirect?: Redirect;
  // Mandatory Track Properties the publisher does not understand, for code
  // UNSUPPORTED_EXTENSION.
  readonly unsupportedProperties?: varint[];

  constructor(e: RequestError) {
    super(`fetch error ${e.errorCode}: ${sanitize(e.reason)}`);
    this.name = "FetchError";
    this.code = e.errorCode;
    this.retryInterval = e.retryInterval;
    this.reason = e.reason;
    this.redirect = e.redirect;
    this.unsupportedProperties = e.unsupportedProperties;
  }
}

// The publisher rejected a TRACK_STATUS with REQUEST_ERROR. reason is the
// unsanitized peer text.
export class TrackStatusError extends MoqError {
  readonly code: varint;
  // Minimum time in milliseconds before retrying, plus one. 0 means do not retry.
  readonly retryInterval: varint;
  readonly reason: string;
  // Where to retry, for code REDIRECT.
  readonly redirect?: Redirect;
  // Mandatory Track Properties the publisher does not understand, for code
  // UNSUPPORTED_EXTENSION.
  readonly unsupportedProperties?: varint[];

  constructor(e: RequestError) {
    super(`track status error ${e.errorCode}: ${sanitize(e.reason)}`);
    this.name = "TrackStatusError";
    this.code = e.errorCode;
    this.retryInterval = e.retryInterval;
    this.reason = e.reason;
    this.redirect = e.redirect;
    this.unsupportedProperties = e.unsupportedProperties;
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

// The subscriber rejected PUBLISH or PUBLISH_NAMESPACE with REQUEST_ERROR.
// reason is the unsanitized peer text.
export class PublishError extends MoqError {
  readonly code: varint;
  // Minimum time in milliseconds before retrying, plus one. 0 means do not retry.
  readonly retryInterval: varint;
  readonly reason: string;
  // Where to retry, for code REDIRECT.
  readonly redirect?: Redirect;

  constructor(e: RequestError) {
    super(`publish error ${e.errorCode}: ${sanitize(e.reason)}`);
    this.name = "PublishError";
    this.code = e.errorCode;
    this.retryInterval = e.retryInterval;
    this.reason = e.reason;
    this.redirect = e.redirect;
  }
}
