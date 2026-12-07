import type { ObjectDatagram, ObjectMsg } from "./data_messages";
import { MoqError, ProtocolError } from "./errors";
import type { Logger } from "./logger";
import type { varint } from "./varint";

// Time to wait for SUBSCRIBE_DONE after UNSUBSCRIBE before ending locally
export const UNSUBSCRIBE_TIMEOUT_MS = 5000;

// Objects buffered in a subscription's readable before backpressure applies.
const READABLE_HIGH_WATER_MARK = 16;

export enum ObjectStatus {
  Normal = "normal",
  ObjectDoesNotExist = "object-does-not-exist",
  GroupDoesNotExist = "group-does-not-exist",
  EndOfGroup = "end-of-group",
  // In draft-05 this also ends the current group.
  EndOfTrack = "end-of-track",
}

const objectStatusFromWire: ReadonlyMap<varint, ObjectStatus> = new Map([
  [0, ObjectStatus.Normal],
  [1, ObjectStatus.ObjectDoesNotExist],
  [2, ObjectStatus.GroupDoesNotExist],
  [3, ObjectStatus.EndOfGroup],
  [4, ObjectStatus.EndOfTrack],
]);

export interface MoqObject {
  groupId: varint;
  // Not present in draft-05.
  subgroupId?: varint;
  objectId: varint;
  status: ObjectStatus;
  publisherPriority: number;
  payload: Uint8Array;
}

export enum GroupOrder {
  Publisher = "publisher",
  Ascending = "ascending",
  Descending = "descending",
}

export type SubscribeFilter =
  | { type: "latest-group" }
  | { type: "latest-object" }
  | { type: "absolute-start"; startGroup: varint; startObject: varint }
  | {
      type: "absolute-range";
      startGroup: varint;
      startObject: varint;
      endGroup: varint;
      endObject: varint;
    };

export interface SubscribeOptions {
  // Subscriber priority, 0 is the highest. Defaults to 0.
  priority?: number;
  // Defaults to GroupOrder.Ascending.
  groupOrder?: GroupOrder;
  // Defaults to { type: "latest-group" }.
  filter?: SubscribeFilter;
  // Aborting rejects a pending subscribe or unsubscribes an active one.
  signal?: AbortSignal;
}

// How a subscription ended, from SUBSCRIBE_DONE or a local unsubscribe.
export interface SubscriptionDone {
  statusCode: varint;
  // Unsanitized peer text.
  reason: string;
  finalGroup?: varint;
  finalObject?: varint;
}

export interface Subscription {
  readonly trackNamespace: string;
  readonly trackName: string;
  // Objects of the track. Cancelling it unsubscribes.
  readonly readable: ReadableStream<MoqObject>;
  // Resolves when the subscription ends, rejects if the session fails first.
  readonly done: Promise<SubscriptionDone>;
  // Sends UNSUBSCRIBE, closes readable and resolves once done settles.
  unsubscribe(): Promise<void>;
}

export function toMoqObject(m: ObjectMsg | ObjectDatagram): MoqObject {
  const status = objectStatusFromWire.get(m.objectStatus);
  if (status === undefined) {
    throw new ProtocolError(`invalid object status: ${m.objectStatus}`);
  }
  return {
    groupId: m.groupId,
    objectId: m.objectId,
    status,
    publisherPriority: m.publisherPriority,
    payload: m.objectPayload,
  };
}

export interface SubscriptionContext {
  logger: Logger;
  sendUnsubscribe(subscribeId: number): Promise<void>;
  remove(subscribeId: number): void;
}

type State = "pending" | "active" | "unsubscribing" | "ended";

export class TrackSubscription implements Subscription {
  readonly id: number;
  readonly trackNamespace: string;
  readonly trackName: string;
  readonly readable: ReadableStream<MoqObject>;
  readonly done: Promise<SubscriptionDone>;
  // Settles on SUBSCRIBE_OK or when the subscription fails before it.
  readonly ready: Promise<void>;
  private state: State = "pending";
  private ctx: SubscriptionContext;
  private controller!: ReadableStreamDefaultController<MoqObject>;
  private readableOpen = true;
  private waiters: (() => void)[] = [];
  private activeStreams = 0;
  // Set when SUBSCRIBE_DONE arrives while streams are still delivering.
  private pendingDone?: SubscriptionDone;
  private timer?: ReturnType<typeof setTimeout>;
  private resolveReady!: () => void;
  private rejectReady!: (err: unknown) => void;
  private resolveDone!: (d: SubscriptionDone) => void;
  private rejectDone!: (err: unknown) => void;

  constructor(
    id: number,
    trackNamespace: string,
    trackName: string,
    ctx: SubscriptionContext,
  ) {
    this.id = id;
    this.trackNamespace = trackNamespace;
    this.trackName = trackName;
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
    return (
      (this.state === "pending" || this.state === "active") && this.readableOpen
    );
  }

  get ended(): boolean {
    return this.state === "ended";
  }

  unsubscribe(): Promise<void> {
    this.cancel();
    return this.done.then(
      () => {},
      () => {},
    );
  }

  // Unsubscribes, a pending subscribe rejects with reason.
  cancel(reason?: unknown) {
    if (this.state === "unsubscribing" || this.state === "ended") {
      return;
    }
    if (this.state === "pending") {
      this.rejectReady(reason ?? new MoqError("unsubscribed"));
    }
    this.state = "unsubscribing";
    this.closeReadable();
    this.ctx.sendUnsubscribe(this.id).catch((err) => {
      this.ctx.logger.debug(`failed to send UNSUBSCRIBE ${this.id}`, err);
    });
    this.timer = setTimeout(
      () => this.end({ statusCode: 0, reason: "unsubscribed" }),
      UNSUBSCRIBE_TIMEOUT_MS,
    );
  }

  onSubscribeOk() {
    if (this.state === "pending") {
      this.state = "active";
      this.resolveReady();
    }
  }

  onSubscribeDone(d: SubscriptionDone) {
    if (this.state === "pending") {
      this.rejectReady(new MoqError("subscription ended before SUBSCRIBE_OK"));
    }
    if (this.state === "unsubscribing" || this.activeStreams <= 0) {
      this.end(d);
      return;
    }
    this.pendingDone = d;
  }

  // Ends the subscription with an error, used for SUBSCRIBE_ERROR and
  // session termination.
  fail(err: unknown) {
    if (this.state === "ended") {
      return;
    }
    this.state = "ended";
    clearTimeout(this.timer);
    this.rejectReady(err);
    this.rejectDone(err);
    if (this.readableOpen) {
      this.readableOpen = false;
      this.controller.error(err);
    }
    this.wake();
    this.ctx.remove(this.id);
  }

  streamStarted() {
    this.activeStreams++;
  }

  streamFinished() {
    this.activeStreams--;
    if (this.pendingDone && this.activeStreams <= 0) {
      this.end(this.pendingDone);
    }
  }

  // Delivers an object from a stream, waiting while the readable is full.
  // Returns false if the subscription no longer accepts objects.
  async push(o: MoqObject): Promise<boolean> {
    while (this.accepting && (this.controller.desiredSize ?? 0) <= 0) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    if (!this.accepting) {
      return false;
    }
    this.controller.enqueue(o);
    return true;
  }

  // Delivers an object from a datagram, dropping it if the readable is full.
  pushDatagram(o: MoqObject) {
    if (!this.accepting) {
      return;
    }
    if ((this.controller.desiredSize ?? 0) <= 0) {
      this.ctx.logger.debug(
        `dropping datagram for subscription ${this.id}, readable is full`,
      );
      return;
    }
    this.controller.enqueue(o);
  }

  private end(d: SubscriptionDone) {
    if (this.state === "ended") {
      return;
    }
    this.state = "ended";
    clearTimeout(this.timer);
    this.pendingDone = undefined;
    this.closeReadable();
    this.resolveDone(d);
    this.ctx.remove(this.id);
  }

  private closeReadable() {
    if (this.readableOpen) {
      this.readableOpen = false;
      this.controller.close();
    }
    this.wake();
  }

  private wake() {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) {
      w();
    }
  }
}
