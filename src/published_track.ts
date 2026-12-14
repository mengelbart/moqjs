import { MoqError } from "./errors";
import type { Logger } from "./logger";
import type { RequestStream } from "./request_stream";
import { SubgroupSender, subgroupSendOrder } from "./subgroup_sender";
import { GroupOrder, ObjectStatus } from "./subscription";
import type { SendStream } from "./webtransport";
import type { KeyValuePair } from "./wire/key_value";
import {
  DEFAULT_PUBLISHER_PRIORITY,
  ObjectStatusCode,
  SubgroupIdMode,
  TrackPropertyType,
  encodeObjectDatagram,
} from "./wire/objects";
import type { SubgroupHeader, WireObject } from "./wire/objects";
import {
  GroupOrder as WireGroupOrder,
  LocationFilterType,
} from "./wire/parameters";
import type { LocationFilter } from "./wire/parameters";
import { compareLocation } from "./wire/primitives";
import type { Location, TrackNamespace } from "./wire/primitives";
import {
  PublishDoneCode,
  StreamErrorCode,
  encodePublishDone,
} from "./wire/request";
import { MAX_VI64, addVi64, compareVi64, normalize } from "./wire/vi64";
import type { varint } from "./wire/vi64";

// Subscriber priority when SUBSCRIBE or PUBLISH carries none (§9.19.7).
export const DEFAULT_SUBSCRIBER_PRIORITY = 128;

export interface TrackOptions {
  // DEFAULT_PUBLISHER_PRIORITY Track Property, 0 is the highest. Subscribers
  // assume 128 if unset.
  publisherPriority?: number;
  // DEFAULT_PUBLISHER_GROUP_ORDER Track Property, used for subscriptions
  // without a group order. Subscribers assume ascending if unset.
  groupOrder?: GroupOrder;
  // OBJECT_DELIVERY_TIMEOUT and SUBGROUP_DELIVERY_TIMEOUT Track Properties in
  // milliseconds, 0 or unset for none (§5.2).
  objectDeliveryTimeout?: number;
  subgroupDeliveryTimeout?: number;
  // Further Track Properties sent with SUBSCRIBE_OK and PUBLISH.
  properties?: KeyValuePair[];
}

export interface SubgroupOptions {
  // Defaults to 0.
  subgroupId?: varint;
  // Publisher priority of the subgroup, the track's default if unset.
  publisherPriority?: number;
  // The subgroup contains the largest object of its group.
  endOfGroup?: boolean;
  // Whether objects can carry properties. Defaults to true.
  objectProperties?: boolean;
}

export interface OutgoingObject {
  objectId: varint;
  // Must be empty unless status is normal. Defaults to empty.
  payload?: Uint8Array;
  // Defaults to ObjectStatus.Normal.
  status?: ObjectStatus;
  // Object Properties. OBJECT_DELIVERY_TIMEOUT and SUBGROUP_DELIVERY_TIMEOUT
  // on the first object of a subgroup override the track's values.
  properties?: KeyValuePair[];
}

export interface DatagramObject extends OutgoingObject {
  groupId: varint;
  // The track's default if unset.
  publisherPriority?: number;
  // No object with a larger Object ID exists in the group.
  endOfGroup?: boolean;
}

// Writes the objects of one subgroup to every matching subscription.
export interface SubgroupWriter {
  readonly groupId: varint;
  readonly subgroupId: varint;
  // Queues an object for delivery. Object IDs must increase.
  write(object: OutgoingObject): void;
  // Ends the subgroup, its streams close with FIN once all objects were sent.
  close(): void;
  // Abandons the subgroup and resets its streams.
  abort(): void;
}

export interface PublishOptions {
  // Aborting rejects a pending publish or cancels an active one.
  signal?: AbortSignal;
  // Called on GOAWAY on this request with the URI to publish at, empty for
  // the current one, and the subscriber's timeout in milliseconds.
  ongoaway?: (newSessionUri: string, timeout: varint) => void;
}

// A subscription the publisher initiated with PUBLISH.
export interface Publication {
  // Track Alias of the subscription's objects.
  readonly trackAlias: varint;
  // Milliseconds after which the subscriber ends the subscription, 0 if never.
  readonly expires: varint;
  // Resolves when the subscription ends, rejects if the session fails.
  readonly done: Promise<void>;
  // Sends PUBLISH_DONE once all streams are closed.
  stop(statusCode?: varint, reason?: string): Promise<void>;
}

// A track this endpoint publishes. Incoming SUBSCRIBE requests for it are
// accepted and every Established subscription receives its objects.
export interface OutgoingTrack {
  readonly trackNamespace: TrackNamespace;
  readonly trackName: Uint8Array;
  // Largest Object published so far (§3.1.4).
  readonly largestObject?: Location;
  // Number of Established subscriptions.
  readonly subscriberCount: number;
  // Opens a subgroup. Each subscription receives it on its own stream.
  openSubgroup(groupId: varint, options?: SubgroupOptions): SubgroupWriter;
  // Sends an object as a datagram to every matching subscription.
  sendDatagram(object: DatagramObject): void;
  // Initiates a subscription with PUBLISH (§9.8). Resolves after PUBLISH_OK,
  // rejects with PublishError on REQUEST_ERROR.
  publish(options?: PublishOptions): Promise<Publication>;
  // Ends established subscriptions with PUBLISH_DONE and rejects new SUBSCRIBEs.
  // Cancels pending publications and rejects their publish() promises.
  close(statusCode?: varint, reason?: string): Promise<void>;
}

export interface TrackContext {
  logger: Logger;
  openStream(sendOrder: number): Promise<SendStream>;
  sendDatagram(bytes: Uint8Array): void;
  publish(track: LocalTrack, options: PublishOptions): Promise<Publication>;
  remove(track: LocalTrack): void;
}

// Locations a subscription delivers (§3.3.1). The end is inclusive, an
// undefined endObject includes the whole end group.
export interface LocationRange {
  start: Location;
  endGroup?: varint;
  endObject?: varint;
}

// Resolves a Location Filter against the Largest Object (§9.19.9).
export function resolveLocationFilter(
  f: LocationFilter | undefined,
  largest: Location | undefined,
): LocationRange {
  const origin: Location = { group: 0, object: 0 };
  switch (f?.type) {
    case undefined:
    case LocationFilterType.None:
      return { start: origin };
    case LocationFilterType.NextObject:
      return {
        start: largest
          ? {
              group: largest.group,
              object: addVi64(largest.object, 1) ?? normalize(MAX_VI64),
            }
          : origin,
      };
    case LocationFilterType.RelativeStart: {
      if (!largest) {
        return { start: origin };
      }
      const g = BigInt(largest.group) + 1n - BigInt(f.startGroup);
      const group = g < 0n ? 0n : g > MAX_VI64 ? MAX_VI64 : g;
      return { start: { group: normalize(group), object: 0 } };
    }
    case LocationFilterType.AbsoluteStart:
      return { start: f.start };
    case LocationFilterType.AbsoluteStartGroupEnd:
      return { start: f.start, endGroup: f.endGroup };
    case LocationFilterType.AbsoluteRange:
      return { start: f.start, endGroup: f.end.group, endObject: f.end.object };
  }
}

export function inLocationRange(r: LocationRange, l: Location): boolean {
  if (compareLocation(l, r.start) < 0) {
    return false;
  }
  if (r.endGroup === undefined) {
    return true;
  }
  const c = compareVi64(l.group, r.endGroup);
  if (c !== 0) {
    return c < 0;
  }
  return r.endObject === undefined || compareVi64(l.object, r.endObject) <= 0;
}

// The smaller non-zero timeout, 0 if both are 0 (§5.2).
function effectiveTimeout(a: number, b: number): number {
  return a === 0 ? b : b === 0 ? a : Math.min(a, b);
}

function checkPriority(p: number | undefined, what: string) {
  if (p !== undefined && (!Number.isInteger(p) || p < 0 || p > 255)) {
    throw new RangeError(`${what} ${p} is not between 0 and 255`);
  }
}

function checkTimeout(t: number | undefined, what: string) {
  if (t !== undefined && (!Number.isSafeInteger(t) || t < 0)) {
    throw new RangeError(`invalid ${what} ${t}`);
  }
}

function propertyNumber(
  properties: KeyValuePair[],
  type: number,
): number | undefined {
  const p = properties.find((kv) => kv.type === type);
  return p === undefined || p.value instanceof Uint8Array
    ? undefined
    : Number(p.value);
}

function toStatusCode(s: ObjectStatus | undefined): ObjectStatusCode {
  switch (s) {
    case undefined:
    case ObjectStatus.Normal:
      return ObjectStatusCode.Normal;
    case ObjectStatus.EndOfGroup:
      return ObjectStatusCode.EndOfGroup;
    case ObjectStatus.EndOfTrack:
      return ObjectStatusCode.EndOfTrack;
  }
}

function toWireObject(o: OutgoingObject): WireObject {
  const w: WireObject = {
    objectId: o.objectId,
    properties: o.properties ?? [],
    status: toStatusCode(o.status),
    payload: o.payload ?? new Uint8Array(),
  };
  if (w.status !== ObjectStatusCode.Normal) {
    if (w.payload.byteLength > 0) {
      throw new TypeError(`object with status ${o.status} has a payload`);
    }
    if (w.properties.length > 0) {
      throw new TypeError(`object with status ${o.status} has properties`);
    }
  }
  return w;
}

// A subscription to a local track, initiated by SUBSCRIBE or PUBLISH.
export class OutgoingSubscription implements Publication {
  readonly requestId: varint;
  readonly trackAlias: varint;
  readonly request: RequestStream;
  readonly track: LocalTrack;
  readonly done: Promise<void>;
  // Settles when the subscription is established or ends before.
  readonly ready: Promise<void>;
  expires: varint = 0;
  subscriberPriority = DEFAULT_SUBSCRIBER_PRIORITY;
  descending: boolean;
  range: LocationRange = { start: { group: 0, object: 0 } };
  // Subscriber's delivery timeouts in milliseconds, 0 for none.
  objectTimeout = 0;
  subgroupTimeout = 0;
  // True once SUBSCRIBE_OK was sent or PUBLISH_OK received.
  private established = false;
  private paused = false;
  private ending = false;
  private closed = false;
  private doneSent = false;
  private streamCount = 0;
  private senders = new Map<SubgroupSender, LocalSubgroup>();
  private resolveDone!: () => void;
  private rejectDone!: (err: unknown) => void;
  private resolveReady!: () => void;
  private rejectReady!: (err: unknown) => void;

  constructor(
    requestId: varint,
    trackAlias: varint,
    request: RequestStream,
    track: LocalTrack,
  ) {
    this.requestId = requestId;
    this.trackAlias = trackAlias;
    this.request = request;
    this.track = track;
    this.descending = track.descending;
    this.done = new Promise((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
    this.done.catch(() => {});
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.ready.catch(() => {});
  }

  get isEstablished(): boolean {
    return this.established;
  }

  establish() {
    this.established = true;
    this.resolveReady();
  }

  get active(): boolean {
    return this.established && !this.ending;
  }

  // True if objects at l are sent to this subscription (§3.3.3).
  accepts(l: Location): boolean {
    return this.active && !this.paused && inLocationRange(this.range, l);
  }

  // Pausing resets open subgroup streams (§11.3.2).
  setPaused(paused: boolean) {
    if (paused && !this.paused) {
      for (const [sender, subgroup] of this.senders) {
        subgroup.forget(this, sender);
        sender.reset(StreamErrorCode.Cancelled);
      }
    }
    this.paused = paused;
  }

  setSubscriberPriority(p: number) {
    this.subscriberPriority = p;
    for (const [sender, subgroup] of this.senders) {
      sender.sendOrder = this.sendOrder(subgroup);
    }
  }

  // Opens a stream for subgroup starting with the object firstObjectId.
  openSender(subgroup: LocalSubgroup, firstObjectId: varint): SubgroupSender {
    const header: SubgroupHeader = {
      trackAlias: this.trackAlias,
      groupId: subgroup.groupId,
      subgroupIdMode: SubgroupIdMode.Present,
      hasProperties: subgroup.hasProperties,
      endOfGroup: subgroup.endOfGroup,
      firstObject: compareVi64(firstObjectId, subgroup.firstObjectId!) === 0,
    };
    if (compareVi64(subgroup.subgroupId, 0) === 0) {
      header.subgroupIdMode = SubgroupIdMode.Zero;
    } else if (compareVi64(firstObjectId, subgroup.subgroupId) === 0) {
      header.subgroupIdMode = SubgroupIdMode.FirstObjectId;
    } else {
      header.subgroupId = subgroup.subgroupId;
    }
    if (subgroup.headerPriority !== undefined) {
      header.publisherPriority = subgroup.headerPriority;
    }
    this.streamCount++;
    const sender: SubgroupSender = new SubgroupSender({
      header,
      sendOrder: this.sendOrder(subgroup),
      objectTimeout: effectiveTimeout(
        subgroup.objectTimeout,
        this.objectTimeout,
      ),
      subgroupTimeout: effectiveTimeout(
        subgroup.subgroupTimeout,
        this.subgroupTimeout,
      ),
      openStream: (sendOrder) => this.track.ctx.openStream(sendOrder),
      onAbandoned: () => subgroup.drop(this, sender),
    });
    this.senders.set(sender, subgroup);
    void sender.settled.then(() => this.senders.delete(sender));
    return sender;
  }

  stop(
    statusCode: varint = PublishDoneCode.TrackEnded,
    reason = "",
  ): Promise<void> {
    return this.finish(statusCode, reason);
  }

  // Closes all streams with FIN, then sends PUBLISH_DONE and FIN (§9.9).
  async finish(statusCode: varint, reason: string): Promise<void> {
    if (this.ending) {
      return this.done.catch(() => {});
    }
    this.ending = true;
    for (const [sender, subgroup] of this.senders) {
      subgroup.forget(this, sender);
      sender.finish();
    }
    await Promise.all([...this.senders.keys()].map((s) => s.settled));
    if (this.closed) {
      return;
    }
    this.doneSent = true;
    this.track.ctx.logger.debug(
      `ending request ${this.requestId} with status ${statusCode}`,
    );
    await this.request
      .write(
        encodePublishDone({
          statusCode,
          streamCount: this.streamCount,
          reason,
        }),
      )
      .catch(() => {});
    await this.request.finish();
    this.close();
  }

  // Ends the subscription without PUBLISH_DONE, resetting its streams.
  cancel(code: number = StreamErrorCode.Cancelled, err?: unknown) {
    if (this.closed) {
      return;
    }
    this.ending = true;
    for (const [sender, subgroup] of this.senders) {
      subgroup.forget(this, sender);
      sender.reset(code);
    }
    if (!this.doneSent) {
      this.request.cancel(code);
    }
    this.close(err);
  }

  // Ends the subscription without sending anything.
  close(err?: unknown) {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.ending = true;
    this.rejectReady(
      err ?? new MoqError(`request ${this.requestId} ended before it started`),
    );
    if (err === undefined) {
      this.resolveDone();
    } else {
      this.rejectDone(err);
    }
    this.track.subscriptions.delete(this);
  }

  private sendOrder(subgroup: LocalSubgroup): number {
    return subgroupSendOrder(
      this.subscriberPriority,
      subgroup.publisherPriority,
      this.descending,
      subgroup.groupId,
      subgroup.subgroupId,
    );
  }
}

export class LocalSubgroup implements SubgroupWriter {
  readonly groupId: varint;
  readonly subgroupId: varint;
  readonly publisherPriority: number;
  // Publisher Priority field of the subgroup headers, absent for the default.
  readonly headerPriority?: number;
  readonly endOfGroup: boolean;
  readonly hasProperties: boolean;
  // Publisher's delivery timeouts for this subgroup (§5.2).
  objectTimeout: number;
  subgroupTimeout: number;
  firstObjectId?: varint;
  private track: LocalTrack;
  private lastObjectId?: varint;
  private closed = false;
  private streams = new Map<OutgoingSubscription, SubgroupSender>();
  // Subscriptions whose stream for this subgroup was abandoned.
  private dropped = new Set<OutgoingSubscription>();

  constructor(track: LocalTrack, groupId: varint, options: SubgroupOptions) {
    checkPriority(options.publisherPriority, "publisher priority");
    this.track = track;
    this.groupId = groupId;
    this.subgroupId = options.subgroupId ?? 0;
    this.headerPriority = options.publisherPriority;
    this.publisherPriority =
      options.publisherPriority ?? track.publisherPriority;
    this.endOfGroup = options.endOfGroup ?? false;
    this.hasProperties = options.objectProperties ?? true;
    this.objectTimeout = track.objectTimeout;
    this.subgroupTimeout = track.subgroupTimeout;
  }

  write(object: OutgoingObject) {
    if (this.closed) {
      throw new MoqError("subgroup is closed");
    }
    const o = toWireObject(object);
    if (!this.hasProperties && o.properties.length > 0) {
      throw new TypeError("subgroup was opened without object properties");
    }
    if (
      this.lastObjectId !== undefined &&
      compareVi64(o.objectId, this.lastObjectId) <= 0
    ) {
      throw new RangeError(
        `object ID ${o.objectId} is not above ${this.lastObjectId}`,
      );
    }
    const time = Date.now();
    if (this.firstObjectId === undefined) {
      this.firstObjectId = o.objectId;
      this.objectTimeout =
        propertyNumber(o.properties, TrackPropertyType.ObjectDeliveryTimeout) ??
        this.objectTimeout;
      this.subgroupTimeout =
        propertyNumber(
          o.properties,
          TrackPropertyType.SubgroupDeliveryTimeout,
        ) ?? this.subgroupTimeout;
    }
    this.lastObjectId = o.objectId;
    const location = { group: this.groupId, object: o.objectId };
    this.track.observe(location);
    for (const sub of this.track.subscriptions) {
      if (!sub.accepts(location) || this.dropped.has(sub)) {
        continue;
      }
      let sender = this.streams.get(sub);
      if (!sender) {
        sender = sub.openSender(this, o.objectId);
        this.streams.set(sub, sender);
      }
      sender.push(o, time);
    }
  }

  close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const sender of this.streams.values()) {
      sender.finish();
    }
    this.streams.clear();
    this.track.subgroups.delete(this);
  }

  abort() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const sender of this.streams.values()) {
      sender.reset(StreamErrorCode.Cancelled);
    }
    this.streams.clear();
    this.track.subgroups.delete(this);
  }

  // Removes sub's stream, a later object opens a new one.
  forget(sub: OutgoingSubscription, sender: SubgroupSender) {
    if (this.streams.get(sub) === sender) {
      this.streams.delete(sub);
    }
  }

  // Removes sub's stream and sends it no further objects (§11.3.2).
  drop(sub: OutgoingSubscription, sender: SubgroupSender) {
    if (this.streams.get(sub) === sender) {
      this.streams.delete(sub);
      this.dropped.add(sub);
    }
  }

  matches(groupId: varint, subgroupId: varint): boolean {
    return (
      compareVi64(this.groupId, groupId) === 0 &&
      compareVi64(this.subgroupId, subgroupId) === 0
    );
  }
}

export class LocalTrack implements OutgoingTrack {
  readonly trackNamespace: TrackNamespace;
  readonly trackName: Uint8Array;
  readonly ctx: TrackContext;
  // Track Properties sent with SUBSCRIBE_OK and PUBLISH.
  readonly properties: KeyValuePair[];
  readonly publisherPriority: number;
  readonly descending: boolean;
  readonly objectTimeout: number;
  readonly subgroupTimeout: number;
  readonly subscriptions = new Set<OutgoingSubscription>();
  readonly subgroups = new Set<LocalSubgroup>();
  largestObject?: Location;
  private closed = false;

  constructor(
    trackNamespace: TrackNamespace,
    trackName: Uint8Array,
    options: TrackOptions,
    ctx: TrackContext,
  ) {
    checkPriority(options.publisherPriority, "publisher priority");
    checkTimeout(options.objectDeliveryTimeout, "object delivery timeout");
    checkTimeout(options.subgroupDeliveryTimeout, "subgroup delivery timeout");
    this.trackNamespace = trackNamespace;
    this.trackName = trackName;
    this.ctx = ctx;
    this.publisherPriority =
      options.publisherPriority ?? DEFAULT_PUBLISHER_PRIORITY;
    this.descending = options.groupOrder === GroupOrder.Descending;
    this.objectTimeout = options.objectDeliveryTimeout ?? 0;
    this.subgroupTimeout = options.subgroupDeliveryTimeout ?? 0;
    const properties: KeyValuePair[] = [];
    if (this.objectTimeout > 0) {
      properties.push({
        type: TrackPropertyType.ObjectDeliveryTimeout,
        value: this.objectTimeout,
      });
    }
    if (this.subgroupTimeout > 0) {
      properties.push({
        type: TrackPropertyType.SubgroupDeliveryTimeout,
        value: this.subgroupTimeout,
      });
    }
    if (options.publisherPriority !== undefined) {
      properties.push({
        type: TrackPropertyType.DefaultPublisherPriority,
        value: options.publisherPriority,
      });
    }
    if (
      options.groupOrder === GroupOrder.Ascending ||
      options.groupOrder === GroupOrder.Descending
    ) {
      properties.push({
        type: TrackPropertyType.DefaultPublisherGroupOrder,
        value: this.descending
          ? WireGroupOrder.Descending
          : WireGroupOrder.Ascending,
      });
    }
    this.properties = [...properties, ...(options.properties ?? [])];
  }

  get subscriberCount(): number {
    let n = 0;
    for (const sub of this.subscriptions) {
      if (sub.active) {
        n++;
      }
    }
    return n;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  openSubgroup(groupId: varint, options: SubgroupOptions = {}): SubgroupWriter {
    if (this.closed) {
      throw new MoqError("track is closed");
    }
    const subgroupId = options.subgroupId ?? 0;
    for (const s of this.subgroups) {
      if (s.matches(groupId, subgroupId)) {
        throw new MoqError(
          `subgroup ${subgroupId} of group ${groupId} is already open`,
        );
      }
    }
    const subgroup = new LocalSubgroup(this, groupId, options);
    this.subgroups.add(subgroup);
    return subgroup;
  }

  sendDatagram(object: DatagramObject) {
    if (this.closed) {
      throw new MoqError("track is closed");
    }
    checkPriority(object.publisherPriority, "publisher priority");
    const o = toWireObject(object);
    const endOfGroup = object.endOfGroup ?? false;
    if (endOfGroup && o.status !== ObjectStatusCode.Normal) {
      throw new TypeError("datagram with a status cannot end the group");
    }
    const location = { group: object.groupId, object: o.objectId };
    this.observe(location);
    for (const sub of this.subscriptions) {
      if (!sub.accepts(location)) {
        continue;
      }
      this.ctx.sendDatagram(
        encodeObjectDatagram({
          ...o,
          trackAlias: sub.trackAlias,
          groupId: object.groupId,
          publisherPriority: object.publisherPriority,
          endOfGroup,
        }),
      );
    }
  }

  publish(options: PublishOptions = {}): Promise<Publication> {
    if (this.closed) {
      return Promise.reject(new MoqError("track is closed"));
    }
    return this.ctx.publish(this, options);
  }

  async close(
    statusCode: varint = PublishDoneCode.TrackEnded,
    reason = "",
  ): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.ctx.remove(this);
    for (const subgroup of [...this.subgroups]) {
      subgroup.close();
    }
    await Promise.all(
      [...this.subscriptions].map(async (sub) => {
        if (sub.isEstablished) {
          await sub.finish(statusCode, reason);
        } else {
          sub.cancel(
            StreamErrorCode.Cancelled,
            new MoqError("track is closed"),
          );
        }
      }),
    );
  }

  // Records a published object for the Largest Object (§3.1.4).
  observe(l: Location) {
    if (!this.largestObject || compareLocation(l, this.largestObject) > 0) {
      this.largestObject = l;
    }
  }
}
