import { Reader, TruncatedError, Writer, checkFieldLength } from "./buffer";
import { SessionErrorCode, WireError } from "./errors";
import { readKeyValuePairs, writeKeyValuePairs } from "./key_value";
import type { KeyValuePair } from "./key_value";
import { addVi64, subVi64 } from "./vi64";
import type { varint } from "./vi64";
import { isSubgroupHeaderType } from "./streams";

// Local limits on object fields, the draft sets none.
export const MAX_OBJECT_PAYLOAD_LENGTH = 16 * 1024 * 1024;
export const MAX_OBJECT_PROPERTIES_LENGTH = 1024 * 1024;

export const DEFAULT_PUBLISHER_PRIORITY = 128;

// Track Property types (§16.6).
export const TrackPropertyType = {
  ObjectDeliveryTimeout: 0x02,
  SubgroupDeliveryTimeout: 0x06,
  DefaultPublisherPriority: 0x0e,
  DefaultPublisherGroupOrder: 0x22,
} as const;

// Object Status values (§11.1.1).
export const ObjectStatusCode = {
  Normal: 0x0,
  EndOfGroup: 0x3,
  EndOfTrack: 0x4,
} as const;

export type ObjectStatusCode =
  (typeof ObjectStatusCode)[keyof typeof ObjectStatusCode];

// SUBGROUP_HEADER Type Flags (§11.3.1).
export const SubgroupFlag = {
  Properties: 0x01,
  SubgroupIdMode: 0x06,
  EndOfGroup: 0x08,
  Marker: 0x10,
  DefaultPriority: 0x20,
  FirstObject: 0x40,
} as const;

export const SubgroupIdMode = {
  Zero: 0,
  FirstObjectId: 1,
  Present: 2,
} as const;

export type SubgroupIdMode =
  (typeof SubgroupIdMode)[keyof typeof SubgroupIdMode];

// OBJECT_DATAGRAM Type Flags (§11.2.1).
export const DatagramFlag = {
  Properties: 0x01,
  EndOfGroup: 0x02,
  ZeroObjectId: 0x04,
  DefaultPriority: 0x08,
  Status: 0x20,
} as const;

const DATAGRAM_FLAGS = 0x2f;

export const PADDING_DATAGRAM_TYPE = 0x132b3e29;

export interface SubgroupHeader {
  trackAlias: varint;
  groupId: varint;
  subgroupIdMode: SubgroupIdMode;
  // Present only in SubgroupIdMode.Present.
  subgroupId?: varint;
  // Absent when the track's default priority applies.
  publisherPriority?: number;
  hasProperties: boolean;
  endOfGroup: boolean;
  firstObject: boolean;
}

export interface WireObject {
  objectId: varint;
  properties: KeyValuePair[];
  status: ObjectStatusCode;
  payload: Uint8Array;
}

export interface ObjectDatagram extends WireObject {
  trackAlias: varint;
  groupId: varint;
  // Absent when the track's default priority applies.
  publisherPriority?: number;
  endOfGroup: boolean;
}

function invalidHeader(message: string): WireError {
  return new WireError(SessionErrorCode.InvalidStreamHeader, message);
}

function malformed(message: string, cause?: unknown): WireError {
  return new WireError(SessionErrorCode.MalformedObject, message, { cause });
}

function readStatus(r: Reader): ObjectStatusCode {
  const status = r.readVi64();
  if (
    status !== ObjectStatusCode.Normal &&
    status !== ObjectStatusCode.EndOfGroup &&
    status !== ObjectStatusCode.EndOfTrack
  ) {
    throw new WireError(
      SessionErrorCode.InvalidObjectStatus,
      `invalid object status ${status}`,
    );
  }
  return status;
}

// Reads Object Properties (§11.1.2).
export function readProperties(r: Reader): KeyValuePair[] {
  const bytes = r.readLengthPrefixedBytes(
    MAX_OBJECT_PROPERTIES_LENGTH,
    "object properties",
  );
  try {
    return readKeyValuePairs(new Reader(bytes));
  } catch (e) {
    if (e instanceof TruncatedError) {
      throw malformed("object properties are truncated", e);
    }
    throw e;
  }
}

export function writeProperties(w: Writer, properties: KeyValuePair[]) {
  const inner = new Writer();
  writeKeyValuePairs(inner, properties);
  w.writeLengthPrefixedBytes(inner.finish());
}

function checkPropertiesStatus(o: WireObject) {
  if (o.properties.length > 0 && o.status !== ObjectStatusCode.Normal) {
    throw new WireError(
      SessionErrorCode.InvalidObjectStatus,
      `object with status ${o.status} has properties`,
    );
  }
}

// Validates SUBGROUP_HEADER Type Flags and returns them as a number.
function subgroupFlags(type: varint): number {
  if (!isSubgroupHeaderType(type)) {
    throw invalidHeader(`invalid subgroup header type ${type}`);
  }
  const flags = Number(type);
  if ((flags & SubgroupFlag.SubgroupIdMode) >> 1 === 3) {
    throw invalidHeader(`reserved subgroup ID mode in type ${flags}`);
  }
  return flags;
}

// Reads the SUBGROUP_HEADER fields after its Type Flags.
export function readSubgroupHeader(r: Reader, type: varint): SubgroupHeader {
  const flags = subgroupFlags(type);
  const subgroupIdMode = ((flags & SubgroupFlag.SubgroupIdMode) >>
    1) as SubgroupIdMode;
  const h: SubgroupHeader = {
    trackAlias: r.readVi64(),
    groupId: r.readVi64(),
    subgroupIdMode,
    hasProperties: (flags & SubgroupFlag.Properties) !== 0,
    endOfGroup: (flags & SubgroupFlag.EndOfGroup) !== 0,
    firstObject: (flags & SubgroupFlag.FirstObject) !== 0,
  };
  if (subgroupIdMode === SubgroupIdMode.Present) {
    h.subgroupId = r.readVi64();
  }
  if ((flags & SubgroupFlag.DefaultPriority) === 0) {
    h.publisherPriority = r.readUint8();
  }
  return h;
}

// Writes a SUBGROUP_HEADER including its Type Flags.
export function writeSubgroupHeader(w: Writer, h: SubgroupHeader) {
  if (
    (h.subgroupIdMode === SubgroupIdMode.Present) !==
    (h.subgroupId !== undefined)
  ) {
    throw new Error(
      "subgroup ID must be set exactly in SubgroupIdMode.Present",
    );
  }
  let flags = SubgroupFlag.Marker | (h.subgroupIdMode << 1);
  if (h.hasProperties) flags |= SubgroupFlag.Properties;
  if (h.endOfGroup) flags |= SubgroupFlag.EndOfGroup;
  if (h.publisherPriority === undefined) flags |= SubgroupFlag.DefaultPriority;
  if (h.firstObject) flags |= SubgroupFlag.FirstObject;
  w.writeVi64(flags);
  w.writeVi64(h.trackAlias);
  w.writeVi64(h.groupId);
  if (h.subgroupId !== undefined) {
    w.writeVi64(h.subgroupId);
  }
  if (h.publisherPriority !== undefined) {
    w.writeUint8(h.publisherPriority);
  }
}

// Reads one object of a subgroup stream (§11.3.1). prevObjectId is the
// Object ID of the previous object on the stream, if any.
export function readSubgroupObject(
  r: Reader,
  hasProperties: boolean,
  prevObjectId?: varint,
): WireObject {
  const delta = r.readVi64();
  const objectId =
    prevObjectId === undefined
      ? delta
      : addVi64(BigInt(prevObjectId) + 1n, delta);
  if (objectId === undefined) {
    throw new WireError(
      SessionErrorCode.DeltaEncodingOverflow,
      "object ID delta overflows 2^64-1",
    );
  }
  const properties = hasProperties ? readProperties(r) : [];
  const length = checkFieldLength(
    r.readVi64(),
    MAX_OBJECT_PAYLOAD_LENGTH,
    "object payload",
  );
  const o: WireObject =
    length === 0
      ? {
          objectId,
          properties,
          status: readStatus(r),
          payload: new Uint8Array(),
        }
      : {
          objectId,
          properties,
          status: ObjectStatusCode.Normal,
          payload: r.readBytes(length),
        };
  checkPropertiesStatus(o);
  return o;
}

// Writes one object of a subgroup stream.
export function writeSubgroupObject(
  w: Writer,
  o: WireObject,
  hasProperties: boolean,
  prevObjectId?: varint,
) {
  if (o.payload.byteLength > 0 && o.status !== ObjectStatusCode.Normal) {
    throw new Error(`object with status ${o.status} must not have a payload`);
  }
  if (!hasProperties && o.properties.length > 0) {
    throw new Error("subgroup has no properties field");
  }
  w.writeVi64(
    prevObjectId === undefined
      ? o.objectId
      : subVi64(subVi64(o.objectId, prevObjectId), 1),
  );
  if (hasProperties) {
    writeProperties(w, o.properties);
  }
  w.writeVi64(o.payload.byteLength);
  if (o.payload.byteLength === 0) {
    w.writeVi64(o.status);
  } else {
    w.writeBytes(o.payload);
  }
}

// Validates OBJECT_DATAGRAM Type Flags and returns them as a number.
function datagramFlags(type: varint): number {
  if (
    typeof type !== "number" ||
    type >= 0x80 ||
    (type & ~DATAGRAM_FLAGS) !== 0
  ) {
    throw invalidHeader(`invalid datagram type ${type}`);
  }
  if (
    (type & DatagramFlag.Status) !== 0 &&
    (type & DatagramFlag.EndOfGroup) !== 0
  ) {
    throw invalidHeader(`datagram type ${type} has STATUS and END_OF_GROUP`);
  }
  return type;
}

function readDatagram(r: Reader): ObjectDatagram | null {
  const type = r.readVi64();
  if (type === PADDING_DATAGRAM_TYPE) {
    return null;
  }
  const flags = datagramFlags(type);
  const trackAlias = r.readVi64();
  const groupId = r.readVi64();
  const objectId = flags & DatagramFlag.ZeroObjectId ? 0 : r.readVi64();
  const publisherPriority =
    flags & DatagramFlag.DefaultPriority ? undefined : r.readUint8();
  let properties: KeyValuePair[] = [];
  if (flags & DatagramFlag.Properties) {
    properties = readProperties(r);
    if (properties.length === 0) {
      throw malformed("datagram has an empty properties field");
    }
  }
  const status =
    flags & DatagramFlag.Status ? readStatus(r) : ObjectStatusCode.Normal;
  let payload = new Uint8Array();
  if (flags & DatagramFlag.Status) {
    if (r.remaining > 0) {
      throw malformed("datagram with status has a payload");
    }
  } else {
    payload = r.readBytes(
      checkFieldLength(
        r.remaining,
        MAX_OBJECT_PAYLOAD_LENGTH,
        "object payload",
      ),
    );
  }
  const d: ObjectDatagram = {
    trackAlias,
    groupId,
    objectId,
    properties,
    status,
    payload,
    endOfGroup: (flags & DatagramFlag.EndOfGroup) !== 0,
  };
  if (publisherPriority !== undefined) {
    d.publisherPriority = publisherPriority;
  }
  checkPropertiesStatus(d);
  return d;
}

// Parses a datagram (§11.2.1, §11.5.2). Returns null for padding.
export function parseDatagram(bytes: Uint8Array): ObjectDatagram | null {
  try {
    return readDatagram(new Reader(bytes));
  } catch (e) {
    if (e instanceof TruncatedError) {
      throw malformed("datagram is truncated", e);
    }
    throw e;
  }
}

export function encodeObjectDatagram(d: ObjectDatagram): Uint8Array {
  if (d.payload.byteLength > 0 && d.status !== ObjectStatusCode.Normal) {
    throw new Error(`object with status ${d.status} must not have a payload`);
  }
  const withStatus = d.status !== ObjectStatusCode.Normal;
  if (withStatus && d.endOfGroup) {
    throw new Error("datagram with status cannot set END_OF_GROUP");
  }
  let flags = 0;
  if (d.properties.length > 0) flags |= DatagramFlag.Properties;
  if (d.endOfGroup) flags |= DatagramFlag.EndOfGroup;
  if (d.objectId === 0) flags |= DatagramFlag.ZeroObjectId;
  if (d.publisherPriority === undefined) flags |= DatagramFlag.DefaultPriority;
  if (withStatus) flags |= DatagramFlag.Status;
  const w = new Writer();
  w.writeVi64(flags);
  w.writeVi64(d.trackAlias);
  w.writeVi64(d.groupId);
  if (d.objectId !== 0) {
    w.writeVi64(d.objectId);
  }
  if (d.publisherPriority !== undefined) {
    w.writeUint8(d.publisherPriority);
  }
  if (d.properties.length > 0) {
    writeProperties(w, d.properties);
  }
  if (withStatus) {
    w.writeVi64(d.status);
  } else {
    w.writeBytes(d.payload);
  }
  return w.finish().slice();
}

// DEFAULT_PUBLISHER_PRIORITY Track Property (§10.4), 128 if absent.
export function defaultPublisherPriority(properties: KeyValuePair[]): number {
  const p = properties.find(
    (kv) => kv.type === TrackPropertyType.DefaultPublisherPriority,
  );
  if (p === undefined) {
    return DEFAULT_PUBLISHER_PRIORITY;
  }
  if (p.value instanceof Uint8Array || p.value > 255) {
    throw new WireError(
      SessionErrorCode.MalformedKeyValue,
      `default publisher priority ${String(p.value)} exceeds 255`,
    );
  }
  return Number(p.value);
}
