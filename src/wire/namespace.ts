import { checkFieldLength } from "./buffer";
import { ControlMessageType } from "./control";
import { SessionErrorCode, WireError } from "./errors";
import { encodeControlMessage, parseBody } from "./framing";
import {
  ParameterType,
  readMessageParameters,
  writeMessageParameters,
} from "./parameters";
import type { MessageParameters } from "./parameters";
import {
  MAX_FULL_TRACK_NAME_LENGTH,
  MAX_TRACK_NAMESPACE_FIELDS,
  readFullTrackName,
  readTrackNamespace,
  trackNamespaceLength,
  writeFullTrackName,
  writeTrackNamespace,
} from "./primitives";
import type { FullTrackName, TrackNamespace } from "./primitives";
import type { varint } from "./vi64";

const SUBSCRIBE_NAMESPACE_PARAMETERS: ReadonlySet<ParameterType> = new Set([
  ParameterType.AuthorizationToken,
]);

const SUBSCRIBE_TRACKS_PARAMETERS: ReadonlySet<ParameterType> = new Set([
  ParameterType.ObjectDeliveryTimeout,
  ParameterType.AuthorizationToken,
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
  ParameterType.TrackPropertyFilter,
  ParameterType.IncludeProperties,
]);

// Joins a Track Namespace Prefix and a received suffix, enforcing the §8.7
// limits on the result. nameLength counts towards the Full Track Name limit.
export function joinTrackNamespace(
  prefix: TrackNamespace,
  suffix: TrackNamespace,
  nameLength = 0,
): TrackNamespace {
  const fields = prefix.length + suffix.length;
  if (fields > MAX_TRACK_NAMESPACE_FIELDS) {
    throw new WireError(
      SessionErrorCode.InvalidTrackNamespace,
      `track namespace has ${fields} fields, limit is ${MAX_TRACK_NAMESPACE_FIELDS}`,
    );
  }
  checkFieldLength(
    trackNamespaceLength(prefix) + trackNamespaceLength(suffix) + nameLength,
    MAX_FULL_TRACK_NAME_LENGTH,
    nameLength > 0 ? "full track name" : "track namespace",
  );
  return [...prefix, ...suffix];
}

// SUBSCRIBE_NAMESPACE (§9.14) and SUBSCRIBE_TRACKS (§9.17).
export interface NamespaceRequest {
  requestId: varint;
  prefix: TrackNamespace;
  parameters: MessageParameters;
}

function encodeNamespaceRequest(
  type: varint,
  m: NamespaceRequest,
  maxSize?: number,
): Uint8Array {
  return encodeControlMessage(
    type,
    (w) => {
      w.writeVi64(m.requestId);
      writeTrackNamespace(w, m.prefix);
      writeMessageParameters(w, m.parameters);
    },
    maxSize,
  );
}

function parseNamespaceRequest(
  body: Uint8Array,
  allowed: ReadonlySet<ParameterType>,
): NamespaceRequest {
  return parseBody(body, (r) => ({
    requestId: r.readVi64(),
    prefix: readTrackNamespace(r),
    parameters: readMessageParameters(r, allowed),
  }));
}

export function encodeSubscribeNamespace(
  m: NamespaceRequest,
  maxSize?: number,
): Uint8Array {
  return encodeNamespaceRequest(
    ControlMessageType.SubscribeNamespace,
    m,
    maxSize,
  );
}

export function parseSubscribeNamespace(body: Uint8Array): NamespaceRequest {
  return parseNamespaceRequest(body, SUBSCRIBE_NAMESPACE_PARAMETERS);
}

export function encodeSubscribeTracks(
  m: NamespaceRequest,
  maxSize?: number,
): Uint8Array {
  return encodeNamespaceRequest(ControlMessageType.SubscribeTracks, m, maxSize);
}

export function parseSubscribeTracks(body: Uint8Array): NamespaceRequest {
  return parseNamespaceRequest(body, SUBSCRIBE_TRACKS_PARAMETERS);
}

// NAMESPACE (§9.15).
export interface Namespace {
  suffix: TrackNamespace;
  parameters: MessageParameters;
}

export function encodeNamespace(m: Namespace): Uint8Array {
  return encodeControlMessage(ControlMessageType.Namespace, (w) => {
    writeTrackNamespace(w, m.suffix);
    writeMessageParameters(w, m.parameters);
  });
}

export function parseNamespace(body: Uint8Array): Namespace {
  return parseBody(body, (r) => ({
    suffix: readTrackNamespace(r),
    parameters: readMessageParameters(r),
  }));
}

// NAMESPACE_DONE (§9.16).
export function encodeNamespaceDone(suffix: TrackNamespace): Uint8Array {
  return encodeControlMessage(ControlMessageType.NamespaceDone, (w) =>
    writeTrackNamespace(w, suffix),
  );
}

export function parseNamespaceDone(body: Uint8Array): TrackNamespace {
  return parseBody(body, readTrackNamespace);
}

// PUBLISH_SKIPPED (§9.18). The namespace is the suffix after the prefix.
export function encodePublishSkipped(track: FullTrackName): Uint8Array {
  return encodeControlMessage(ControlMessageType.PublishSkipped, (w) =>
    writeFullTrackName(w, track),
  );
}

export function parsePublishSkipped(body: Uint8Array): FullTrackName {
  return parseBody(body, readFullTrackName);
}
