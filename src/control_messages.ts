import { MAX_PARAMETER_VALUE_LENGTH } from "./buffer";
import type { BufferReader, BufferWriter } from "./buffer";
import { MessageType } from "./message_type";
import type { varint } from "./varint";

export enum FilterType {
  LatestGroup = 0x01,
  LatestObject = 0x02,
  AbsoluteStart = 0x03,
  AbsoluteRange = 0x04,
}

export interface Parameter {
  type: varint;
  value: Uint8Array;
}

export interface Subscribe {
  type: MessageType.Subscribe;
  subscribeId: varint;
  trackAlias: varint;
  trackNamespace: string;
  trackName: string;
  subscriberPriority: number;
  groupOrder: number;
  filterType: varint;
  startGroup?: varint;
  startObject?: varint;
  endGroup?: varint;
  endObject?: varint;
  subscribeParameters: Parameter[];
}

export interface SubscribeUpdate {
  type: MessageType.SubscribeUpdate;
  subscribeId: varint;
  startGroup: varint;
  startObject: varint;
  endGroup: varint;
  endObject: varint;
  subscriberPriority: number;
  subscribeParameters: Parameter[];
}

export interface SubscribeOk {
  type: MessageType.SubscribeOk;
  subscribeId: varint;
  expires: varint;
  groupOrder: number;
  contentExists: boolean;
  finalGroup?: varint;
  finalObject?: varint;
}

export interface SubscribeError {
  type: MessageType.SubscribeError;
  subscribeId: varint;
  errorCode: varint;
  reasonPhrase: string;
  trackAlias: varint;
}

export interface Unsubscribe {
  type: MessageType.Unsubscribe;
  subscribeId: varint;
}

export interface SubscribeDone {
  type: MessageType.SubscribeDone;
  subscribeId: varint;
  statusCode: varint;
  reasonPhrase: string;
  contentExists: boolean;
  finalGroup?: varint;
  finalObject?: varint;
}

export interface Announce {
  type: MessageType.Announce;
  trackNamespace: string;
  parameters: Parameter[];
}

export interface AnnounceOk {
  type: MessageType.AnnounceOk;
  trackNamespace: string;
}

export interface AnnounceError {
  type: MessageType.AnnounceError;
  trackNamespace: string;
  errorCode: varint;
  reasonPhrase: string;
}

export interface Unannounce {
  type: MessageType.Unannounce;
  trackNamespace: string;
}

export interface AnnounceCancel {
  type: MessageType.AnnounceCancel;
  trackNamespace: string;
}

export interface GoAway {
  type: MessageType.GoAway;
  newSessionURI: string;
}

export interface ClientSetup {
  type: MessageType.ClientSetup;
  versions: varint[];
  parameters: Parameter[];
}

export interface ServerSetup {
  type: MessageType.ServerSetup;
  selectedVersion: varint;
  parameters: Parameter[];
}

export type ControlMessage =
  | Subscribe
  | SubscribeUpdate
  | SubscribeOk
  | SubscribeError
  | Unsubscribe
  | SubscribeDone
  | Announce
  | AnnounceOk
  | AnnounceError
  | Unannounce
  | AnnounceCancel
  | GoAway
  | ClientSetup
  | ServerSetup;

// Encoders and decoders below handle the message body after the type field.

export function encodeParameters(w: BufferWriter, ps: Parameter[]) {
  w.writeVarint(ps.length);
  for (const p of ps) {
    w.writeVarint(p.type);
    w.writeLengthPrefixedBytes(p.value);
  }
}

export function decodeParameters(r: BufferReader): Parameter[] {
  const num = r.readVarint();
  const ps: Parameter[] = [];
  for (let i = 0; i < num; i++) {
    ps.push({
      type: r.readVarint(),
      value: r.readLengthPrefixedBytes(
        MAX_PARAMETER_VALUE_LENGTH,
        "parameter value",
      ),
    });
  }
  return ps;
}

function hasStart(filterType: varint): boolean {
  return (
    filterType === FilterType.AbsoluteStart ||
    filterType === FilterType.AbsoluteRange
  );
}

function hasEnd(filterType: varint): boolean {
  return filterType === FilterType.AbsoluteRange;
}

export function encodeSubscribe(w: BufferWriter, m: Subscribe) {
  w.writeVarint(m.subscribeId);
  w.writeVarint(m.trackAlias);
  w.writeString(m.trackNamespace);
  w.writeString(m.trackName);
  w.writeUint8(m.subscriberPriority);
  w.writeUint8(m.groupOrder);
  w.writeVarint(m.filterType);
  if (hasStart(m.filterType)) {
    w.writeVarint(m.startGroup ?? 0);
    w.writeVarint(m.startObject ?? 0);
  }
  if (hasEnd(m.filterType)) {
    w.writeVarint(m.endGroup ?? 0);
    w.writeVarint(m.endObject ?? 0);
  }
  encodeParameters(w, m.subscribeParameters);
}

export function decodeSubscribe(r: BufferReader): Subscribe {
  const subscribeId = r.readVarint();
  const trackAlias = r.readVarint();
  const trackNamespace = r.readString();
  const trackName = r.readString();
  const subscriberPriority = r.readUint8();
  const groupOrder = r.readUint8();
  const filterType = r.readVarint();
  let startGroup;
  let startObject;
  let endGroup;
  let endObject;
  if (hasStart(filterType)) {
    startGroup = r.readVarint();
    startObject = r.readVarint();
  }
  if (hasEnd(filterType)) {
    endGroup = r.readVarint();
    endObject = r.readVarint();
  }
  return {
    type: MessageType.Subscribe,
    subscribeId,
    trackAlias,
    trackNamespace,
    trackName,
    subscriberPriority,
    groupOrder,
    filterType,
    startGroup,
    startObject,
    endGroup,
    endObject,
    subscribeParameters: decodeParameters(r),
  };
}

export function encodeSubscribeUpdate(w: BufferWriter, m: SubscribeUpdate) {
  w.writeVarint(m.subscribeId);
  w.writeVarint(m.startGroup);
  w.writeVarint(m.startObject);
  w.writeVarint(m.endGroup);
  w.writeVarint(m.endObject);
  w.writeUint8(m.subscriberPriority);
  encodeParameters(w, m.subscribeParameters);
}

export function decodeSubscribeUpdate(r: BufferReader): SubscribeUpdate {
  return {
    type: MessageType.SubscribeUpdate,
    subscribeId: r.readVarint(),
    startGroup: r.readVarint(),
    startObject: r.readVarint(),
    endGroup: r.readVarint(),
    endObject: r.readVarint(),
    subscriberPriority: r.readUint8(),
    subscribeParameters: decodeParameters(r),
  };
}

export function encodeSubscribeOk(w: BufferWriter, m: SubscribeOk) {
  w.writeVarint(m.subscribeId);
  w.writeVarint(m.expires);
  w.writeUint8(m.groupOrder);
  w.writeVarint(m.contentExists ? 1 : 0);
  if (m.contentExists) {
    w.writeVarint(m.finalGroup ?? 0);
    w.writeVarint(m.finalObject ?? 0);
  }
}

export function decodeSubscribeOk(r: BufferReader): SubscribeOk {
  const subscribeId = r.readVarint();
  const expires = r.readVarint();
  const groupOrder = r.readUint8();
  const contentExists = r.readVarint() === 1;
  let finalGroup;
  let finalObject;
  if (contentExists) {
    finalGroup = r.readVarint();
    finalObject = r.readVarint();
  }
  return {
    type: MessageType.SubscribeOk,
    subscribeId,
    expires,
    groupOrder,
    contentExists,
    finalGroup,
    finalObject,
  };
}

export function encodeSubscribeError(w: BufferWriter, m: SubscribeError) {
  w.writeVarint(m.subscribeId);
  w.writeVarint(m.errorCode);
  w.writeString(m.reasonPhrase);
  w.writeVarint(m.trackAlias);
}

export function decodeSubscribeError(r: BufferReader): SubscribeError {
  return {
    type: MessageType.SubscribeError,
    subscribeId: r.readVarint(),
    errorCode: r.readVarint(),
    reasonPhrase: r.readString(),
    trackAlias: r.readVarint(),
  };
}

export function encodeUnsubscribe(w: BufferWriter, m: Unsubscribe) {
  w.writeVarint(m.subscribeId);
}

export function decodeUnsubscribe(r: BufferReader): Unsubscribe {
  return {
    type: MessageType.Unsubscribe,
    subscribeId: r.readVarint(),
  };
}

export function encodeSubscribeDone(w: BufferWriter, m: SubscribeDone) {
  w.writeVarint(m.subscribeId);
  w.writeVarint(m.statusCode);
  w.writeString(m.reasonPhrase);
  w.writeVarint(m.contentExists ? 1 : 0);
  if (m.contentExists) {
    w.writeVarint(m.finalGroup ?? 0);
    w.writeVarint(m.finalObject ?? 0);
  }
}

export function decodeSubscribeDone(r: BufferReader): SubscribeDone {
  const subscribeId = r.readVarint();
  const statusCode = r.readVarint();
  const reasonPhrase = r.readString();
  const contentExists = r.readVarint() === 1;
  let finalGroup;
  let finalObject;
  if (contentExists) {
    finalGroup = r.readVarint();
    finalObject = r.readVarint();
  }
  return {
    type: MessageType.SubscribeDone,
    subscribeId,
    statusCode,
    reasonPhrase,
    contentExists,
    finalGroup,
    finalObject,
  };
}

export function encodeAnnounce(w: BufferWriter, m: Announce) {
  w.writeString(m.trackNamespace);
  encodeParameters(w, m.parameters);
}

export function decodeAnnounce(r: BufferReader): Announce {
  return {
    type: MessageType.Announce,
    trackNamespace: r.readString(),
    parameters: decodeParameters(r),
  };
}

export function encodeAnnounceOk(w: BufferWriter, m: AnnounceOk) {
  w.writeString(m.trackNamespace);
}

export function decodeAnnounceOk(r: BufferReader): AnnounceOk {
  return {
    type: MessageType.AnnounceOk,
    trackNamespace: r.readString(),
  };
}

export function encodeAnnounceError(w: BufferWriter, m: AnnounceError) {
  w.writeString(m.trackNamespace);
  w.writeVarint(m.errorCode);
  w.writeString(m.reasonPhrase);
}

export function decodeAnnounceError(r: BufferReader): AnnounceError {
  return {
    type: MessageType.AnnounceError,
    trackNamespace: r.readString(),
    errorCode: r.readVarint(),
    reasonPhrase: r.readString(),
  };
}

export function encodeUnannounce(w: BufferWriter, m: Unannounce) {
  w.writeString(m.trackNamespace);
}

export function decodeUnannounce(r: BufferReader): Unannounce {
  return {
    type: MessageType.Unannounce,
    trackNamespace: r.readString(),
  };
}

export function encodeAnnounceCancel(w: BufferWriter, m: AnnounceCancel) {
  w.writeString(m.trackNamespace);
}

export function decodeAnnounceCancel(r: BufferReader): AnnounceCancel {
  return {
    type: MessageType.AnnounceCancel,
    trackNamespace: r.readString(),
  };
}

export function encodeGoAway(w: BufferWriter, m: GoAway) {
  w.writeString(m.newSessionURI);
}

export function decodeGoAway(r: BufferReader): GoAway {
  return {
    type: MessageType.GoAway,
    newSessionURI: r.readString(),
  };
}

export function encodeClientSetup(w: BufferWriter, m: ClientSetup) {
  w.writeVarint(m.versions.length);
  for (const v of m.versions) {
    w.writeVarint(v);
  }
  encodeParameters(w, m.parameters);
}

export function decodeClientSetup(r: BufferReader): ClientSetup {
  const num = r.readVarint();
  const versions: varint[] = [];
  for (let i = 0; i < num; i++) {
    versions.push(r.readVarint());
  }
  return {
    type: MessageType.ClientSetup,
    versions,
    parameters: decodeParameters(r),
  };
}

export function encodeServerSetup(w: BufferWriter, m: ServerSetup) {
  w.writeVarint(m.selectedVersion);
  encodeParameters(w, m.parameters);
}

export function decodeServerSetup(r: BufferReader): ServerSetup {
  return {
    type: MessageType.ServerSetup,
    selectedVersion: r.readVarint(),
    parameters: decodeParameters(r),
  };
}

// Encodes a control message including its type.
export function encodeControlMessage(w: BufferWriter, m: ControlMessage) {
  w.writeVarint(m.type);
  switch (m.type) {
    case MessageType.Subscribe:
      return encodeSubscribe(w, m);
    case MessageType.SubscribeUpdate:
      return encodeSubscribeUpdate(w, m);
    case MessageType.SubscribeOk:
      return encodeSubscribeOk(w, m);
    case MessageType.SubscribeError:
      return encodeSubscribeError(w, m);
    case MessageType.Unsubscribe:
      return encodeUnsubscribe(w, m);
    case MessageType.SubscribeDone:
      return encodeSubscribeDone(w, m);
    case MessageType.Announce:
      return encodeAnnounce(w, m);
    case MessageType.AnnounceOk:
      return encodeAnnounceOk(w, m);
    case MessageType.AnnounceError:
      return encodeAnnounceError(w, m);
    case MessageType.Unannounce:
      return encodeUnannounce(w, m);
    case MessageType.AnnounceCancel:
      return encodeAnnounceCancel(w, m);
    case MessageType.GoAway:
      return encodeGoAway(w, m);
    case MessageType.ClientSetup:
      return encodeClientSetup(w, m);
    case MessageType.ServerSetup:
      return encodeServerSetup(w, m);
  }
}

// Body decoders for the messages a client accepts on the control stream.
const controlMessageDecoders: ReadonlyMap<
  number,
  (r: BufferReader) => ControlMessage
> = new Map<number, (r: BufferReader) => ControlMessage>([
  [MessageType.Subscribe, decodeSubscribe],
  [MessageType.SubscribeUpdate, decodeSubscribeUpdate],
  [MessageType.SubscribeOk, decodeSubscribeOk],
  [MessageType.SubscribeError, decodeSubscribeError],
  [MessageType.Unsubscribe, decodeUnsubscribe],
  [MessageType.SubscribeDone, decodeSubscribeDone],
  [MessageType.Announce, decodeAnnounce],
  [MessageType.AnnounceOk, decodeAnnounceOk],
  [MessageType.AnnounceError, decodeAnnounceError],
  [MessageType.Unannounce, decodeUnannounce],
  [MessageType.AnnounceCancel, decodeAnnounceCancel],
  [MessageType.GoAway, decodeGoAway],
  [MessageType.ServerSetup, decodeServerSetup],
]);

// Decodes a control message including its type.
export function decodeControlMessage(r: BufferReader): ControlMessage {
  const mt = r.readVarint();
  const decode =
    typeof mt === "number" ? controlMessageDecoders.get(mt) : undefined;
  if (!decode) {
    throw new Error(`unexpected message type: ${mt}`);
  }
  return decode(r);
}
