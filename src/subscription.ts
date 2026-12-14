import { MoqError } from "./errors";
import type { RequestUpdateError } from "./errors";
import type { Fetch, FillOptions, TrackFetch } from "./fetch";
import type { Logger } from "./logger";
import type { RequestStream } from "./request_stream";
import type { varint } from "./wire/vi64";
import type { KeyValuePair } from "./wire/key_value";
import {
  DEFAULT_PUBLISHER_PRIORITY,
  ObjectStatusCode,
  defaultPublisherPriority,
} from "./wire/objects";
import type { Location, TrackNamespace } from "./wire/primitives";
import type { PublishDone, RequestOk, SubscribeOk } from "./wire/request";
import { StreamErrorCode } from "./wire/request";

// Time to wait for late objects after PUBLISH_DONE before ending.
export const PUBLISH_DONE_TIMEOUT_MS = 5000;

// Objects buffered in a subscription's readable before backpressure applies.
const READABLE_HIGH_WATER_MARK = 16;

export enum ObjectStatus {
  Normal = "normal",
  // No objects with this Group ID and an equal or larger Object ID exist.
  EndOfGroup = "end-of-group",
  // No objects at this or a larger Location exist.
  EndOfTrack = "end-of-track",
}

export function toObjectStatus(code: ObjectStatusCode): ObjectStatus {
  switch (code) {
    case ObjectStatusCode.Normal:
      return ObjectStatus.Normal;
    case ObjectStatusCode.EndOfGroup:
      return ObjectStatus.EndOfGroup;
    case ObjectStatusCode.EndOfTrack:
      return ObjectStatus.EndOfTrack;
  }
}

// Objects delivered to several subscriptions of the same track share payloads.
export interface MoqObject {
  groupId: varint;
  // Absent for objects received in datagrams.
  subgroupId?: varint;
  objectId: varint;
  status: ObjectStatus;
  publisherPriority: number;
  properties: KeyValuePair[];
  payload: Uint8Array;
}

export enum GroupOrder {
  Publisher = "publisher",
  Ascending = "ascending",
  Descending = "descending",
}

// Location Filter (§9.19.9). Groups and objects are absolute except for
// relative-start, which starts startGroup - 1 groups before the largest group.
export type SubscribeFilter =
  | { type: "next-object" }
  | { type: "latest-group" }
  | { type: "relative-start"; startGroup: varint }
  | { type: "absolute-start"; startGroup: varint; startObject: varint }
  | {
      type: "absolute-start-group-end";
      startGroup: varint;
      startObject: varint;
      endGroup: varint;
    }
  | {
      type: "absolute-range";
      startGroup: varint;
      startObject: varint;
      endGroup: varint;
      endObject: varint;
    };

export interface SubscribeOptions {
  // Subscriber priority, 0 is the highest. The publisher uses 128 if unset.
  priority?: number;
  // Defaults to GroupOrder.Publisher.
  groupOrder?: GroupOrder;
  // Without a filter the publisher sends all objects.
  filter?: SubscribeFilter;
  // Starts the subscription paused.
  paused?: boolean;
  // Requests past objects on a fill fetch stream (§3.4).
  fill?: FillOptions;
  // Aborting rejects a pending subscribe or unsubscribes an active one.
  signal?: AbortSignal;
  // Called on GOAWAY on this request with the URI to re-subscribe at, empty
  // for the current one, and the publisher's timeout in milliseconds.
  ongoaway?: (newSessionUri: string, timeout: varint) => void;
}

// Changes to an active subscription. Omitted fields remain unchanged.
export interface UpdateOptions {
  // Pauses or resumes delivery of objects.
  paused?: boolean;
  // Subscriber priority, 0 is the highest.
  priority?: number;
  // Replaces the filter, null removes it.
  filter?: SubscribeFilter | null;
}

// How a subscription ended. statusCode and streamCount come from
// PUBLISH_DONE and are absent if it was unsubscribed before PUBLISH_DONE.
export interface SubscriptionDone {
  statusCode?: varint;
  streamCount?: varint;
  // Unsanitized peer text.
  reason: string;
}

export interface Subscription {
  readonly trackNamespace: TrackNamespace;
  readonly trackName: Uint8Array;
  // Track Alias chosen by the publisher in SUBSCRIBE_OK.
  readonly trackAlias: varint;
  // Milliseconds after which the publisher ends the subscription, 0 if never.
  readonly expires: varint;
  // Largest Object from SUBSCRIBE_OK, updated by PUBLISH_STATE_NOTIFY and
  // update responses.
  readonly largestObject?: Location;
  readonly trackProperties: KeyValuePair[];
  // Past objects requested with SubscribeOptions.fill. Ends without records
  // if the fill range is empty.
  readonly fill?: Fetch;
  // Objects of the track. Cancelling it unsubscribes.
  readonly readable: ReadableStream<MoqObject>;
  // Resolves when the subscription ends, rejects if it fails.
  readonly done: Promise<SubscriptionDone>;
  // Cancels the request stream, closes readable and resolves once done settles.
  unsubscribe(): Promise<void>;
  // Sends REQUEST_UPDATE, waiting while the peer's MAX_REQUEST_UPDATES are
  // outstanding. Resolves on REQUEST_OK, which may extend expires. Rejects
  // with RequestUpdateError on REQUEST_ERROR, after which the publisher ends
  // the subscription.
  update(options?: UpdateOptions): Promise<void>;
}

export interface SubscriptionContext {
  logger: Logger;
  remove(sub: TrackSubscription): void;
  // Peer's MAX_REQUEST_UPDATES, 0 if unlimited.
  maxRequestUpdates(): varint;
  // Encodes a REQUEST_UPDATE for sub with a new Request ID.
  encodeUpdate(sub: TrackSubscription, options: UpdateOptions): Uint8Array;
}

interface PendingUpdate {
  resolve(): void;
  reject(err: unknown): void;
}

type State = "pending" | "active" | "draining" | "ended";

export class TrackSubscription implements Subscription {
  readonly requestId: varint;
  readonly trackNamespace: TrackNamespace;
  readonly trackName: Uint8Array;
  readonly request: RequestStream;
  readonly readable: ReadableStream<MoqObject>;
  readonly done: Promise<SubscriptionDone>;
  // Settles on SUBSCRIBE_OK or when the subscription fails before it.
  readonly ready: Promise<void>;
  trackAlias: varint = 0;
  expires: varint = 0;
  largestObject?: Location;
  trackProperties: KeyValuePair[] = [];
  fill?: TrackFetch;
  // DEFAULT_PUBLISHER_PRIORITY from SUBSCRIBE_OK.
  publisherPriority = DEFAULT_PUBLISHER_PRIORITY;
  private state: State = "pending";
  private ctx: SubscriptionContext;
  private controller!: ReadableStreamDefaultController<MoqObject>;
  private readableOpen = true;
  private waiters: (() => void)[] = [];
  private activeStreams = 0;
  private finishedStreams = 0;
  private streamEndListeners = new Set<() => void>();
  // Set by PUBLISH_DONE while late objects may still arrive.
  private publishDone?: PublishDone;
  private timer?: ReturnType<typeof setTimeout>;
  // REQUEST_UPDATEs awaiting a response, oldest first.
  private updates: PendingUpdate[] = [];
  private updateWaiters: (() => void)[] = [];
  private updateFailed = false;
  private resolveReady!: () => void;
  private rejectReady!: (err: unknown) => void;
  private resolveDone!: (d: SubscriptionDone) => void;
  private rejectDone!: (err: unknown) => void;

  constructor(
    requestId: varint,
    trackNamespace: TrackNamespace,
    trackName: Uint8Array,
    request: RequestStream,
    ctx: SubscriptionContext,
  ) {
    this.requestId = requestId;
    this.trackNamespace = trackNamespace;
    this.trackName = trackName;
    this.request = request;
    this.ctx = ctx;
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.ready.catch(() => {});
    this.done = new Promise((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
    this.done.catch(() => {});
    this.readable = new ReadableStream<MoqObject>(
      {
        start: (controller) => {
          this.controller = controller;
        },
        pull: () => this.wake(),
        cancel: () => {
          this.readableOpen = false;
          this.cancel();
        },
      },
      new CountQueuingStrategy({ highWaterMark: READABLE_HIGH_WATER_MARK }),
    );
  }

  // True while objects for this subscription are delivered.
  get accepting(): boolean {
    return this.state !== "ended" && this.readableOpen;
  }

  get ended(): boolean {
    return this.state === "ended";
  }

  get established(): boolean {
    return this.state === "active" || this.state === "draining";
  }

  unsubscribe(): Promise<void> {
    this.cancel();
    return this.done.then(
      () => {},
      () => {},
    );
  }

  // True while a REQUEST_UPDATE awaits its response.
  get updating(): boolean {
    return this.updates.length > 0;
  }

  async update(options: UpdateOptions = {}): Promise<void> {
    for (;;) {
      if (this.state !== "active" || this.updateFailed) {
        throw new MoqError("subscription is not active");
      }
      const max = this.ctx.maxRequestUpdates();
      if (max === 0 || this.updates.length < max) {
        break;
      }
      await new Promise<void>((resolve) => this.updateWaiters.push(resolve));
    }
    const message = this.ctx.encodeUpdate(this, options);
    let update!: PendingUpdate;
    const response = new Promise<void>((resolve, reject) => {
      update = { resolve, reject };
    });
    this.updates.push(update);
    this.request.write(message).catch((err) => {
      // The update never reached the peer, so it stops being outstanding.
      const i = this.updates.indexOf(update);
      if (i >= 0) {
        this.updates.splice(i, 1);
      }
      update.reject(
        new MoqError("failed to send REQUEST_UPDATE", { cause: err }),
      );
      this.wakeUpdateWaiters();
    });
    return response;
  }

  // Cancels the request stream and ends the subscription, a pending
  // subscribe rejects with reason.
  cancel(reason?: unknown) {
    if (this.state === "ended") {
      return;
    }
    if (this.state === "pending") {
      this.rejectReady(reason ?? new MoqError("unsubscribed"));
    }
    this.request.cancel(StreamErrorCode.Cancelled);
    this.end(this.publishDone ?? { reason: "unsubscribed" });
  }

  onSubscribeOk(m: SubscribeOk) {
    if (this.state !== "pending") {
      return;
    }
    const publisherPriority = defaultPublisherPriority(m.trackProperties);
    this.state = "active";
    this.publisherPriority = publisherPriority;
    this.trackAlias = m.trackAlias;
    this.expires = m.parameters.expires ?? 0;
    this.largestObject = m.parameters.largestObject;
    this.trackProperties = m.trackProperties;
    this.resolveReady();
  }

  // Resolves the oldest outstanding update.
  onUpdateOk(m: RequestOk) {
    if (m.parameters.expires !== undefined) {
      this.expires = m.parameters.expires;
    }
    if (m.parameters.largestObject) {
      this.largestObject = m.parameters.largestObject;
    }
    this.updates.shift()?.resolve();
    this.wakeUpdateWaiters();
  }

  // Rejects all outstanding updates, a receiver may answer several with one
  // REQUEST_ERROR (§9.5). Only the oldest stops being outstanding.
  onUpdateError(err: RequestUpdateError) {
    this.updateFailed = true;
    for (const u of this.updates) {
      u.reject(err);
    }
    this.updates.shift();
    this.wakeUpdateWaiters();
  }

  // Ends the subscription once all streams finished or after timeoutMs.
  onPublishDone(d: PublishDone, timeoutMs: number) {
    if (this.state !== "active") {
      return;
    }
    this.state = "draining";
    this.publishDone = d;
    if (this.streamsComplete()) {
      this.end(d);
      return;
    }
    this.timer = setTimeout(() => this.end(d), timeoutMs);
  }

  // Ends the subscription with an error.
  fail(err: unknown) {
    if (this.state === "ended") {
      return;
    }
    this.state = "ended";
    clearTimeout(this.timer);
    this.rejectReady(err);
    this.rejectDone(err);
    this.rejectUpdates(err);
    if (this.readableOpen) {
      this.readableOpen = false;
      this.controller.error(err);
    }
    this.wake();
    this.remove();
  }

  streamStarted(onSubscriptionEnd?: () => void) {
    this.activeStreams++;
    if (onSubscriptionEnd) {
      this.streamEndListeners.add(onSubscriptionEnd);
    }
  }

  streamFinished(onSubscriptionEnd?: () => void) {
    if (onSubscriptionEnd) {
      this.streamEndListeners.delete(onSubscriptionEnd);
    }
    this.activeStreams--;
    this.finishedStreams++;
    if (this.state === "draining" && this.streamsComplete()) {
      this.end(this.publishDone!);
    }
  }

  // Delivers an object from a stream, waiting while the readable is full.
  async push(o: MoqObject): Promise<void> {
    while (this.accepting && (this.controller.desiredSize ?? 0) <= 0) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    if (this.accepting) {
      this.controller.enqueue(o);
    }
  }

  // Delivers an object from a datagram, dropping it if the readable is full.
  pushDatagram(o: MoqObject) {
    if (!this.accepting) {
      return;
    }
    if ((this.controller.desiredSize ?? 0) <= 0) {
      this.ctx.logger.debug(
        `dropping datagram for request ${this.requestId}, readable is full`,
      );
      return;
    }
    this.controller.enqueue(o);
  }

  private streamsComplete(): boolean {
    return (
      this.activeStreams <= 0 &&
      this.publishDone !== undefined &&
      this.finishedStreams >= this.publishDone.streamCount
    );
  }

  private end(d: SubscriptionDone) {
    if (this.state === "ended") {
      return;
    }
    this.state = "ended";
    clearTimeout(this.timer);
    this.closeReadable();
    this.resolveDone(d);
    this.rejectUpdates(new MoqError("subscription ended"));
    this.remove();
  }

  private remove() {
    this.ctx.remove(this);
    for (const listener of this.streamEndListeners) {
      listener();
    }
    this.streamEndListeners.clear();
  }

  private closeReadable() {
    if (this.readableOpen) {
      this.readableOpen = false;
      this.controller.close();
    }
    this.wake();
  }

  // Rejects outstanding updates, which stay counted until their responses.
  private rejectUpdates(err: unknown) {
    for (const u of this.updates) {
      u.reject(err);
    }
    this.wakeUpdateWaiters();
  }

  private wakeUpdateWaiters() {
    const waiters = this.updateWaiters;
    this.updateWaiters = [];
    for (const w of waiters) {
      w();
    }
  }

  private wake() {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) {
      w();
    }
  }
}
