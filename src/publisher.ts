import { MoqError, PublishError } from "./errors";
import type { SessionClosedError } from "./errors";
import { formatGoAwayUri, sanitize } from "./logger";
import type { Logger } from "./logger";
import {
  DEFAULT_SUBSCRIBER_PRIORITY,
  LocalTrack,
  OutgoingSubscription,
  resolveLocationFilter,
} from "./published_track";
import type {
  Publication,
  PublishOptions,
  OutgoingTrack,
  TrackContext,
  TrackOptions,
} from "./published_track";
import { RequestStream } from "./request_stream";
import type { BidirectionalStream, Transport } from "./webtransport";
import { ControlMessageType, parseGoAway } from "./wire/control";
import { SessionErrorCode, WireError } from "./wire/errors";
import type { ControlMessageFrame } from "./wire/framing";
import {
  GroupOrder as WireGroupOrder,
  LocationFilterType,
} from "./wire/parameters";
import type { MessageParameters } from "./wire/parameters";
import type { FullTrackName, TrackNamespace } from "./wire/primitives";
import {
  PUBLISH_OK_PARAMETERS,
  PublishDoneCode,
  RequestErrorCode,
  SUBSCRIPTION_UPDATE_PARAMETERS,
  StreamErrorCode,
  encodePublish,
  encodePublishNamespace,
  encodeRequestError,
  encodeRequestOk,
  encodeSubscribeOk,
  parseRequestError,
  parseRequestOk,
  parseRequestUpdate,
  parseSubscribe,
} from "./wire/request";
import type { RequestOk } from "./wire/request";
import type { varint } from "./wire/vi64";

// First namespace field of session-level tracks and namespaces (§6.5).
const SESSION_NAMESPACE = new TextEncoder().encode(".session");

export interface PublishNamespaceOptions {
  // Aborting rejects a pending request or withdraws the namespace.
  signal?: AbortSignal;
  // Called on GOAWAY on this request with the URI to publish the namespace
  // at, empty for the current one, and the subscriber's timeout in
  // milliseconds.
  ongoaway?: (newSessionUri: string, timeout: varint) => void;
}

// A namespace prefix advertised with PUBLISH_NAMESPACE (§9.13).
export interface PublishedNamespace {
  readonly trackNamespacePrefix: TrackNamespace;
  // Milliseconds after which the subscriber ends the request, 0 if never.
  readonly expires: varint;
  // Resolves when the namespace is withdrawn, rejects if the subscriber
  // cancels the request or the session ends.
  readonly done: Promise<void>;
  // Withdraws the namespace by cancelling the request.
  withdraw(): void;
}

export interface PublisherContext {
  logger: Logger;
  conn: Transport;
  nextRequestId(): varint;
  // Records a Request ID from the peer, throws INVALID_REQUEST_ID if invalid.
  checkPeerRequestId(id: varint): void;
  maxControlMessageSize(): number;
  closeError(): SessionClosedError | undefined;
  goingAway(): boolean;
  // Closes the session after pending transport events.
  fail(err: unknown): void;
  // Runs f after pending transport events.
  later(f: () => void): void;
  onsubscribe(
    trackNamespace: TrackNamespace,
    trackName: Uint8Array,
  ): OutgoingTrack | undefined;
}

function hexKey(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function trackKey(t: FullTrackName): string {
  return [...t.namespace, t.name].map(hexKey).join(".");
}

function isSessionNamespace(ns: TrackNamespace): boolean {
  const f = ns[0];
  return (
    f !== undefined &&
    f.byteLength === SESSION_NAMESPACE.byteLength &&
    f.every((v, i) => v === SESSION_NAMESPACE[i])
  );
}

function formatTrack(t: FullTrackName): string {
  const d = new TextDecoder();
  return sanitize(
    [...t.namespace.map((f) => d.decode(f)), d.decode(t.name)].join("/"),
  );
}

function unexpected(type: varint, where: string): WireError {
  return new WireError(
    SessionErrorCode.UnexpectedMessage,
    `unexpected message type ${type} ${where}`,
  );
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("aborted", "AbortError");
}

// Range filters are rejected, the client does not send MAX_FILTER_RANGES
// (§9.1.6).
function hasRangeFilter(p: MessageParameters): boolean {
  return (
    p.subgroupFilter !== undefined ||
    p.objectIdFilter !== undefined ||
    p.priorityFilter !== undefined ||
    p.objectPropertyFilter !== undefined
  );
}

// Parses a REQUEST_OK that must not carry Track Properties (§9.3).
function parseOkWithoutProperties(body: Uint8Array): RequestOk {
  const m = parseRequestOk(body, PUBLISH_OK_PARAMETERS);
  if (m.trackProperties.length > 0) {
    throw new WireError(
      SessionErrorCode.InvalidField,
      "REQUEST_OK has track properties",
    );
  }
  return m;
}

class NamespaceRequest implements PublishedNamespace {
  readonly trackNamespacePrefix: TrackNamespace;
  readonly request: RequestStream;
  readonly ready: Promise<void>;
  readonly done: Promise<void>;
  expires: varint = 0;
  accepted = false;
  private ended = false;
  private resolveReady!: () => void;
  private rejectReady!: (err: unknown) => void;
  private resolveDone!: () => void;
  private rejectDone!: (err: unknown) => void;
  private onEnd: (ns: NamespaceRequest) => void;

  constructor(
    prefix: TrackNamespace,
    request: RequestStream,
    onEnd: (ns: NamespaceRequest) => void,
  ) {
    this.trackNamespacePrefix = prefix;
    this.request = request;
    this.onEnd = onEnd;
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

  accept(expires: varint) {
    this.accepted = true;
    this.expires = expires;
    this.resolveReady();
  }

  withdraw() {
    this.request.cancel(StreamErrorCode.Cancelled);
    this.end();
  }

  end(err?: unknown) {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.rejectReady(err ?? new MoqError("namespace withdrawn"));
    if (err === undefined) {
      this.resolveDone();
    } else {
      this.rejectDone(err);
    }
    this.onEnd(this);
  }
}

// The publisher role of a session: local tracks, incoming SUBSCRIBE,
// PUBLISH and PUBLISH_NAMESPACE (§5.1, §5.2, §9.8, §9.13).
export class Publisher {
  private ctx: PublisherContext;
  private trackContext: TrackContext;
  private tracks = new Map<string, LocalTrack>();
  private namespaces = new Set<NamespaceRequest>();
  private nextTrackAlias = 0;
  private datagramWriter?: WritableStreamDefaultWriter<Uint8Array>;

  constructor(ctx: PublisherContext) {
    this.ctx = ctx;
    this.trackContext = {
      logger: ctx.logger,
      openStream: (sendOrder) =>
        this.ctx.closeError()
          ? Promise.reject(this.ctx.closeError()!)
          : this.ctx.conn.createUnidirectionalStream({ sendOrder }),
      sendDatagram: (bytes) => this.sendDatagram(bytes),
      publish: (track, options) => this.publish(track, options),
      remove: (track) => {
        const key = trackKey({
          namespace: track.trackNamespace,
          name: track.trackName,
        });
        if (this.tracks.get(key) === track) {
          this.tracks.delete(key);
        }
      },
    };
  }

  createTrack(
    trackNamespace: TrackNamespace,
    trackName: Uint8Array,
    options: TrackOptions,
  ): OutgoingTrack {
    const closeError = this.ctx.closeError();
    if (closeError) {
      throw closeError;
    }
    if (isSessionNamespace(trackNamespace)) {
      throw new MoqError("the .session namespace is reserved");
    }
    const key = trackKey({ namespace: trackNamespace, name: trackName });
    if (this.tracks.has(key)) {
      throw new MoqError("track is already published");
    }
    const track = new LocalTrack(
      trackNamespace,
      trackName,
      options,
      this.trackContext,
    );
    this.tracks.set(key, track);
    return track;
  }

  // Answers a SUBSCRIBE whose Request ID was validated (§9.6, §9.7).
  async handleSubscribe(request: RequestStream, body: Uint8Array) {
    const m = parseSubscribe(body);
    const p = m.parameters;
    const track = this.lookup(m.track);
    if (!track) {
      this.ctx.logger.debug(
        `rejecting request ${m.requestId} for unknown track ${formatTrack(m.track)}`,
      );
      await this.reject(
        request,
        RequestErrorCode.DoesNotExist,
        "track does not exist",
      );
      return;
    }
    if (p.fillParameters !== undefined) {
      await this.reject(
        request,
        RequestErrorCode.NotSupported,
        "fill is not supported",
      );
      return;
    }
    if (hasRangeFilter(p)) {
      await this.reject(
        request,
        RequestErrorCode.InvalidFilter,
        "range filters are not allowed",
      );
      return;
    }
    const sub = new OutgoingSubscription(
      m.requestId,
      this.nextTrackAlias++,
      request,
      track,
    );
    sub.subscriberPriority =
      p.subscriberPriority ?? DEFAULT_SUBSCRIBER_PRIORITY;
    if (p.groupOrder !== undefined) {
      sub.descending = p.groupOrder === WireGroupOrder.Descending;
    }
    sub.setPaused(p.paused ?? false);
    sub.objectTimeout = Number(p.objectDeliveryTimeout ?? 0);
    sub.subgroupTimeout = Number(p.subgroupDeliveryTimeout ?? 0);
    sub.range = resolveLocationFilter(p.locationFilter, track.largestObject);
    const largest = track.largestObject;
    const ok = encodeSubscribeOk({
      trackAlias: sub.trackAlias,
      parameters: largest ? { largestObject: largest } : {},
      trackProperties: p.includeProperties === false ? [] : track.properties,
    });
    this.ctx.logger.debug(
      `accepting request ${m.requestId} for ${formatTrack(m.track)} with track alias ${sub.trackAlias}`,
    );
    request.write(ok).catch(() => {});
    track.subscriptions.add(sub);
    sub.establish();
    this.watch(sub);
    await this.readSubscription(sub);
  }

  // Sends PUBLISH for track and resolves after PUBLISH_OK (§9.8).
  async publish(
    track: LocalTrack,
    options: PublishOptions,
  ): Promise<Publication> {
    this.checkCanRequest(options.signal);
    const requestId = this.ctx.nextRequestId();
    const trackAlias = this.nextTrackAlias++;
    const largest = track.largestObject;
    const name = { namespace: track.trackNamespace, name: track.trackName };
    const message = encodePublish(
      {
        requestId,
        track: name,
        trackAlias,
        parameters: largest ? { largestObject: largest } : {},
        trackProperties: track.properties,
      },
      this.ctx.maxControlMessageSize(),
    );
    const request = await this.openRequest();
    if (track.isClosed) {
      request.cancel(StreamErrorCode.Cancelled);
      throw new MoqError("track is closed");
    }
    const sub = new OutgoingSubscription(requestId, trackAlias, request, track);
    track.subscriptions.add(sub);
    this.ctx.logger.debug(
      `publishing ${formatTrack(name)} with request ${requestId} and track alias ${trackAlias}`,
    );
    request
      .write(message)
      .catch((err) =>
        this.ctx.later(() =>
          sub.cancel(
            StreamErrorCode.Cancelled,
            this.ctx.closeError() ??
              new MoqError("failed to send PUBLISH", { cause: err }),
          ),
        ),
      );
    this.watch(sub);
    this.readSubscription(sub, options).catch((err) => this.ctx.fail(err));
    const signal = options.signal;
    if (signal) {
      const onAbort = () =>
        sub.cancel(StreamErrorCode.Cancelled, abortReason(signal));
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
        sub.done
          .catch(() => {})
          .finally(() => signal.removeEventListener("abort", onAbort));
      }
    }
    await sub.ready;
    return sub;
  }

  // Sends PUBLISH_NAMESPACE and resolves after PUBLISH_NAMESPACE_OK (§9.13).
  async publishNamespace(
    prefix: TrackNamespace,
    options: PublishNamespaceOptions,
  ): Promise<PublishedNamespace> {
    this.checkCanRequest(options.signal);
    if (isSessionNamespace(prefix)) {
      throw new MoqError("the .session namespace is reserved");
    }
    const requestId = this.ctx.nextRequestId();
    const message = encodePublishNamespace(
      { requestId, trackNamespacePrefix: prefix, parameters: {} },
      this.ctx.maxControlMessageSize(),
    );
    const request = await this.openRequest();
    const ns = new NamespaceRequest(prefix, request, (n) =>
      this.namespaces.delete(n),
    );
    this.namespaces.add(ns);
    this.ctx.logger.debug(
      `publishing namespace ${formatTrack({ namespace: prefix, name: new Uint8Array() })} with request ${requestId}`,
    );
    request
      .write(message)
      .catch((err) =>
        this.ctx.later(() =>
          ns.end(
            this.ctx.closeError() ??
              new MoqError("failed to send PUBLISH_NAMESPACE", { cause: err }),
          ),
        ),
      );
    request.writeClosed.catch((err) => {
      if (!request.cancelled) {
        this.ctx.later(() =>
          ns.end(
            this.ctx.closeError() ??
              new MoqError(`request ${requestId} was cancelled`, {
                cause: err,
              }),
          ),
        );
      }
    });
    this.readNamespace(ns, requestId, options).catch((err) =>
      this.ctx.fail(err),
    );
    const signal = options.signal;
    if (signal) {
      const onAbort = () => {
        request.cancel(StreamErrorCode.Cancelled);
        ns.end(abortReason(signal));
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
        ns.done
          .catch(() => {})
          .finally(() => signal.removeEventListener("abort", onAbort));
      }
    }
    await ns.ready;
    return ns;
  }

  // Ends all subscriptions and namespaces when the session closes.
  terminate(err: SessionClosedError) {
    for (const track of this.tracks.values()) {
      for (const sub of [...track.subscriptions]) {
        sub.cancel(StreamErrorCode.SessionClosed, err);
      }
    }
    this.tracks.clear();
    for (const ns of [...this.namespaces]) {
      ns.request.cancel(StreamErrorCode.SessionClosed);
      ns.end(err);
    }
  }

  private sendDatagram(bytes: Uint8Array) {
    if (this.ctx.closeError()) {
      return;
    }
    this.datagramWriter ??= this.ctx.conn.datagrams.writable.getWriter();
    this.datagramWriter.write(bytes).catch(() => {});
  }

  private checkCanRequest(signal?: AbortSignal) {
    const closeError = this.ctx.closeError();
    if (closeError) {
      throw closeError;
    }
    signal?.throwIfAborted();
    if (this.ctx.goingAway()) {
      throw new MoqError("session is going away");
    }
  }

  private async openRequest(): Promise<RequestStream> {
    let stream: BidirectionalStream;
    try {
      stream = await this.ctx.conn.createBidirectionalStream();
    } catch (err) {
      throw this.ctx.closeError() ?? err;
    }
    const request = new RequestStream(stream);
    const closeError = this.ctx.closeError();
    if (closeError) {
      request.cancel(StreamErrorCode.SessionClosed);
      throw closeError;
    }
    return request;
  }

  private lookup(name: FullTrackName): LocalTrack | undefined {
    if (isSessionNamespace(name.namespace)) {
      return undefined;
    }
    const key = trackKey(name);
    const track = this.tracks.get(key);
    if (track) {
      return track;
    }
    let result: OutgoingTrack | undefined;
    try {
      result = this.ctx.onsubscribe(name.namespace, name.name);
    } catch (err) {
      this.ctx.logger.error("onsubscribe handler threw", err);
      return undefined;
    }
    const created = this.tracks.get(key);
    return created !== undefined && created === result ? created : undefined;
  }

  private async reject(request: RequestStream, code: number, reason: string) {
    try {
      await request.write(
        encodeRequestError({
          errorCode: code,
          retryInterval: 0,
          reason,
          details: [],
        }),
      );
    } catch (err) {
      this.ctx.logger.debug("failed to send REQUEST_ERROR", err);
      request.cancel(StreamErrorCode.Cancelled);
      return;
    }
    await request.finish();
    await request.discard();
  }

  // Cancels sub when the subscriber sends STOP_SENDING (§6.4.2.3).
  private watch(sub: OutgoingSubscription) {
    sub.request.writeClosed.catch((err) => {
      if (!sub.request.cancelled) {
        this.ctx.later(() =>
          sub.cancel(
            StreamErrorCode.Cancelled,
            this.ctx.closeError() ??
              (sub.isEstablished
                ? undefined
                : new MoqError(`request ${sub.requestId} was cancelled`, {
                    cause: err,
                  })),
          ),
        );
      }
    });
  }

  // Reads the subscriber's messages on a subscription's request stream.
  // publish is set for subscriptions initiated with PUBLISH.
  private async readSubscription(
    sub: OutgoingSubscription,
    publish?: PublishOptions,
  ) {
    const request = sub.request;
    let receivedGoAway = false;
    for (;;) {
      let frame: ControlMessageFrame | null;
      try {
        frame = await request.read();
      } catch (err) {
        if (err instanceof WireError) {
          throw err;
        }
        if (!request.cancelled) {
          this.ctx.later(() =>
            sub.cancel(
              StreamErrorCode.Cancelled,
              this.ctx.closeError() ??
                (sub.isEstablished
                  ? undefined
                  : new MoqError(`request ${sub.requestId} was reset`, {
                      cause: err,
                    })),
            ),
          );
        }
        return;
      }
      if (request.cancelled) {
        return;
      }
      if (frame === null) {
        if (!sub.isEstablished) {
          sub.cancel(
            StreamErrorCode.Cancelled,
            new MoqError(
              `subscriber closed request ${sub.requestId} before responding`,
            ),
          );
        }
        return;
      }
      switch (frame.type) {
        case ControlMessageType.GoAway: {
          if (!publish) {
            throw new WireError(
              SessionErrorCode.ProtocolViolation,
              `received GOAWAY on incoming request ${sub.requestId}`,
            );
          }
          if (receivedGoAway) {
            throw new WireError(
              SessionErrorCode.UnexpectedMessage,
              `received a second GOAWAY on request ${sub.requestId}`,
            );
          }
          receivedGoAway = true;
          const m = parseGoAway(frame.body);
          this.ctx.logger.info(
            `received GOAWAY on request ${sub.requestId} to ${formatGoAwayUri(m.newSessionUri)} with timeout ${m.timeout} ms`,
          );
          try {
            publish.ongoaway?.(m.newSessionUri, m.timeout);
          } catch (err) {
            this.ctx.logger.error("ongoaway handler threw", err);
          }
          break;
        }
        case ControlMessageType.RequestOk: {
          if (!publish || sub.isEstablished) {
            throw unexpected(frame.type, `on request ${sub.requestId}`);
          }
          const m = parseOkWithoutProperties(frame.body);
          sub.expires = m.parameters.expires ?? 0;
          sub.range = resolveLocationFilter(
            { type: LocationFilterType.NextObject },
            sub.track.largestObject,
          );
          this.ctx.logger.debug(`request ${sub.requestId} established`);
          sub.establish();
          break;
        }
        case ControlMessageType.RequestError: {
          if (!publish || sub.isEstablished) {
            throw unexpected(frame.type, `on request ${sub.requestId}`);
          }
          const err = new PublishError(parseRequestError(frame.body));
          this.ctx.logger.info(
            `request ${sub.requestId} failed: ${err.message}`,
          );
          sub.close(err);
          await request.finish();
          break;
        }
        case ControlMessageType.RequestUpdate: {
          if (!sub.isEstablished) {
            throw unexpected(frame.type, `on request ${sub.requestId}`);
          }
          await this.handleUpdate(sub, frame.body);
          break;
        }
        default:
          throw unexpected(frame.type, `on request ${sub.requestId}`);
      }
    }
  }

  // Applies a REQUEST_UPDATE from the subscriber (§9.5.1).
  private async handleUpdate(sub: OutgoingSubscription, body: Uint8Array) {
    const m = parseRequestUpdate(body, SUBSCRIPTION_UPDATE_PARAMETERS);
    this.ctx.checkPeerRequestId(m.requestId);
    if (!sub.active) {
      return;
    }
    const p = m.parameters;
    let failure: [number, string] | undefined;
    if (p.fillParameters !== undefined) {
      failure = [RequestErrorCode.NotSupported, "fill is not supported"];
    } else if (hasRangeFilter(p)) {
      failure = [
        RequestErrorCode.InvalidFilter,
        "range filters are not allowed",
      ];
    }
    if (failure) {
      const [code, reason] = failure;
      this.ctx.logger.debug(
        `update ${m.requestId} of request ${sub.requestId} failed: ${reason}`,
      );
      await sub.request
        .write(
          encodeRequestError({
            errorCode: code,
            retryInterval: 0,
            reason,
            details: [],
          }),
        )
        .catch(() => {});
      void sub.finish(PublishDoneCode.UpdateFailed, reason);
      return;
    }
    if (p.subscriberPriority !== undefined) {
      sub.setSubscriberPriority(p.subscriberPriority);
    }
    if (p.objectDeliveryTimeout !== undefined) {
      sub.objectTimeout = Number(p.objectDeliveryTimeout);
    }
    if (p.subgroupDeliveryTimeout !== undefined) {
      sub.subgroupTimeout = Number(p.subgroupDeliveryTimeout);
    }
    if (p.locationFilter !== undefined) {
      sub.range = resolveLocationFilter(
        p.locationFilter,
        sub.track.largestObject,
      );
    }
    if (p.paused !== undefined) {
      sub.setPaused(p.paused);
    }
    const largest = sub.track.largestObject;
    await sub.request
      .write(
        encodeRequestOk({
          parameters: largest ? { largestObject: largest } : {},
          trackProperties: [],
        }),
      )
      .catch(() => {});
  }

  // Reads the subscriber's messages on a PUBLISH_NAMESPACE request stream.
  private async readNamespace(
    ns: NamespaceRequest,
    requestId: varint,
    options: PublishNamespaceOptions,
  ) {
    const request = ns.request;
    let receivedGoAway = false;
    for (;;) {
      let frame: ControlMessageFrame | null;
      try {
        frame = await request.read();
      } catch (err) {
        if (err instanceof WireError) {
          throw err;
        }
        if (!request.cancelled) {
          this.ctx.later(() =>
            ns.end(
              this.ctx.closeError() ??
                new MoqError(`request ${requestId} was cancelled`, {
                  cause: err,
                }),
            ),
          );
        }
        return;
      }
      if (request.cancelled) {
        return;
      }
      if (frame === null) {
        if (!ns.accepted) {
          ns.end(
            new MoqError(
              `subscriber closed request ${requestId} before responding`,
            ),
          );
        }
        await request.finish();
        return;
      }
      switch (frame.type) {
        case ControlMessageType.GoAway: {
          if (receivedGoAway) {
            throw new WireError(
              SessionErrorCode.UnexpectedMessage,
              `received a second GOAWAY on request ${requestId}`,
            );
          }
          receivedGoAway = true;
          const m = parseGoAway(frame.body);
          this.ctx.logger.info(
            `received GOAWAY on request ${requestId} to ${formatGoAwayUri(m.newSessionUri)} with timeout ${m.timeout} ms`,
          );
          try {
            options.ongoaway?.(m.newSessionUri, m.timeout);
          } catch (err) {
            this.ctx.logger.error("ongoaway handler threw", err);
          }
          break;
        }
        case ControlMessageType.RequestOk: {
          if (ns.accepted) {
            throw unexpected(frame.type, `on request ${requestId}`);
          }
          const m = parseOkWithoutProperties(frame.body);
          this.ctx.logger.debug(`namespace request ${requestId} accepted`);
          ns.accept(m.parameters.expires ?? 0);
          break;
        }
        case ControlMessageType.RequestError: {
          if (ns.accepted) {
            throw unexpected(frame.type, `on request ${requestId}`);
          }
          const err = new PublishError(parseRequestError(frame.body));
          this.ctx.logger.info(`request ${requestId} failed: ${err.message}`);
          ns.end(err);
          await request.finish();
          break;
        }
        default:
          throw unexpected(frame.type, `on request ${requestId}`);
      }
    }
  }
}
