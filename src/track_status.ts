import type { KeyValuePair } from "./wire/key_value";
import type { Location } from "./wire/primitives";
import type { varint } from "./wire/vi64";

export interface TrackStatusOptions {
  // Whether the publisher includes Track Properties, true if unset.
  includeProperties?: boolean;
  // Aborting rejects a pending request and cancels its request stream.
  signal?: AbortSignal;
}

// Track status from TRACK_STATUS_OK (§9.12).
export interface TrackStatus {
  // Largest Object in the track, absent if the publisher has no objects.
  largestObject?: Location;
  // Milliseconds after which a subscription would end, 0 if never.
  expires: varint;
  trackProperties: KeyValuePair[];
}
