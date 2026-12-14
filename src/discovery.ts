import { MoqError, SubscribeError } from "./errors";
import type { SessionClosedError } from "./errors";
import { formatGoAwayUri } from "./logger";
import type { Logger } from "./logger";
import type { RequestStream } from "./request_stream";
import type { Subscription, TrackSubscription } from "./subscription";
import { ControlMessageType, parseGoAway } from "./wire/control";
import { SessionErrorCode, WireError } from "./wire/errors";
import type { ControlMessageFrame } from "./wire/framing";
import type { KeyValuePair } from "./wire/key_value";
import {
  joinTrackNamespace,
  parseNamespace,
  parseNamespaceDone,
  parsePublishSkipped,
} from "./wire/namespace";
import type { TrackNamespace } from "./wire/primitives";
import {
  RequestErrorCode,
  encodeRequestError,
  encodeRequestOk,
  parseRequestError,
  parseRequestOk,
} from "./wire/request";
import { StreamErrorCode } from "./wire/request";
import type { varint } from "./wire/vi64";

// Events buffered before reading the request stream pauses.
const EVENT_HIGH_WATER_MARK = 16;

// A namespace matching the prefix became available or was withdrawn
// (§9.15, §9.16). trackNamespace is the prefix followed by suffix.
export interface NamespaceEvent {
  type: "added" | "removed";
  trackNamespace: TrackNamespace;
  suffix: TrackNamespace;
}

// A track the publisher offers in response to SUBSCRIBE_TRACKS (§3.6).
// Objects are buffered until it is accepted or rejected.
export interface PublishedTrack {
  readonly trackNamespace: TrackNamespace;
  readonly trackName: Uint8Array;
  readonly trackAlias: varint;
  readonly trackProperties: KeyValuePair[];
  // Sends PUBLISH_OK and returns the subscription.
  accept(): Subscription;
  // Declines the track with UNINTERESTED.
  reject(): void;
}

// A PUBLISH for a matching track, or a PUBLISH_SKIPPED for a track the
// publisher could not offer (§3.6.3).
export type TrackEvent =
  | { type: "published"; track: PublishedTrack }
  | { type: "skipped"; trackNamespace: TrackNamespace; trackName: Uint8Array };

// Iterating yields events until the request ends. Breaking out of the
// iteration unsubscribes.
interface DiscoveryRequest<E> extends AsyncIterable<E> {
  readonly trackNamespacePrefix: TrackNamespace;
  // Milliseconds after which the publisher ends the request, 0 if never.
  readonly expires: varint;
  // Resolves when the publisher ends the request or it is unsubscribed,
  // rejects if it fails.
  readonly done: Promise<void>;
  // Cancels the request stream and ends the iteration.
  unsubscribe(): Promise<void>;
}

// SUBSCRIBE_NAMESPACE (§4.2). When the request ends, a removed event is
// delivered for every namespace still available.
export type NamespaceSubscription = DiscoveryRequest<NamespaceEvent>;

// SUBSCRIBE_TRACKS (§3.6). Ending it does not affect accepted tracks.
export type TracksSubscription = DiscoveryRequest<TrackEvent>;

export interface DiscoveryContext {
  logger: Logger;
  closeError(): SessionClosedError | undefined;
  // Runs f after pending transport events.
  afterTransportEvents(f: () => void): void;
  remove(req: DiscoveryRequestBase<unknown>): void;
}

// Single-consumer queue whose producer waits while it is full.
class EventQueue<T> {
  private items: T[] = [];
  private closed = false;
  private failure?: { err: unknown };
  private readers: (() => void)[] = [];
  private writers: (() => void)[] = [];

  // Waits while the queue is full. Returns false once it is closed.
  async push(item: T): Promise<boolean> {
    while (!this.closed && this.items.length >= EVENT_HIGH_WATER_MARK) {
      await new Promise<void>((resolve) => this.writers.push(resolve));
    }
    if (this.closed) {
      return false;
    }
    this.add(item);
    return true;
  }

  add(item: T) {
    if (this.closed) {
      return;
    }
    this.items.push(item);
    this.wake(this.readers);
    this.readers = [];
  }

  // Ends the queue after its buffered items, or with err. Returns the items
  // it dropped if discard is set.
  close(err?: unknown, discard = false): T[] {
    if (this.closed) {
      return [];
    }
    this.closed = true;
    if (err !== undefined) {
      this.failure = { err };
    }
    const dropped = discard ? this.items.splice(0) : [];
    this.wake(this.readers);
    this.wake(this.writers);
    this.readers = [];
    this.writers = [];
    return dropped;
  }

  async next(): Promise<IteratorResult<T, undefined>> {
    for (;;) {
      if (this.items.length > 0) {
        const value = this.items.shift()!;
        this.wake(this.writers);
        this.writers = [];
        return { value, done: false };
      }
      if (this.closed) {
        if (this.failure) {
          throw this.failure.err;
        }
        return { value: undefined, done: true };
      }
      await new Promise<void>((resolve) => this.readers.push(resolve));
    }
  }

  private wake(waiters: (() => void)[]) {
    for (const w of waiters) {
      w();
    }
  }
}

function unexpected(type: varint, requestId: varint): WireError {
  return new WireError(
    SessionErrorCode.UnexpectedMessage,
    `unexpected message type ${type} on request ${requestId}`,
  );
}

type State = "pending" | "active" | "ended";

export abstract class DiscoveryRequestBase<E> implements DiscoveryRequest<E> {
  readonly requestId: varint;
  readonly trackNamespacePrefix: TrackNamespace;
  readonly request: RequestStream;
  readonly done: Promise<void>;
  // Settles on REQUEST_OK or when the request fails before it.
  readonly ready: Promise<void>;
  expires: varint = 0;
  protected state: State = "pending";
  protected queue = new EventQueue<E>();
  protected ctx: DiscoveryContext;
  private resolveReady!: () => void;
  private rejectReady!: (err: unknown) => void;
  private resolveDone!: () => void;
  private rejectDone!: (err: unknown) => void;

  constructor(
    requestId: varint,
    prefix: TrackNamespace,
    request: RequestStream,
    ctx: DiscoveryContext,
  ) {
    this.requestId = requestId;
    this.trackNamespacePrefix = prefix;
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
  }

  get ended(): boolean {
    return this.state === "ended";
  }

  [Symbol.asyncIterator](): AsyncIterator<E> {
    return {
      next: () => this.queue.next(),
      return: () => {
        this.cancel();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }

  unsubscribe(): Promise<void> {
    this.cancel();
    return this.done.then(
      () => {},
      () => {},
    );
  }

  // Cancels the request stream and drops buffered events, a pending request
  // rejects with reason.
  cancel(reason?: unknown) {
    if (this.state === "ended") {
      return;
    }
    if (this.state === "pending") {
      this.rejectReady(reason ?? new MoqError("unsubscribed"));
    }
    this.state = "ended";
    this.request.cancel(StreamErrorCode.Cancelled);
    for (const e of this.queue.close(undefined, true)) {
      this.dropped(e);
    }
    this.resolveDone();
    this.ctx.remove(this);
  }

  // Ends the request after the buffered events, failing it with err if set.
  close(err?: unknown) {
    if (this.state === "ended") {
      return;
    }
    this.state = "ended";
    this.rejectReady(err ?? new MoqError("request ended"));
    for (const e of this.closingEvents()) {
      this.queue.add(e);
    }
    this.queue.close(err);
    if (err === undefined) {
      this.resolveDone();
    } else {
      this.rejectDone(err);
    }
    this.ctx.remove(this);
  }

  // Reads the responses on the request stream (§6.4.2).
  async run(ongoaway?: (newSessionUri: string, timeout: varint) => void) {
    let receivedGoAway = false;
    for (;;) {
      let frame: ControlMessageFrame | null;
      try {
        frame = await this.request.read();
      } catch (err) {
        if (err instanceof WireError) {
          throw err;
        }
        if (!this.request.cancelled) {
          this.ctx.afterTransportEvents(() =>
            this.close(
              this.ctx.closeError() ??
                new MoqError(`request ${this.requestId} was reset`, {
                  cause: err,
                }),
            ),
          );
        }
        return;
      }
      if (this.request.cancelled) {
        return;
      }
      if (frame === null) {
        this.close(
          this.state === "pending"
            ? new MoqError(
                `publisher closed request ${this.requestId} before responding`,
              )
            : undefined,
        );
        await this.request.finish();
        return;
      }
      switch (frame.type) {
        case ControlMessageType.GoAway: {
          if (receivedGoAway) {
            throw new WireError(
              SessionErrorCode.UnexpectedMessage,
              `received a second GOAWAY on request ${this.requestId}`,
            );
          }
          receivedGoAway = true;
          const m = parseGoAway(frame.body);
          this.ctx.logger.info(
            `received GOAWAY on request ${this.requestId} to ${formatGoAwayUri(m.newSessionUri)} with timeout ${m.timeout} ms`,
          );
          try {
            ongoaway?.(m.newSessionUri, m.timeout);
          } catch (err) {
            this.ctx.logger.error("ongoaway handler threw", err);
          }
          break;
        }
        case ControlMessageType.RequestOk: {
          if (this.state !== "pending") {
            throw unexpected(frame.type, this.requestId);
          }
          const m = parseRequestOk(frame.body);
          this.state = "active";
          this.expires = m.parameters.expires ?? 0;
          this.ctx.logger.debug(`request ${this.requestId} established`);
          this.resolveReady();
          break;
        }
        case ControlMessageType.RequestError: {
          if (this.state !== "pending") {
            throw unexpected(frame.type, this.requestId);
          }
          const err = new SubscribeError(parseRequestError(frame.body));
          this.ctx.logger.info(
            `request ${this.requestId} failed: ${err.message}`,
          );
          this.close(err);
          break;
        }
        default:
          if (this.state !== "active") {
            throw unexpected(frame.type, this.requestId);
          }
          await this.handle(frame);
      }
    }
  }

  // Handles a message after REQUEST_OK.
  protected abstract handle(frame: ControlMessageFrame): Promise<void>;

  // Events delivered when the request ends.
  protected closingEvents(): E[] {
    return [];
  }

  // Called for each buffered event dropped by cancel.
  protected dropped(e: E) {
    void e;
  }
}

function namespaceKey(ns: TrackNamespace): string {
  return ns
    .map((f) => Array.from(f, (b) => b.toString(16).padStart(2, "0")).join(""))
    .join("/");
}

export class NamespaceRequest
  extends DiscoveryRequestBase<NamespaceEvent>
  implements NamespaceSubscription
{
  // Namespaces announced with NAMESPACE and not withdrawn, by suffix.
  private active = new Map<string, NamespaceEvent>();

  protected async handle(frame: ControlMessageFrame) {
    switch (frame.type) {
      case ControlMessageType.Namespace: {
        const { suffix } = parseNamespace(frame.body);
        const trackNamespace = joinTrackNamespace(
          this.trackNamespacePrefix,
          suffix,
        );
        const key = namespaceKey(suffix);
        if (this.active.has(key)) {
          this.ctx.logger.debug(
            `namespace parameters changed on request ${this.requestId}`,
          );
          return;
        }
        this.active.set(key, { type: "removed", trackNamespace, suffix });
        await this.queue.push({ type: "added", trackNamespace, suffix });
        return;
      }
      case ControlMessageType.NamespaceDone: {
        const suffix = parseNamespaceDone(frame.body);
        joinTrackNamespace(this.trackNamespacePrefix, suffix);
        const key = namespaceKey(suffix);
        const removed = this.active.get(key);
        if (!removed) {
          throw new WireError(
            SessionErrorCode.UnexpectedMessage,
            `NAMESPACE_DONE before NAMESPACE on request ${this.requestId}`,
          );
        }
        this.active.delete(key);
        await this.queue.push(removed);
        return;
      }
      default:
        throw unexpected(frame.type, this.requestId);
    }
  }

  // The publisher ended the request, so all namespaces are gone (§4.2.2).
  protected closingEvents(): NamespaceEvent[] {
    const events = [...this.active.values()];
    this.active.clear();
    return events;
  }
}

// A PUBLISH received for a SUBSCRIBE_TRACKS.
export class IncomingTrack implements PublishedTrack {
  readonly sub: TrackSubscription;
  private answered = false;

  constructor(sub: TrackSubscription) {
    this.sub = sub;
  }

  get trackNamespace(): TrackNamespace {
    return this.sub.trackNamespace;
  }

  get trackName(): Uint8Array {
    return this.sub.trackName;
  }

  get trackAlias(): varint {
    return this.sub.trackAlias;
  }

  get trackProperties(): KeyValuePair[] {
    return this.sub.trackProperties;
  }

  accept(): Subscription {
    this.answer();
    this.sub.request
      .write(encodeRequestOk({ parameters: {}, trackProperties: [] }))
      .catch(() => {});
    return this.sub;
  }

  reject() {
    this.answer();
    const request = this.sub.request;
    request
      .write(
        encodeRequestError({
          errorCode: RequestErrorCode.Uninterested,
          retryInterval: 0,
          reason: "uninterested",
          details: [],
        }),
      )
      .then(() => request.finish())
      .catch(() => {})
      .finally(() => this.sub.cancel());
  }

  private answer() {
    if (this.answered) {
      throw new MoqError("published track was already answered");
    }
    this.answered = true;
  }
}

export class TracksRequest
  extends DiscoveryRequestBase<TrackEvent>
  implements TracksSubscription
{
  // Delivers a PUBLISH carrying this request's SUBSCRIBE_TRACKS_ID.
  onPublish(track: IncomingTrack) {
    if (this.ended) {
      track.reject();
      return;
    }
    void this.queue.push({ type: "published", track }).then((queued) => {
      if (!queued) {
        track.reject();
      }
    });
  }

  protected async handle(frame: ControlMessageFrame) {
    if (frame.type !== ControlMessageType.PublishSkipped) {
      throw unexpected(frame.type, this.requestId);
    }
    const m = parsePublishSkipped(frame.body);
    const trackNamespace = joinTrackNamespace(
      this.trackNamespacePrefix,
      m.namespace,
      m.name.byteLength,
    );
    this.ctx.logger.debug(
      `publisher skipped a track on request ${this.requestId}`,
    );
    await this.queue.push({
      type: "skipped",
      trackNamespace,
      trackName: m.name,
    });
  }

  protected dropped(e: TrackEvent) {
    if (e.type === "published") {
      e.track.reject();
    }
  }
}
