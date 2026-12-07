import { MAX_OBJECT_PAYLOAD_LENGTH, checkLength } from "./buffer";
import type { BufferReader, BufferWriter } from "./buffer";
import { MessageType } from "./message_type";
import type { varint } from "./varint";

// An object with all header fields resolved, as delivered to a subscription.
export interface ObjectMsg {
  type:
    | MessageType.ObjectStream
    | MessageType.ObjectDatagram
    | MessageType.StreamHeaderTrack
    | MessageType.StreamHeaderGroup;
  subscribeId: varint;
  trackAlias: varint;
  groupId: varint;
  objectId: varint;
  publisherPriority: number;
  objectStatus: varint;
  objectPayload: Uint8Array;
}

// OBJECT_STREAM fields before the payload, which extends to the end of the stream.
export interface ObjectStreamHeader {
  type: MessageType.ObjectStream;
  subscribeId: varint;
  trackAlias: varint;
  groupId: varint;
  objectId: varint;
  publisherPriority: number;
  objectStatus: varint;
}

// OBJECT_DATAGRAM, the payload fills the rest of the datagram.
export interface ObjectDatagram {
  type: MessageType.ObjectDatagram;
  subscribeId: varint;
  trackAlias: varint;
  groupId: varint;
  objectId: varint;
  publisherPriority: number;
  objectStatus: varint;
  objectPayload: Uint8Array;
}

export interface StreamHeaderTrack {
  type: MessageType.StreamHeaderTrack;
  subscribeId: varint;
  trackAlias: varint;
  publisherPriority: number;
}

export interface StreamHeaderTrackObject {
  groupId: varint;
  objectId: varint;
  objectStatus?: varint;
  objectPayload: Uint8Array;
}

export interface StreamHeaderGroup {
  type: MessageType.StreamHeaderGroup;
  subscribeId: varint;
  trackAlias: varint;
  groupId: varint;
  publisherPriority: number;
}

export interface StreamHeaderGroupObject {
  objectId: varint;
  objectStatus?: varint;
  objectPayload: Uint8Array;
}

// Header encoders and decoders handle the fields after the type.

export function encodeObjectStreamHeader(
  w: BufferWriter,
  m: ObjectStreamHeader,
) {
  w.writeVarint(m.subscribeId);
  w.writeVarint(m.trackAlias);
  w.writeVarint(m.groupId);
  w.writeVarint(m.objectId);
  w.writeUint8(m.publisherPriority);
  w.writeVarint(m.objectStatus);
}

export function decodeObjectStreamHeader(r: BufferReader): ObjectStreamHeader {
  return {
    type: MessageType.ObjectStream,
    subscribeId: r.readVarint(),
    trackAlias: r.readVarint(),
    groupId: r.readVarint(),
    objectId: r.readVarint(),
    publisherPriority: r.readUint8(),
    objectStatus: r.readVarint(),
  };
}

export function encodeObjectDatagram(w: BufferWriter, m: ObjectDatagram) {
  w.writeVarint(m.subscribeId);
  w.writeVarint(m.trackAlias);
  w.writeVarint(m.groupId);
  w.writeVarint(m.objectId);
  w.writeUint8(m.publisherPriority);
  w.writeVarint(m.objectStatus);
  w.writeBytes(m.objectPayload);
}

export function decodeObjectDatagram(r: BufferReader): ObjectDatagram {
  const subscribeId = r.readVarint();
  const trackAlias = r.readVarint();
  const groupId = r.readVarint();
  const objectId = r.readVarint();
  const publisherPriority = r.readUint8();
  const objectStatus = r.readVarint();
  const length = checkLength(
    r.remaining,
    MAX_OBJECT_PAYLOAD_LENGTH,
    "object payload",
  );
  return {
    type: MessageType.ObjectDatagram,
    subscribeId,
    trackAlias,
    groupId,
    objectId,
    publisherPriority,
    objectStatus,
    objectPayload: r.readBytes(length),
  };
}

export function encodeStreamHeaderTrack(w: BufferWriter, m: StreamHeaderTrack) {
  w.writeVarint(m.subscribeId);
  w.writeVarint(m.trackAlias);
  w.writeUint8(m.publisherPriority);
}

export function decodeStreamHeaderTrack(r: BufferReader): StreamHeaderTrack {
  return {
    type: MessageType.StreamHeaderTrack,
    subscribeId: r.readVarint(),
    trackAlias: r.readVarint(),
    publisherPriority: r.readUint8(),
  };
}

export function encodeStreamHeaderGroup(w: BufferWriter, m: StreamHeaderGroup) {
  w.writeVarint(m.subscribeId);
  w.writeVarint(m.trackAlias);
  w.writeVarint(m.groupId);
  w.writeUint8(m.publisherPriority);
}

export function decodeStreamHeaderGroup(r: BufferReader): StreamHeaderGroup {
  return {
    type: MessageType.StreamHeaderGroup,
    subscribeId: r.readVarint(),
    trackAlias: r.readVarint(),
    groupId: r.readVarint(),
    publisherPriority: r.readUint8(),
  };
}

// Writes payload length, the status if the payload is empty, and the payload.
function encodeObjectPayload(
  w: BufferWriter,
  payload: Uint8Array,
  status: varint | undefined,
) {
  w.writeVarint(payload.byteLength);
  if (payload.byteLength === 0) {
    w.writeVarint(status ?? 0);
  } else {
    w.writeBytes(payload);
  }
}

function decodeObjectPayload(r: BufferReader): {
  objectStatus?: varint;
  objectPayload: Uint8Array;
} {
  const length = checkLength(
    r.readVarint(),
    MAX_OBJECT_PAYLOAD_LENGTH,
    "object payload",
  );
  let objectStatus;
  if (length === 0) {
    objectStatus = r.readVarint();
  }
  return { objectStatus, objectPayload: r.readBytes(length) };
}

export function encodeStreamHeaderTrackObject(
  w: BufferWriter,
  m: StreamHeaderTrackObject,
) {
  w.writeVarint(m.groupId);
  w.writeVarint(m.objectId);
  encodeObjectPayload(w, m.objectPayload, m.objectStatus);
}

export function decodeStreamHeaderTrackObject(
  r: BufferReader,
): StreamHeaderTrackObject {
  const groupId = r.readVarint();
  const objectId = r.readVarint();
  return { groupId, objectId, ...decodeObjectPayload(r) };
}

export function encodeStreamHeaderGroupObject(
  w: BufferWriter,
  m: StreamHeaderGroupObject,
) {
  w.writeVarint(m.objectId);
  encodeObjectPayload(w, m.objectPayload, m.objectStatus);
}

export function decodeStreamHeaderGroupObject(
  r: BufferReader,
): StreamHeaderGroupObject {
  const objectId = r.readVarint();
  return { objectId, ...decodeObjectPayload(r) };
}
