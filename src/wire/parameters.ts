import type { Reader, Writer } from "./buffer";
import { SessionErrorCode, WireError } from "./errors";
import {
  readLocation,
  readTrackNamespace,
  writeLocation,
  writeTrackNamespace,
} from "./primitives";
import type { Location, TrackNamespace } from "./primitives";
import { addVi64, compareVi64, subVi64 } from "./vi64";
import type { varint } from "./vi64";

// Message Parameter types (§16.7).
export const ParameterType = {
  ObjectDeliveryTimeout: 0x02,
  AuthorizationToken: 0x03,
  RendezvousTimeout: 0x04,
  SubgroupDeliveryTimeout: 0x06,
  Expires: 0x08,
  LargestObject: 0x09,
  FillTimeout: 0x0a,
  Paused: 0x11,
  SubscriberPriority: 0x20,
  LocationFilter: 0x21,
  GroupOrder: 0x22,
  FillParameters: 0x23,
  SubgroupFilter: 0x25,
  ObjectIdFilter: 0x26,
  PriorityFilter: 0x27,
  ObjectPropertyFilter: 0x28,
  TrackPropertyFilter: 0x29,
  NewGroupRequest: 0x32,
  TrackNamespacePrefix: 0x34,
  IncludeProperties: 0x35,
  SubscribeTracksId: 0x36,
} as const;

export type ParameterType = (typeof ParameterType)[keyof typeof ParameterType];

export const GroupOrder = {
  Ascending: 0x1,
  Descending: 0x2,
} as const;

export type GroupOrder = (typeof GroupOrder)[keyof typeof GroupOrder];

export const LocationFilterType = {
  None: 0x0,
  RelativeStart: 0x1,
  AbsoluteStart: 0x2,
  AbsoluteStartGroupEnd: 0x3,
  AbsoluteRange: 0x4,
  NextObject: 0x5,
} as const;

// Location Filter (§9.19.9). End groups are absolute, not deltas.
export type LocationFilter =
  | { type: typeof LocationFilterType.None }
  | { type: typeof LocationFilterType.RelativeStart; startGroup: varint }
  | { type: typeof LocationFilterType.AbsoluteStart; start: Location }
  | {
      type: typeof LocationFilterType.AbsoluteStartGroupEnd;
      start: Location;
      endGroup: varint;
    }
  | {
      type: typeof LocationFilterType.AbsoluteRange;
      start: Location;
      end: Location;
    }
  | { type: typeof LocationFilterType.NextObject };

// Decoded Message Parameters. Range filters are kept as their raw value bytes.
export interface MessageParameters {
  objectDeliveryTimeout?: varint;
  authorizationTokens?: Uint8Array[];
  rendezvousTimeout?: varint;
  subgroupDeliveryTimeout?: varint;
  expires?: varint;
  largestObject?: Location;
  fillTimeout?: varint;
  paused?: boolean;
  subscriberPriority?: number;
  locationFilter?: LocationFilter;
  groupOrder?: GroupOrder;
  fillParameters?: MessageParameters;
  subgroupFilter?: Uint8Array;
  objectIdFilter?: Uint8Array;
  priorityFilter?: Uint8Array;
  objectPropertyFilter?: Uint8Array;
  trackPropertyFilter?: Uint8Array;
  newGroupRequest?: varint;
  trackNamespacePrefix?: TrackNamespace;
  includeProperties?: boolean;
  subscribeTracksId?: varint;
}

// Parameters allowed inside FILL_PARAMETERS (§9.19.15).
export const FILL_PARAMETER_TYPES: ReadonlySet<ParameterType> = new Set([
  ParameterType.FillTimeout,
  ParameterType.SubscriberPriority,
  ParameterType.LocationFilter,
  ParameterType.GroupOrder,
  ParameterType.SubgroupFilter,
  ParameterType.ObjectIdFilter,
  ParameterType.PriorityFilter,
  ParameterType.ObjectPropertyFilter,
]);

function invalid(message: string): WireError {
  return new WireError(SessionErrorCode.InvalidParameter, message);
}

function readBool(r: Reader, what: string): boolean {
  const v = r.readUint8();
  if (v > 1) {
    throw invalid(`invalid ${what} value ${v}`);
  }
  return v === 1;
}

function readGroupOrder(r: Reader): GroupOrder {
  const v = r.readUint8();
  if (v !== GroupOrder.Ascending && v !== GroupOrder.Descending) {
    throw invalid(`invalid group order ${v}`);
  }
  return v;
}

function readBytes(r: Reader): Uint8Array {
  return r.readLengthPrefixedBytes(r.remaining, "parameter");
}

export function readLocationFilter(r: Reader): LocationFilter {
  const type = r.readVi64();
  switch (type) {
    case LocationFilterType.None:
      return { type: LocationFilterType.None };
    case LocationFilterType.NextObject:
      return { type: LocationFilterType.NextObject };
    case LocationFilterType.RelativeStart:
      return { type, startGroup: r.readVi64() };
    case LocationFilterType.AbsoluteStart:
      return { type, start: readLocation(r) };
    case LocationFilterType.AbsoluteStartGroupEnd:
    case LocationFilterType.AbsoluteRange: {
      const start = readLocation(r);
      const endGroup = addVi64(start.group, r.readVi64());
      if (endGroup === undefined) {
        throw new WireError(
          SessionErrorCode.DeltaEncodingOverflow,
          "location filter end group overflows 2^64-1",
        );
      }
      if (type === LocationFilterType.AbsoluteStartGroupEnd) {
        return { type, start, endGroup };
      }
      return { type, start, end: { group: endGroup, object: r.readVi64() } };
    }
    default:
      throw invalid(`invalid location filter type ${type}`);
  }
}

function writeEndGroupDelta(w: Writer, start: Location, endGroup: varint) {
  if (compareVi64(endGroup, start.group) < 0) {
    throw new Error("location filter end group is before start group");
  }
  w.writeVi64(subVi64(endGroup, start.group));
}

export function writeLocationFilter(w: Writer, f: LocationFilter) {
  w.writeVi64(f.type);
  switch (f.type) {
    case LocationFilterType.None:
    case LocationFilterType.NextObject:
      return;
    case LocationFilterType.RelativeStart:
      w.writeVi64(f.startGroup);
      return;
    case LocationFilterType.AbsoluteStart:
      writeLocation(w, f.start);
      return;
    case LocationFilterType.AbsoluteStartGroupEnd:
      writeLocation(w, f.start);
      writeEndGroupDelta(w, f.start, f.endGroup);
      return;
    case LocationFilterType.AbsoluteRange:
      writeLocation(w, f.start);
      writeEndGroupDelta(w, f.start, f.end.group);
      w.writeVi64(f.end.object);
      return;
  }
}

interface Codec<T> {
  read(r: Reader): T;
  write(w: Writer, v: T): void;
}

const vi64: Codec<varint> = {
  read: (r) => r.readVi64(),
  write: (w, v) => w.writeVi64(v),
};

const uint8: Codec<number> = {
  read: (r) => r.readUint8(),
  write: (w, v) => w.writeUint8(v),
};

const bytes: Codec<Uint8Array> = {
  read: readBytes,
  write: (w, v) => w.writeLengthPrefixedBytes(v),
};

function bool(what: string): Codec<boolean> {
  return {
    read: (r) => readBool(r, what),
    write: (w, v) => w.writeUint8(v ? 1 : 0),
  };
}

type Entry = {
  [K in keyof MessageParameters]-?: {
    type: ParameterType;
    key: K;
    codec: Codec<NonNullable<MessageParameters[K]>>;
  };
}[keyof MessageParameters];

const fillParameters: Codec<MessageParameters> = {
  read: (r) => readMessageParameters(r, FILL_PARAMETER_TYPES),
  write: (w, v) => writeMessageParameters(w, v),
};

const tokens: Codec<Uint8Array[]> = {
  read: (r) => [readBytes(r)],
  write: (w, v) => {
    for (const t of v) {
      w.writeLengthPrefixedBytes(t);
    }
  },
};

// Sorted by type, AUTHORIZATION_TOKEN may repeat.
const ENTRIES: Entry[] = [
  { type: 0x02, key: "objectDeliveryTimeout", codec: vi64 },
  { type: 0x03, key: "authorizationTokens", codec: tokens },
  { type: 0x04, key: "rendezvousTimeout", codec: vi64 },
  { type: 0x06, key: "subgroupDeliveryTimeout", codec: vi64 },
  { type: 0x08, key: "expires", codec: vi64 },
  {
    type: 0x09,
    key: "largestObject",
    codec: { read: readLocation, write: writeLocation },
  },
  { type: 0x0a, key: "fillTimeout", codec: vi64 },
  { type: 0x11, key: "paused", codec: bool("paused") },
  { type: 0x20, key: "subscriberPriority", codec: uint8 },
  {
    type: 0x21,
    key: "locationFilter",
    codec: { read: readLocationFilter, write: writeLocationFilter },
  },
  {
    type: 0x22,
    key: "groupOrder",
    codec: { read: readGroupOrder, write: (w, v) => w.writeUint8(v) },
  },
  { type: 0x23, key: "fillParameters", codec: fillParameters },
  { type: 0x25, key: "subgroupFilter", codec: bytes },
  { type: 0x26, key: "objectIdFilter", codec: bytes },
  { type: 0x27, key: "priorityFilter", codec: bytes },
  { type: 0x28, key: "objectPropertyFilter", codec: bytes },
  { type: 0x29, key: "trackPropertyFilter", codec: bytes },
  { type: 0x32, key: "newGroupRequest", codec: vi64 },
  {
    type: 0x34,
    key: "trackNamespacePrefix",
    codec: { read: readTrackNamespace, write: writeTrackNamespace },
  },
  { type: 0x35, key: "includeProperties", codec: bool("include properties") },
  { type: 0x36, key: "subscribeTracksId", codec: vi64 },
];

const BY_TYPE = new Map<varint, Entry>(ENTRIES.map((e) => [e.type, e]));

// Reads a count followed by that many parameters. If allowed is given, any
// other type is an INVALID_PARAMETER error.
export function readMessageParameters(
  r: Reader,
  allowed?: ReadonlySet<ParameterType>,
): MessageParameters {
  const count = r.readVi64();
  const params: MessageParameters = {};
  const out = params as Record<string, unknown>;
  let type: varint = 0;
  for (let i = 0; i < count; i++) {
    const next = addVi64(type, r.readVi64());
    if (next === undefined) {
      throw new WireError(
        SessionErrorCode.DeltaEncodingOverflow,
        "parameter type delta overflows 2^64-1",
      );
    }
    type = next;
    const entry = BY_TYPE.get(type);
    if (entry === undefined) {
      throw invalid(`unknown parameter type ${type}`);
    }
    if (allowed !== undefined && !allowed.has(entry.type)) {
      throw invalid(`parameter type ${type} not allowed here`);
    }
    const value = entry.codec.read(r);
    const prev = out[entry.key];
    if (prev === undefined) {
      out[entry.key] = value;
    } else if (entry.type === ParameterType.AuthorizationToken) {
      (prev as Uint8Array[]).push(...(value as Uint8Array[]));
    } else {
      throw invalid(`duplicate parameter type ${type}`);
    }
  }
  return params;
}

// Writes the count and the present parameters in ascending type order.
export function writeMessageParameters(w: Writer, params: MessageParameters) {
  const values = params as Record<string, unknown>;
  const items: [Entry, unknown][] = [];
  for (const e of ENTRIES) {
    const v = values[e.key];
    if (v === undefined) {
      continue;
    }
    if (e.type === ParameterType.AuthorizationToken) {
      for (const t of v as Uint8Array[]) {
        items.push([e, [t]]);
      }
    } else {
      items.push([e, v]);
    }
  }
  w.writeVi64(items.length);
  let prev = 0;
  for (const [e, v] of items) {
    w.writeVi64(e.type - prev);
    prev = e.type;
    (e.codec as Codec<unknown>).write(w, v);
  }
}
