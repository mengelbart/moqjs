import { checkFieldLength } from "./buffer";
import type { Reader, Writer } from "./buffer";
import { SessionErrorCode, WireError } from "./errors";
import { compareVi64 } from "./vi64";
import type { varint } from "./vi64";

export const MAX_REASON_PHRASE_LENGTH = 1024;
export const MAX_TRACK_NAMESPACE_FIELDS = 32;
export const MAX_FULL_TRACK_NAME_LENGTH = 4096;

// Location (§8.2).
export interface Location {
  group: varint;
  object: varint;
}

export function readLocation(r: Reader): Location {
  const group = r.readVi64();
  return { group, object: r.readVi64() };
}

export function writeLocation(w: Writer, l: Location) {
  w.writeVi64(l.group);
  w.writeVi64(l.object);
}

export function compareLocation(a: Location, b: Location): number {
  return compareVi64(a.group, b.group) || compareVi64(a.object, b.object);
}

// Reason Phrase (§8.5), decoded as UTF-8 with replacement characters.
export function readReasonPhrase(r: Reader): string {
  const bytes = r.readLengthPrefixedBytes(
    MAX_REASON_PHRASE_LENGTH,
    "reason phrase",
  );
  return new TextDecoder().decode(bytes);
}

export function writeReasonPhrase(w: Writer, reason: string) {
  const bytes = new TextEncoder().encode(reason);
  if (bytes.byteLength > MAX_REASON_PHRASE_LENGTH) {
    throw new Error(`reason phrase length ${bytes.byteLength} too large`);
  }
  w.writeLengthPrefixedBytes(bytes);
}

// Track Namespace (§8.7): a tuple of non-empty byte fields.
export type TrackNamespace = Uint8Array[];

export function trackNamespaceLength(ns: TrackNamespace): number {
  return ns.reduce((n, f) => n + f.byteLength, 0);
}

export function readTrackNamespace(r: Reader): TrackNamespace {
  const count = r.readVi64();
  if (count > MAX_TRACK_NAMESPACE_FIELDS) {
    throw new WireError(
      SessionErrorCode.InvalidTrackNamespace,
      `track namespace has ${count} fields, limit is ${MAX_TRACK_NAMESPACE_FIELDS}`,
    );
  }
  const ns: TrackNamespace = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    const length = r.readVi64();
    if (length === 0) {
      throw new WireError(
        SessionErrorCode.InvalidTrackNamespace,
        "empty track namespace field",
      );
    }
    total += checkFieldLength(
      length,
      MAX_FULL_TRACK_NAME_LENGTH - total,
      "track namespace",
    );
    ns.push(r.readBytes(Number(length)));
  }
  return ns;
}

function validateTrackNamespace(ns: TrackNamespace) {
  if (ns.length > MAX_TRACK_NAMESPACE_FIELDS) {
    throw new Error(`track namespace has ${ns.length} fields`);
  }
  if (ns.some((f) => f.byteLength === 0)) {
    throw new Error("empty track namespace field");
  }
}

export function writeTrackNamespace(w: Writer, ns: TrackNamespace) {
  validateTrackNamespace(ns);
  if (trackNamespaceLength(ns) > MAX_FULL_TRACK_NAME_LENGTH) {
    throw new Error("track namespace too long");
  }
  w.writeVi64(ns.length);
  for (const f of ns) {
    w.writeLengthPrefixedBytes(f);
  }
}

// Full Track Name: a Track Namespace followed by a length-prefixed Track Name.
export interface FullTrackName {
  namespace: TrackNamespace;
  name: Uint8Array;
}

export function readFullTrackName(r: Reader): FullTrackName {
  const namespace = readTrackNamespace(r);
  const name = r.readLengthPrefixedBytes(
    MAX_FULL_TRACK_NAME_LENGTH - trackNamespaceLength(namespace),
    "full track name",
  );
  return { namespace, name };
}

export function writeFullTrackName(w: Writer, t: FullTrackName) {
  if (
    trackNamespaceLength(t.namespace) + t.name.byteLength >
    MAX_FULL_TRACK_NAME_LENGTH
  ) {
    throw new Error("full track name too long");
  }
  writeTrackNamespace(w, t.namespace);
  w.writeLengthPrefixedBytes(t.name);
}
