import type { Reader, Writer } from "./buffer";
import { checkFieldLength } from "./buffer";
import { ControlMessageType } from "./control";
import { SessionErrorCode, WireError } from "./errors";
import { encodeControlMessage, parseBody } from "./framing";
import { readKeyValuePairs, writeKeyValuePairs } from "./key_value";
import type { KeyValuePair } from "./key_value";
import {
  MAX_OBJECT_PAYLOAD_LENGTH,
  readProperties,
  writeProperties,
} from "./objects";
import {
  GroupOrder,
  ParameterType,
  readMessageParameters,
  writeMessageParameters,
} from "./parameters";
import type { MessageParameters } from "./parameters";
import { readFullTrackName, writeFullTrackName } from "./primitives";
import type { FullTrackName } from "./primitives";
import { StreamType } from "./streams";
import { MAX_VI64, normalize } from "./vi64";
import type { varint } from "./vi64";

const FETCH_PARAMETERS: ReadonlySet<ParameterType> = new Set([
  ParameterType.AuthorizationToken,
  ParameterType.FillTimeout,
  ParameterType.SubscriberPriority,
  ParameterType.LocationFilter,
  ParameterType.GroupOrder,
  ParameterType.SubgroupFilter,
  ParameterType.ObjectIdFilter,
  ParameterType.PriorityFilter,
  ParameterType.ObjectPropertyFilter,
  ParameterType.IncludeProperties,
]);

const FETCH_OK_PARAMETERS: ReadonlySet<ParameterType> = new Set([
  ParameterType.Expires,
  ParameterType.LargestObject,
]);

// FETCH (§9.11).
export interface Fetch {
  requestId: varint;
  track: FullTrackName;
  parameters: MessageParameters;
}

export function encodeFetch(m: Fetch, maxSize?: number): Uint8Array {
  return encodeControlMessage(
    ControlMessageType.Fetch,
    (w) => {
      w.writeVi64(m.requestId);
      writeFullTrackName(w, m.track);
      writeMessageParameters(w, m.parameters);
    },
    maxSize,
  );
}

export function parseFetch(body: Uint8Array): Fetch {
  return parseBody(body, (r) => ({
    requestId: r.readVi64(),
    track: readFullTrackName(r),
    parameters: readMessageParameters(r, FETCH_PARAMETERS),
  }));
}

// FETCH_OK, a REQUEST_OK answering FETCH (§9.3).
export interface FetchOk {
  parameters: MessageParameters;
  trackProperties: KeyValuePair[];
}

export function encodeFetchOk(m: FetchOk): Uint8Array {
  return encodeControlMessage(ControlMessageType.RequestOk, (w) => {
    writeMessageParameters(w, m.parameters);
    writeKeyValuePairs(w, m.trackProperties);
  });
}

export function parseFetchOk(body: Uint8Array): FetchOk {
  return parseBody(body, (r) => ({
    parameters: readMessageParameters(r, FETCH_OK_PARAMETERS),
    trackProperties: readKeyValuePairs(r),
  }));
}

// Reads the FETCH_HEADER Request ID after the stream type (§11.4.1).
export function readFetchHeader(r: Reader): varint {
  return r.readVi64();
}

// Writes a FETCH_HEADER including its stream type.
export function writeFetchHeader(w: Writer, requestId: varint) {
  w.writeVi64(StreamType.FetchHeader);
  w.writeVi64(requestId);
}

// Serialization Flags bits (§11.4.1.1).
export const FetchFlag = {
  SubgroupMode: 0x03,
  ObjectIdDelta: 0x04,
  GroupIdDelta: 0x08,
  Priority: 0x10,
  Properties: 0x20,
  Datagram: 0x40,
} as const;

const SubgroupMode = {
  Zero: 0x0,
  Prior: 0x1,
  PriorPlusOne: 0x2,
  Present: 0x3,
} as const;

// Serialization Flags values that mark an End of Range (§11.4.2).
export const EndOfRange = {
  NonExistent: 0x8c,
  Unknown: 0x10c,
  TimedOut: 0x20c,
  Gone: 0x40c,
} as const;

export type EndOfRange = (typeof EndOfRange)[keyof typeof EndOfRange];

export const END_OF_GROUP = 0x80;
export const END_OF_TRACK = 0x81;

// An entry of a fetch stream after the FETCH_HEADER (§11.4.1).
export type FetchEntry =
  | {
      type: "object";
      groupId: varint;
      // Absent for objects with the Datagram delivery mode.
      subgroupId?: varint;
      objectId: varint;
      publisherPriority: number;
      properties: KeyValuePair[];
      payload: Uint8Array;
    }
  | {
      type: "end-of-range";
      status: EndOfRange;
      groupId: varint;
      objectId: varint;
    }
  | { type: "end-of-group" }
  | { type: "end-of-track" };

// Decoding state carried from one entry to the next (§11.4.2.2).
export interface FetchPrior {
  groupId: varint;
  objectId: varint;
  // From the last object, absent before the first or for a datagram object.
  subgroupId?: varint;
  // From the last object, absent before the first.
  publisherPriority?: number;
}

function malformed(message: string): WireError {
  return new WireError(SessionErrorCode.MalformedObject, message);
}

function overflow(what: string): WireError {
  return new WireError(
    SessionErrorCode.DeltaEncodingOverflow,
    `fetch ${what} ID is out of range`,
  );
}

function checkId(v: bigint, what: string): varint {
  if (v < 0n || v > MAX_VI64) {
    throw overflow(what);
  }
  return normalize(v);
}

function isEndOfRange(flags: varint): flags is EndOfRange {
  return (
    flags === EndOfRange.NonExistent ||
    flags === EndOfRange.Unknown ||
    flags === EndOfRange.TimedOut ||
    flags === EndOfRange.Gone
  );
}

function readEndOfRange(
  r: Reader,
  status: EndOfRange,
  prior: FetchPrior | undefined,
  order: GroupOrder,
): FetchEntry {
  const groupDelta = BigInt(r.readVi64());
  const objectDelta = BigInt(r.readVi64());
  if (prior === undefined) {
    return {
      type: "end-of-range",
      status,
      groupId: normalize(groupDelta),
      objectId: normalize(objectDelta),
    };
  }
  const g = BigInt(prior.groupId);
  const groupId =
    order === GroupOrder.Ascending ? g + groupDelta : g - groupDelta;
  const objectId =
    groupDelta === 0n ? BigInt(prior.objectId) + objectDelta + 1n : objectDelta;
  return {
    type: "end-of-range",
    status,
    groupId: checkId(groupId, "group"),
    objectId: checkId(objectId, "object"),
  };
}

function readObject(
  r: Reader,
  flags: number,
  prior: FetchPrior | undefined,
  order: GroupOrder,
): FetchEntry {
  const hasGroupDelta = (flags & FetchFlag.GroupIdDelta) !== 0;
  const hasObjectDelta = (flags & FetchFlag.ObjectIdDelta) !== 0;
  const hasPriority = (flags & FetchFlag.Priority) !== 0;
  const datagram = (flags & FetchFlag.Datagram) !== 0;
  const mode = flags & FetchFlag.SubgroupMode;
  const usesPriorSubgroup =
    !datagram &&
    (mode === SubgroupMode.Prior || mode === SubgroupMode.PriorPlusOne);
  if (
    prior === undefined &&
    (!hasGroupDelta || !hasObjectDelta || !hasPriority || usesPriorSubgroup)
  ) {
    throw malformed(`first fetch object references a prior object`);
  }
  if (usesPriorSubgroup && prior?.subgroupId === undefined) {
    throw malformed("fetch object references a missing prior subgroup ID");
  }
  if (!hasPriority && prior?.publisherPriority === undefined) {
    throw malformed("fetch object references a missing prior priority");
  }

  let groupId: bigint;
  if (prior === undefined) {
    groupId = BigInt(r.readVi64());
  } else if (hasGroupDelta) {
    const d = BigInt(r.readVi64()) + 1n;
    const g = BigInt(prior.groupId);
    groupId = order === GroupOrder.Ascending ? g + d : g - d;
  } else {
    groupId = BigInt(prior.groupId);
  }
  let subgroupId: bigint | undefined;
  if (!datagram) {
    switch (mode) {
      case SubgroupMode.Zero:
        subgroupId = 0n;
        break;
      case SubgroupMode.Prior:
        subgroupId = BigInt(prior!.subgroupId!);
        break;
      case SubgroupMode.PriorPlusOne:
        subgroupId = BigInt(prior!.subgroupId!) + 1n;
        break;
      default:
        subgroupId = BigInt(r.readVi64());
    }
  }
  let objectId: bigint;
  if (!hasObjectDelta) {
    objectId = BigInt(prior!.objectId) + 1n;
  } else if (prior === undefined || hasGroupDelta) {
    objectId = BigInt(r.readVi64());
  } else {
    objectId = BigInt(prior.objectId) + BigInt(r.readVi64()) + 2n;
  }
  const publisherPriority = hasPriority
    ? r.readUint8()
    : prior!.publisherPriority!;
  const properties =
    (flags & FetchFlag.Properties) !== 0 ? readProperties(r) : [];
  const length = checkFieldLength(
    r.readVi64(),
    MAX_OBJECT_PAYLOAD_LENGTH,
    "object payload",
  );
  const entry: FetchEntry = {
    type: "object",
    groupId: checkId(groupId, "group"),
    objectId: checkId(objectId, "object"),
    publisherPriority,
    properties,
    payload: r.readBytes(length),
  };
  if (subgroupId !== undefined) {
    if (subgroupId > MAX_VI64) {
      throw overflow("subgroup");
    }
    entry.subgroupId = normalize(subgroupId);
  }
  return entry;
}

// Reads one entry of a fetch stream (§11.4.1). prior is undefined for the
// first entry after the FETCH_HEADER.
export function readFetchEntry(
  r: Reader,
  prior: FetchPrior | undefined,
  order: GroupOrder,
): FetchEntry {
  const flags = r.readVi64();
  if (flags === END_OF_GROUP || flags === END_OF_TRACK) {
    if (prior === undefined) {
      throw malformed("fetch stream starts with an end marker");
    }
    return { type: flags === END_OF_GROUP ? "end-of-group" : "end-of-track" };
  }
  if (isEndOfRange(flags)) {
    return readEndOfRange(r, flags, prior, order);
  }
  if (typeof flags !== "number" || flags > 0x7f) {
    throw malformed(`invalid fetch serialization flags ${flags}`);
  }
  return readObject(r, flags, prior, order);
}

// Returns the decoding state after entry (§11.4.2.2).
export function nextFetchPrior(
  prior: FetchPrior | undefined,
  entry: FetchEntry,
): FetchPrior {
  switch (entry.type) {
    case "object": {
      const next: FetchPrior = {
        groupId: entry.groupId,
        objectId: entry.objectId,
        publisherPriority: entry.publisherPriority,
      };
      if (entry.subgroupId !== undefined) {
        next.subgroupId = entry.subgroupId;
      }
      return next;
    }
    case "end-of-range":
      return { ...prior, groupId: entry.groupId, objectId: entry.objectId };
    case "end-of-group":
    case "end-of-track":
      return { ...prior!, objectId: normalize(MAX_VI64) };
  }
}

// Returns the number of groups from a to b in group order, throws if b is
// before a.
function groupDistance(a: varint, b: varint, order: GroupOrder): bigint {
  const d =
    order === GroupOrder.Ascending
      ? BigInt(b) - BigInt(a)
      : BigInt(a) - BigInt(b);
  if (d < 0n) {
    throw new Error("fetch entries are out of group order");
  }
  return d;
}

function writeEndOfRange(
  w: Writer,
  e: Extract<FetchEntry, { type: "end-of-range" }>,
  prior: FetchPrior | undefined,
  order: GroupOrder,
) {
  w.writeVi64(e.status);
  if (prior === undefined) {
    w.writeVi64(e.groupId);
    w.writeVi64(e.objectId);
    return;
  }
  const d = groupDistance(prior.groupId, e.groupId, order);
  w.writeVi64(normalize(d));
  if (d === 0n) {
    const od = BigInt(e.objectId) - BigInt(prior.objectId) - 1n;
    if (od < 0n) {
      throw new Error("fetch end of range is before the prior object");
    }
    w.writeVi64(normalize(od));
  } else {
    w.writeVi64(e.objectId);
  }
}

function writeObject(
  w: Writer,
  e: Extract<FetchEntry, { type: "object" }>,
  prior: FetchPrior | undefined,
  order: GroupOrder,
) {
  let flags = 0;
  let groupDelta: varint | undefined;
  let objectDelta: varint | undefined;
  const nextObjectId =
    prior === undefined ? undefined : BigInt(prior.objectId) + 1n;
  if (prior === undefined) {
    flags |= FetchFlag.GroupIdDelta | FetchFlag.ObjectIdDelta;
    groupDelta = e.groupId;
    objectDelta = e.objectId;
  } else if (BigInt(prior.groupId) !== BigInt(e.groupId)) {
    flags |= FetchFlag.GroupIdDelta;
    groupDelta = normalize(groupDistance(prior.groupId, e.groupId, order) - 1n);
    if (BigInt(e.objectId) !== nextObjectId) {
      flags |= FetchFlag.ObjectIdDelta;
      objectDelta = e.objectId;
    }
  } else if (BigInt(e.objectId) !== nextObjectId) {
    const d = BigInt(e.objectId) - BigInt(prior.objectId) - 2n;
    if (d < 0n) {
      throw new Error("fetch objects in a group are out of order");
    }
    flags |= FetchFlag.ObjectIdDelta;
    objectDelta = normalize(d);
  }
  let subgroupField: varint | undefined;
  if (e.subgroupId === undefined) {
    flags |= FetchFlag.Datagram;
  } else if (BigInt(e.subgroupId) === 0n) {
    flags |= SubgroupMode.Zero;
  } else if (
    prior?.subgroupId !== undefined &&
    BigInt(e.subgroupId) === BigInt(prior.subgroupId)
  ) {
    flags |= SubgroupMode.Prior;
  } else if (
    prior?.subgroupId !== undefined &&
    BigInt(e.subgroupId) === BigInt(prior.subgroupId) + 1n
  ) {
    flags |= SubgroupMode.PriorPlusOne;
  } else {
    flags |= SubgroupMode.Present;
    subgroupField = e.subgroupId;
  }
  if (e.publisherPriority !== prior?.publisherPriority) {
    flags |= FetchFlag.Priority;
  }
  if (e.properties.length > 0) {
    flags |= FetchFlag.Properties;
  }
  w.writeVi64(flags);
  if (groupDelta !== undefined) w.writeVi64(groupDelta);
  if (subgroupField !== undefined) w.writeVi64(subgroupField);
  if (objectDelta !== undefined) w.writeVi64(objectDelta);
  if (flags & FetchFlag.Priority) w.writeUint8(e.publisherPriority);
  if (flags & FetchFlag.Properties) writeProperties(w, e.properties);
  w.writeLengthPrefixedBytes(e.payload);
}

// Writes one entry of a fetch stream with the shortest encoding.
export function writeFetchEntry(
  w: Writer,
  e: FetchEntry,
  prior: FetchPrior | undefined,
  order: GroupOrder,
) {
  switch (e.type) {
    case "object":
      writeObject(w, e, prior, order);
      return;
    case "end-of-range":
      writeEndOfRange(w, e, prior, order);
      return;
    case "end-of-group":
      w.writeVi64(END_OF_GROUP);
      return;
    case "end-of-track":
      w.writeVi64(END_OF_TRACK);
      return;
  }
}
