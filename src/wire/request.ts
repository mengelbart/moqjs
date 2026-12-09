import { Reader, Writer } from "./buffer";
import { ControlMessageType, MAX_NEW_SESSION_URI_LENGTH } from "./control";
import { SessionErrorCode, WireError } from "./errors";
import { encodeControlMessage, parseBody } from "./framing";
import { readKeyValuePairs, writeKeyValuePairs } from "./key_value";
import type { KeyValuePair } from "./key_value";
import {
  ParameterType,
  readMessageParameters,
  writeMessageParameters,
} from "./parameters";
import type { MessageParameters } from "./parameters";
import {
  readFullTrackName,
  readReasonPhrase,
  readTrackNamespace,
  writeFullTrackName,
  writeReasonPhrase,
  writeTrackNamespace,
} from "./primitives";
import type { FullTrackName, TrackNamespace } from "./primitives";
import type { varint } from "./vi64";

// REQUEST_ERROR codes (§16.12.2).
export const RequestErrorCode = {
  InternalError: 0x0,
  Unauthorized: 0x1,
  Timeout: 0x2,
  NotSupported: 0x3,
  MalformedAuthToken: 0x4,
  ExpiredAuthToken: 0x5,
  GoingAway: 0x6,
  ExcessiveLoad: 0x9,
  Unavailable: 0xa,
  DoesNotExist: 0x10,
  InvalidRange: 0x11,
  MalformedTrack: 0x12,
  Uninterested: 0x20,
  NamespaceTooLarge: 0x31,
  UnsupportedExtension: 0x33,
  Redirect: 0x34,
  ConflictingFilters: 0x35,
  InvalidFilter: 0x36,
} as const;

// PUBLISH_DONE status codes (§12.4).
export const PublishDoneCode = {
  InternalError: 0x0,
  Unauthorized: 0x1,
  TrackEnded: 0x2,
  GoingAway: 0x4,
  TooFarBehind: 0x5,
  Expired: 0x6,
  ExpiredAuthToken: 0x7,
  UpdateFailed: 0x8,
  ExcessiveLoad: 0x9,
  MalformedTrack: 0x12,
} as const;

// Stream reset and STOP_SENDING error codes (§12.5).
export const StreamErrorCode = {
  InternalError: 0x0,
  Cancelled: 0x1,
  DeliveryTimeout: 0x2,
  SessionClosed: 0x3,
  GoingAway: 0x4,
  TooFarBehind: 0x5,
  ExpiredAuthToken: 0x7,
  ExcessiveLoad: 0x9,
  MalformedTrack: 0x12,
} as const;

// Error Detail types (§16.11).
export const ErrorDetailType = {
  Redirect: 0x01,
  UnsupportedProperty: 0x02,
} as const;

const SUBSCRIBE_PARAMETERS: ReadonlySet<ParameterType> = new Set([
  ParameterType.ObjectDeliveryTimeout,
  ParameterType.AuthorizationToken,
  ParameterType.RendezvousTimeout,
  ParameterType.SubgroupDeliveryTimeout,
  ParameterType.Paused,
  ParameterType.SubscriberPriority,
  ParameterType.LocationFilter,
  ParameterType.GroupOrder,
  ParameterType.FillParameters,
  ParameterType.SubgroupFilter,
  ParameterType.ObjectIdFilter,
  ParameterType.PriorityFilter,
  ParameterType.ObjectPropertyFilter,
  ParameterType.NewGroupRequest,
  ParameterType.IncludeProperties,
]);

const SUBSCRIBE_OK_PARAMETERS: ReadonlySet<ParameterType> = new Set([
  ParameterType.Expires,
  ParameterType.LargestObject,
]);

// Parameters of REQUEST_UPDATE for any request type (§9.5).
const REQUEST_UPDATE_PARAMETERS: ReadonlySet<ParameterType> = new Set([
  ParameterType.ObjectDeliveryTimeout,
  ParameterType.AuthorizationToken,
  ParameterType.SubgroupDeliveryTimeout,
  ParameterType.Paused,
  ParameterType.SubscriberPriority,
  ParameterType.LocationFilter,
  ParameterType.FillParameters,
  ParameterType.SubgroupFilter,
  ParameterType.ObjectIdFilter,
  ParameterType.PriorityFilter,
  ParameterType.ObjectPropertyFilter,
  ParameterType.TrackPropertyFilter,
  ParameterType.NewGroupRequest,
  ParameterType.TrackNamespacePrefix,
]);

const REQUEST_OK_PARAMETERS: ReadonlySet<ParameterType> = new Set([
  ParameterType.Expires,
  ParameterType.LargestObject,
]);

// Parameters of a PUBLISH_OK or PUBLISH_NAMESPACE_OK (§9.3).
export const PUBLISH_OK_PARAMETERS: ReadonlySet<ParameterType> = new Set([
  ParameterType.Expires,
]);

// Parameters of a REQUEST_UPDATE for a subscription (§9.5).
export const SUBSCRIPTION_UPDATE_PARAMETERS: ReadonlySet<ParameterType> =
  new Set([
    ParameterType.ObjectDeliveryTimeout,
    ParameterType.AuthorizationToken,
    ParameterType.SubgroupDeliveryTimeout,
    ParameterType.Paused,
    ParameterType.SubscriberPriority,
    ParameterType.LocationFilter,
    ParameterType.FillParameters,
    ParameterType.SubgroupFilter,
    ParameterType.ObjectIdFilter,
    ParameterType.PriorityFilter,
    ParameterType.ObjectPropertyFilter,
    ParameterType.NewGroupRequest,
  ]);

const PUBLISH_STATE_NOTIFY_PARAMETERS: ReadonlySet<ParameterType> = new Set([
  ParameterType.LargestObject,
  ParameterType.Paused,
  ParameterType.LocationFilter,
]);

// Reads the Request ID that starts every request message body.
export function parseRequestId(body: Uint8Array): varint {
  try {
    return new Reader(body).readVi64();
  } catch (e) {
    throw new WireError(
      SessionErrorCode.MalformedMessage,
      "request message has no Request ID",
      { cause: e },
    );
  }
}

// SUBSCRIBE (§9.6).
export interface Subscribe {
  requestId: varint;
  track: FullTrackName;
  parameters: MessageParameters;
}

export function encodeSubscribe(m: Subscribe, maxSize?: number): Uint8Array {
  return encodeControlMessage(
    ControlMessageType.Subscribe,
    (w) => {
      w.writeVi64(m.requestId);
      writeFullTrackName(w, m.track);
      writeMessageParameters(w, m.parameters);
    },
    maxSize,
  );
}

export function parseSubscribe(body: Uint8Array): Subscribe {
  return parseBody(body, (r) => ({
    requestId: r.readVi64(),
    track: readFullTrackName(r),
    parameters: readMessageParameters(r, SUBSCRIBE_PARAMETERS),
  }));
}

// SUBSCRIBE_OK (§9.7).
export interface SubscribeOk {
  trackAlias: varint;
  parameters: MessageParameters;
  trackProperties: KeyValuePair[];
}

export function encodeSubscribeOk(m: SubscribeOk): Uint8Array {
  return encodeControlMessage(ControlMessageType.SubscribeOk, (w) => {
    w.writeVi64(m.trackAlias);
    writeMessageParameters(w, m.parameters);
    writeKeyValuePairs(w, m.trackProperties);
  });
}

export function parseSubscribeOk(body: Uint8Array): SubscribeOk {
  return parseBody(body, (r) => ({
    trackAlias: r.readVi64(),
    parameters: readMessageParameters(r, SUBSCRIBE_OK_PARAMETERS),
    trackProperties: readKeyValuePairs(r),
  }));
}

// REQUEST_UPDATE (§9.5).
export interface RequestUpdate {
  requestId: varint;
  parameters: MessageParameters;
}

export function encodeRequestUpdate(
  m: RequestUpdate,
  maxSize?: number,
): Uint8Array {
  return encodeControlMessage(
    ControlMessageType.RequestUpdate,
    (w) => {
      w.writeVi64(m.requestId);
      writeMessageParameters(w, m.parameters);
    },
    maxSize,
  );
}

export function parseRequestUpdate(
  body: Uint8Array,
  allowed: ReadonlySet<ParameterType> = REQUEST_UPDATE_PARAMETERS,
): RequestUpdate {
  return parseBody(body, (r) => ({
    requestId: r.readVi64(),
    parameters: readMessageParameters(r, allowed),
  }));
}

// REQUEST_OK (§9.3).
export interface RequestOk {
  parameters: MessageParameters;
  trackProperties: KeyValuePair[];
}

export function encodeRequestOk(m: RequestOk): Uint8Array {
  return encodeControlMessage(ControlMessageType.RequestOk, (w) => {
    writeMessageParameters(w, m.parameters);
    writeKeyValuePairs(w, m.trackProperties);
  });
}

export function parseRequestOk(
  body: Uint8Array,
  allowed: ReadonlySet<ParameterType> = REQUEST_OK_PARAMETERS,
): RequestOk {
  return parseBody(body, (r) => ({
    parameters: readMessageParameters(r, allowed),
    trackProperties: readKeyValuePairs(r),
  }));
}

// REDIRECT Error Detail (§9.4.2.1). An empty connectUri means the current one.
export interface Redirect {
  connectUri: string;
  track: FullTrackName;
}

// REQUEST_ERROR (§9.4). details holds all Error Details, redirect and
// unsupportedProperties the ones understood for errorCode.
export interface RequestError {
  errorCode: varint;
  // Minimum time in milliseconds before retrying, plus one. 0 means do not retry.
  retryInterval: varint;
  reason: string;
  details: KeyValuePair[];
  redirect?: Redirect;
  unsupportedProperties?: varint[];
}

function writeRedirect(w: Writer, d: Redirect) {
  const uri = new TextEncoder().encode(d.connectUri);
  if (uri.byteLength > MAX_NEW_SESSION_URI_LENGTH) {
    throw new Error(`connect URI length ${uri.byteLength} too large`);
  }
  w.writeLengthPrefixedBytes(uri);
  writeFullTrackName(w, d.track);
}

export function encodeRedirect(d: Redirect): KeyValuePair {
  const w = new Writer();
  writeRedirect(w, d);
  return { type: ErrorDetailType.Redirect, value: w.finish().slice() };
}

function parseRedirect(value: Uint8Array): Redirect {
  return parseBody(value, (r) => {
    const uri = r.readLengthPrefixedBytes(
      MAX_NEW_SESSION_URI_LENGTH,
      "connect URI",
    );
    return {
      connectUri: new TextDecoder().decode(uri),
      track: readFullTrackName(r),
    };
  });
}

export function encodeRequestError(m: RequestError): Uint8Array {
  return encodeControlMessage(ControlMessageType.RequestError, (w) => {
    w.writeVi64(m.errorCode);
    w.writeVi64(m.retryInterval);
    writeReasonPhrase(w, m.reason);
    writeKeyValuePairs(w, m.details);
  });
}

export function parseRequestError(body: Uint8Array): RequestError {
  const m: RequestError = parseBody(body, (r) => ({
    errorCode: r.readVi64(),
    retryInterval: r.readVi64(),
    reason: readReasonPhrase(r),
    details: readKeyValuePairs(r),
  }));
  if (m.errorCode === RequestErrorCode.Redirect) {
    const d = m.details.find((kv) => kv.type === ErrorDetailType.Redirect);
    if (!d) {
      throw new WireError(
        SessionErrorCode.MalformedMessage,
        "REDIRECT error without REDIRECT detail",
      );
    }
    m.redirect = parseRedirect(d.value as Uint8Array);
  }
  if (m.errorCode === RequestErrorCode.UnsupportedExtension) {
    m.unsupportedProperties = m.details
      .filter((kv) => kv.type === ErrorDetailType.UnsupportedProperty)
      .map((kv) => kv.value as varint);
  }
  return m;
}

// PUBLISH_DONE (§9.9). streamCount 2^64-1 means unknown.
export interface PublishDone {
  statusCode: varint;
  streamCount: varint;
  reason: string;
}

export function encodePublishDone(m: PublishDone): Uint8Array {
  return encodeControlMessage(ControlMessageType.PublishDone, (w) => {
    w.writeVi64(m.statusCode);
    w.writeVi64(m.streamCount);
    writeReasonPhrase(w, m.reason);
  });
}

export function parsePublishDone(body: Uint8Array): PublishDone {
  return parseBody(body, (r) => ({
    statusCode: r.readVi64(),
    streamCount: r.readVi64(),
    reason: readReasonPhrase(r),
  }));
}

// PUBLISH_STATE_NOTIFY (§9.10).
export function encodePublishStateNotify(
  parameters: MessageParameters,
): Uint8Array {
  return encodeControlMessage(ControlMessageType.PublishStateNotify, (w) =>
    writeMessageParameters(w, parameters),
  );
}

export function parsePublishStateNotify(body: Uint8Array): MessageParameters {
  return parseBody(body, (r) =>
    readMessageParameters(r, PUBLISH_STATE_NOTIFY_PARAMETERS),
  );
}

const TRACK_STATUS_PARAMETERS: ReadonlySet<ParameterType> = new Set([
  ParameterType.AuthorizationToken,
  ParameterType.IncludeProperties,
]);

// TRACK_STATUS (§9.12) has the SUBSCRIBE format.
export function encodeTrackStatus(m: Subscribe, maxSize?: number): Uint8Array {
  return encodeControlMessage(
    ControlMessageType.TrackStatus,
    (w) => {
      w.writeVi64(m.requestId);
      writeFullTrackName(w, m.track);
      writeMessageParameters(w, m.parameters);
    },
    maxSize,
  );
}

export function parseTrackStatus(body: Uint8Array): Subscribe {
  return parseBody(body, (r) => ({
    requestId: r.readVi64(),
    track: readFullTrackName(r),
    parameters: readMessageParameters(r, TRACK_STATUS_PARAMETERS),
  }));
}

// TRACK_STATUS_OK, a REQUEST_OK answering TRACK_STATUS (§9.3).
export interface TrackStatusOk {
  parameters: MessageParameters;
  trackProperties: KeyValuePair[];
}

export function encodeTrackStatusOk(m: TrackStatusOk): Uint8Array {
  return encodeControlMessage(ControlMessageType.RequestOk, (w) => {
    writeMessageParameters(w, m.parameters);
    writeKeyValuePairs(w, m.trackProperties);
  });
}

export function parseTrackStatusOk(body: Uint8Array): TrackStatusOk {
  return parseBody(body, (r) => ({
    parameters: readMessageParameters(r, SUBSCRIBE_OK_PARAMETERS),
    trackProperties: readKeyValuePairs(r),
  }));
}

// PUBLISH (§9.8).
export interface Publish {
  requestId: varint;
  track: FullTrackName;
  trackAlias: varint;
  parameters: MessageParameters;
  trackProperties: KeyValuePair[];
}

// The §9.8 list plus the SUBSCRIBE_TRACKS parameters a resulting PUBLISH
// carries (§3.6.2).
const PUBLISH_PARAMETERS: ReadonlySet<ParameterType> = new Set([
  ParameterType.ObjectDeliveryTimeout,
  ParameterType.AuthorizationToken,
  ParameterType.SubgroupDeliveryTimeout,
  ParameterType.Expires,
  ParameterType.LargestObject,
  ParameterType.Paused,
  ParameterType.SubscriberPriority,
  ParameterType.LocationFilter,
  ParameterType.GroupOrder,
  ParameterType.FillParameters,
  ParameterType.SubgroupFilter,
  ParameterType.ObjectIdFilter,
  ParameterType.PriorityFilter,
  ParameterType.ObjectPropertyFilter,
  ParameterType.IncludeProperties,
  ParameterType.SubscribeTracksId,
]);

export function encodePublish(m: Publish, maxSize?: number): Uint8Array {
  return encodeControlMessage(
    ControlMessageType.Publish,
    (w) => {
      w.writeVi64(m.requestId);
      writeFullTrackName(w, m.track);
      w.writeVi64(m.trackAlias);
      writeMessageParameters(w, m.parameters);
      writeKeyValuePairs(w, m.trackProperties);
    },
    maxSize,
  );
}

export function parsePublish(body: Uint8Array): Publish {
  return parseBody(body, (r) => ({
    requestId: r.readVi64(),
    track: readFullTrackName(r),
    trackAlias: r.readVi64(),
    parameters: readMessageParameters(r, PUBLISH_PARAMETERS),
    trackProperties: readKeyValuePairs(r),
  }));
}

// PUBLISH_NAMESPACE (§9.13).
export interface PublishNamespace {
  requestId: varint;
  trackNamespacePrefix: TrackNamespace;
  parameters: MessageParameters;
}

const PUBLISH_NAMESPACE_PARAMETERS: ReadonlySet<ParameterType> = new Set([
  ParameterType.AuthorizationToken,
]);

export function encodePublishNamespace(
  m: PublishNamespace,
  maxSize?: number,
): Uint8Array {
  return encodeControlMessage(
    ControlMessageType.PublishNamespace,
    (w) => {
      w.writeVi64(m.requestId);
      writeTrackNamespace(w, m.trackNamespacePrefix);
      writeMessageParameters(w, m.parameters);
    },
    maxSize,
  );
}

export function parsePublishNamespace(body: Uint8Array): PublishNamespace {
  return parseBody(body, (r) => ({
    requestId: r.readVi64(),
    trackNamespacePrefix: readTrackNamespace(r),
    parameters: readMessageParameters(r, PUBLISH_NAMESPACE_PARAMETERS),
  }));
}
