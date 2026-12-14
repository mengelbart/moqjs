import { TruncatedError } from "./wire/buffer";
import { ControlStreamReader } from "./control_stream";
import { IncomingTrack, NamespaceRequest, TracksRequest } from "./discovery";
import type {
  DiscoveryContext,
  NamespaceSubscription,
  TracksSubscription,
} from "./discovery";
import {
  FetchError,
  MoqError,
  ProtocolError,
  RequestUpdateError,
  SessionClosedError,
  SubscribeError,
  TrackStatusError,
} from "./errors";
import { TrackFetch, fetchRange } from "./fetch";
import type { Fetch, FetchContext, FetchOptions, FillOptions } from "./fetch";
import {
  formatGoAwayUri,
  formatUrlOrigin,
  noopLogger,
  sanitize,
} from "./logger";
import type { Logger } from "./logger";
import type { OutgoingTrack, TrackOptions } from "./published_track";
import { Publisher } from "./publisher";
import type { PublishNamespaceOptions, PublishedNamespace } from "./publisher";
import { RequestStream } from "./request_stream";
import { StreamReader } from "./stream_reader";
import { SubgroupStream } from "./subgroup_stream";
import {
  GroupOrder,
  PUBLISH_DONE_TIMEOUT_MS,
  TrackSubscription,
  toObjectStatus,
} from "./subscription";
import type {
  MoqObject,
  SubscribeFilter,
  SubscribeOptions,
  Subscription,
  SubscriptionContext,
  UpdateOptions,
} from "./subscription";
import { MAX_VI64, normalize } from "./wire/vi64";
import type { TrackStatus, TrackStatusOptions } from "./track_status";
import type { varint } from "./wire/vi64";
import {
  ControlMessageType,
  MOQT_PROTOCOL,
  REQUEST_MESSAGE_TYPES,
  encodeSetup,
  parseGoAway,
} from "./wire/control";
import type { SetupOptions } from "./wire/control";
import { SessionErrorCode, WireError } from "./wire/errors";
import { encodeFetch, parseFetchOk, readFetchHeader } from "./wire/fetch";
import { DEFAULT_MAX_CONTROL_MESSAGE_SIZE } from "./wire/framing";
import type { ControlMessageFrame } from "./wire/framing";
import { greaseKeyValuePairs } from "./wire/grease";
import { isOddType } from "./wire/key_value";
import {
  encodeSubscribeNamespace,
  encodeSubscribeTracks,
} from "./wire/namespace";
import type { NamespaceRequest as NamespaceRequestMessage } from "./wire/namespace";
import { parseDatagram, readSubgroupHeader } from "./wire/objects";
import type { SubgroupHeader } from "./wire/objects";
import {
  GroupOrder as WireGroupOrder,
  LocationFilterType,
} from "./wire/parameters";
import type { LocationFilter, MessageParameters } from "./wire/parameters";
import type {
  FullTrackName,
  Location,
  TrackNamespace,
} from "./wire/primitives";
import {
  RequestErrorCode,
  StreamErrorCode,
  encodeRequestError,
  encodeRequestUpdate,
  encodeSubscribe,
  encodeTrackStatus,
  parsePublish,
  parsePublishDone,
  parsePublishStateNotify,
  parseRequestError,
  parseRequestId,
  parseRequestOk,
  parseSubscribeOk,
  parseTrackStatusOk,
} from "./wire/request";
import type { Publish } from "./wire/request";
import { StreamType, isSubgroupHeaderType } from "./wire/streams";
import type {
  BidirectionalStream,
  ReceiveStream,
  SendStream,
  Transport,
  TransportOptions,
} from "./webtransport";

const DEFAULT_IMPLEMENTATION = "moqjs";

// Time a data stream with an unknown Track Alias waits for SUBSCRIBE_OK.
export const UNKNOWN_TRACK_ALIAS_TIMEOUT_MS = 1000;

// Track Aliases of ended subscriptions remembered to drop late data quickly.
const MAX_ENDED_ALIASES = 1024;

export interface ConnectOptions {
  // SHA-256 hashes of the server certificate, as base64 strings or raw bytes.
  serverCertificateHashes?: (string | BufferSource)[];
  logger?: Logger;
  // Aborting rejects a pending connect or closes the session.
  signal?: AbortSignal;
  // Value of the MOQT_IMPLEMENTATION setup option, empty to omit it.
  implementation?: string;
  // Adds random greased Setup Options (§13) to SETUP.
  grease?: boolean;
  // Called on GOAWAY with the URI to migrate to, empty for the current one,
  // and the server's timeout in milliseconds, 0 if none.
  ongoaway?: (newSessionUri: string, timeout: varint) => void;
  // Called on SUBSCRIBE for a track not created with createTrack. Returning
  // a track created with createTrack accepts the subscription, undefined
  // rejects it with DOES_NOT_EXIST.
  onsubscribe?: (
    trackNamespace: TrackNamespace,
    trackName: Uint8Array,
  ) => OutgoingTrack | undefined;
}

export interface SessionCloseInfo {
  code: number;
  reason: string;
}

function base64ToBytes(base64: string): Uint8Array {
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("aborted", "AbortError");
}

// Rejects with the abort reason if signal aborts before p settles.
function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return p;
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() =>
      signal.removeEventListener("abort", onAbort),
    );
  });
}

// Session termination code for an error that ends the session.
function closeCode(err: unknown): number {
  if (err instanceof WireError) {
    return err.code;
  }
  if (err instanceof ProtocolError) {
    return SessionErrorCode.ProtocolViolation;
  }
  return SessionErrorCode.InternalError;
}

// Maps a control stream read failure to the error that closes the session.
function controlStreamError(err: unknown): unknown {
  if (err instanceof WireError) {
    return err;
  }
  const message =
    err instanceof TruncatedError
      ? "control stream closed by peer"
      : "control stream failed";
  return new WireError(SessionErrorCode.ClosedControlStream, message, {
    cause: err,
  });
}

function toBytes(v: string | Uint8Array): Uint8Array {
  return typeof v === "string" ? new TextEncoder().encode(v) : v;
}

function sameTrack(a: FullTrackName, b: FullTrackName): boolean {
  const eq = (x: Uint8Array, y: Uint8Array) =>
    x.byteLength === y.byteLength && x.every((v, i) => v === y[i]);
  return (
    eq(a.name, b.name) &&
    a.namespace.length === b.namespace.length &&
    a.namespace.every((f, i) => eq(f, b.namespace[i]!))
  );
}

function formatTrack(t: FullTrackName): string {
  const d = new TextDecoder();
  return sanitize(
    [...t.namespace.map((f) => d.decode(f)), d.decode(t.name)].join("/"),
  );
}

function toLocationFilter(f: SubscribeFilter): LocationFilter {
  switch (f.type) {
    case "next-object":
      return { type: LocationFilterType.NextObject };
    case "latest-group":
      return { type: LocationFilterType.RelativeStart, startGroup: 1 };
    case "relative-start":
      return {
        type: LocationFilterType.RelativeStart,
        startGroup: f.startGroup,
      };
    case "absolute-start":
      return {
        type: LocationFilterType.AbsoluteStart,
        start: { group: f.startGroup, object: f.startObject },
      };
    case "absolute-start-group-end":
      return {
        type: LocationFilterType.AbsoluteStartGroupEnd,
        start: { group: f.startGroup, object: f.startObject },
        endGroup: f.endGroup,
      };
    case "absolute-range":
      return {
        type: LocationFilterType.AbsoluteRange,
        start: { group: f.startGroup, object: f.startObject },
        end: { group: f.endGroup, object: f.endObject },
      };
  }
}

function subscribeParameters(options: SubscribeOptions): MessageParameters {
  const params: MessageParameters = {};
  if (options.priority !== undefined) {
    params.subscriberPriority = options.priority;
  }
  if (options.groupOrder === GroupOrder.Ascending) {
    params.groupOrder = WireGroupOrder.Ascending;
  } else if (options.groupOrder === GroupOrder.Descending) {
    params.groupOrder = WireGroupOrder.Descending;
  }
  if (options.filter) {
    params.locationFilter = toLocationFilter(options.filter);
  }
  if (options.paused) {
    params.paused = true;
  }
  if (options.fill) {
    params.fillParameters = fillParameters(options.fill);
  }
  return params;
}

function updateParameters(options: UpdateOptions): MessageParameters {
  const params: MessageParameters = {};
  if (options.paused !== undefined) {
    params.paused = options.paused;
  }
  if (options.priority !== undefined) {
    params.subscriberPriority = options.priority;
  }
  if (options.filter === null) {
    params.locationFilter = { type: LocationFilterType.None };
  } else if (options.filter) {
    params.locationFilter = toLocationFilter(options.filter);
  }
  return params;
}

function fillParameters(f: FillOptions): MessageParameters {
  const params: MessageParameters = {
    groupOrder:
      f.groupOrder === GroupOrder.Descending
        ? WireGroupOrder.Descending
        : WireGroupOrder.Ascending,
  };
  if (f.priority !== undefined) {
    params.subscriberPriority = f.priority;
  }
  if (f.filter) {
    params.locationFilter = toLocationFilter(f.filter);
  }
  if (f.fillTimeout !== undefined) {
    params.fillTimeout = f.fillTimeout;
  }
  return params;
}

function fetchParameters(o: FetchOptions): MessageParameters {
  const params: MessageParameters = {};
  if (o.priority !== undefined) {
    params.subscriberPriority = o.priority;
  }
  if (o.groupOrder === GroupOrder.Ascending) {
    params.groupOrder = WireGroupOrder.Ascending;
  } else if (o.groupOrder === GroupOrder.Descending) {
    params.groupOrder = WireGroupOrder.Descending;
  }
  const start = o.start ?? { group: 0, object: 0 };
  if (o.end?.object !== undefined) {
    params.locationFilter = {
      type: LocationFilterType.AbsoluteRange,
      start,
      end: { group: o.end.group, object: o.end.object },
    };
  } else if (o.end) {
    params.locationFilter = {
      type: LocationFilterType.AbsoluteStartGroupEnd,
      start,
      endGroup: o.end.group,
    };
  } else if (o.start) {
    params.locationFilter = { type: LocationFilterType.AbsoluteStart, start };
  }
  if (o.fillTimeout !== undefined) {
    params.fillTimeout = o.fillTimeout;
  }
  return params;
}

function unexpected(type: varint, where: string): WireError {
  return new WireError(
    SessionErrorCode.UnexpectedMessage,
    `unexpected message type ${type} ${where}`,
  );
}

function checkProtocol(conn: Transport, logger: Logger) {
  const protocol = conn.protocol;
  if (protocol === undefined || protocol === "") {
    logger.warn(`server did not confirm ${MOQT_PROTOCOL}, continuing`);
    return;
  }
  if (protocol !== MOQT_PROTOCOL) {
    throw new ProtocolError(
      `server selected protocol ${sanitize(protocol)}, expected ${MOQT_PROTOCOL}`,
    );
  }
}

// A MoQ Transport session in the subscriber and publisher roles.
export class Session {
  // Resolves when either side closes the session, rejects with a
  // SessionClosedError if it fails locally or the transport is lost.
  readonly closed: Promise<SessionCloseInfo>;
  // Called on GOAWAY with the URI to migrate to, empty for the current one,
  // and the server's timeout in milliseconds. The session is closed instead
  // if unset.
  ongoaway?: (newSessionUri: string, timeout: varint) => void;
  // Called on SUBSCRIBE for a track not created with createTrack. Returning
  // a track created with createTrack accepts the subscription, undefined
  // rejects it with DOES_NOT_EXIST.
  onsubscribe?: (
    trackNamespace: TrackNamespace,
    trackName: Uint8Array,
  ) => OutgoingTrack | undefined;
  private conn: Transport;
  private controlWriter: WritableStreamDefaultWriter<Uint8Array>;
  private logger: Logger;
  private peerControlStream?: ControlStreamReader;
  private serverSetup?: SetupOptions;
  private receivedGoAway = false;
  private nextRequestId = 0;
  private peerRequestIds = new Set<varint>();
  private subscriptions = new Set<TrackSubscription>();
  // Established subscriptions by Track Alias.
  private aliases = new Map<varint, TrackSubscription[]>();
  // Data streams waiting for their Track Alias to be established.
  private aliasWaiters = new Map<varint, Set<() => void>>();
  // Aliases whose subscriptions all ended, oldest first.
  private endedAliases = new Set<varint>();
  private subscriptionContext: SubscriptionContext;
  // Fetches and subscription fills by Request ID.
  private fetches = new Map<varint, TrackFetch>();
  private fetchContext: FetchContext;
  // Open SUBSCRIBE_NAMESPACE and SUBSCRIBE_TRACKS requests by Request ID.
  private discoveries = new Map<varint, NamespaceRequest | TracksRequest>();
  private discoveryContext: DiscoveryContext;
  private publisher: Publisher;
  private closeError?: SessionClosedError;
  private resolveClosed!: (info: SessionCloseInfo) => void;
  private rejectClosed!: (err: unknown) => void;
  private established: Promise<SetupOptions>;
  private resolveEstablished!: (setup: SetupOptions) => void;
  private rejectEstablished!: (err: unknown) => void;

  private constructor(
    conn: Transport,
    controlStream: SendStream,
    options: ConnectOptions,
  ) {
    this.conn = conn;
    this.controlWriter = controlStream.getWriter();
    this.logger = options.logger ?? noopLogger;
    this.ongoaway = options.ongoaway;
    this.onsubscribe = options.onsubscribe;
    this.closed = new Promise((resolve, reject) => {
      this.resolveClosed = resolve;
      this.rejectClosed = reject;
    });
    this.closed.catch(() => {});
    this.established = new Promise((resolve, reject) => {
      this.resolveEstablished = resolve;
      this.rejectEstablished = reject;
    });
    this.established.catch(() => {});
    this.subscriptionContext = {
      logger: this.logger,
      remove: (sub) => this.removeSubscription(sub),
      maxRequestUpdates: () => this.serverSetup?.maxRequestUpdates ?? 0,
      encodeUpdate: (sub, options) => this.encodeUpdate(sub, options),
    };
    this.fetchContext = {
      logger: this.logger,
      remove: (f) => {
        if (this.fetches.get(f.requestId) === f) {
          this.fetches.delete(f.requestId);
        }
      },
    };
    this.discoveryContext = {
      logger: this.logger,
      closeError: () => this.closeError,
      afterTransportEvents: (f) => this.afterTransportEvents(f),
      remove: (req) => this.discoveries.delete(req.requestId),
    };
    this.publisher = new Publisher({
      logger: this.logger,
      conn,
      nextRequestId: () => {
        const id = this.nextRequestId;
        this.nextRequestId += 2;
        return id;
      },
      checkPeerRequestId: (id) => this.checkPeerRequestId(id),
      maxControlMessageSize: () => this.peerMaxControlMessageSize,
      closeError: () => this.closeError,
      goingAway: () => this.receivedGoAway,
      fail: (err) => this.afterTransportEvents(() => this.fail(err)),
      later: (f) => this.afterTransportEvents(f),
      onsubscribe: (ns, name) => this.onsubscribe?.(ns, name),
    });

    conn.closed.then(
      (info) =>
        this.terminate(
          new SessionClosedError(
            info.closeCode ?? SessionErrorCode.NoError,
            info.reason ?? "",
          ),
          true,
        ),
      (err) =>
        this.terminate(
          new SessionClosedError(SessionErrorCode.NoError, "transport closed", {
            cause: err,
          }),
          false,
        ),
    );
    this.readIncomingStreams().catch((err) =>
      this.logger.debug("incoming stream loop ended", err),
    );
    this.readIncomingRequests().catch((err) =>
      this.logger.debug("incoming request loop ended", err),
    );
    this.readDatagrams().catch((err) =>
      this.logger.debug("datagram loop ended", err),
    );
  }

  // Connects to a MoQ relay or publisher and exchanges SETUP messages.
  static async connect(
    url: string | URL,
    options: ConnectOptions = {},
  ): Promise<Session> {
    const logger = options.logger ?? noopLogger;
    const signal = options.signal;
    signal?.throwIfAborted();

    const wtOptions: TransportOptions = { protocols: [MOQT_PROTOCOL] };
    if (options.serverCertificateHashes) {
      wtOptions.serverCertificateHashes = options.serverCertificateHashes.map(
        (h) => ({
          algorithm: "sha-256",
          value: typeof h === "string" ? base64ToBytes(h) : h,
        }),
      );
    }
    logger.info(`connecting to ${formatUrlOrigin(url)}`);
    const conn: Transport = new WebTransport(url, wtOptions);
    let session: Session | undefined;
    try {
      await abortable(conn.ready, signal);
      logger.debug(`WebTransport ready with protocol ${conn.protocol}`);
      checkProtocol(conn, logger);
      const control = await abortable(
        conn.createUnidirectionalStream(),
        signal,
      );
      session = new Session(conn, control, options);
      await abortable(
        session.setup(
          options.implementation ?? DEFAULT_IMPLEMENTATION,
          options.grease ?? false,
        ),
        signal,
      );
    } catch (err) {
      const code =
        err instanceof ProtocolError
          ? closeCode(err)
          : SessionErrorCode.NoError;
      const reason = err instanceof ProtocolError ? err.message : "";
      if (session) {
        session.terminate(
          new SessionClosedError(code, reason, { cause: err }),
          false,
        );
      } else {
        try {
          conn.close({ closeCode: code, reason });
        } catch {
          // transport already closed
        }
      }
      logger.warn("failed to set up session", err);
      throw err;
    }
    logger.info("session established");

    if (signal) {
      const s = session;
      const onAbort = () => s.close();
      signal.addEventListener("abort", onAbort, { once: true });
      s.closed
        .catch(() => {})
        .finally(() => signal.removeEventListener("abort", onAbort));
    }
    return session;
  }

  // Setup Options from the server's SETUP.
  get peerSetup(): SetupOptions {
    return this.serverSetup ?? {};
  }

  // Closes the session and fails open subscriptions with SessionClosedError.
  close(code: number = SessionErrorCode.NoError, reason = "") {
    this.terminate(new SessionClosedError(code, reason), true);
  }

  // Subscribes to a track. Strings are encoded as UTF-8. Resolves after
  // SUBSCRIBE_OK, rejects with SubscribeError on REQUEST_ERROR.
  async subscribe(
    trackNamespace: (string | Uint8Array)[],
    trackName: string | Uint8Array,
    options: SubscribeOptions = {},
  ): Promise<Subscription> {
    if (this.closeError) {
      throw this.closeError;
    }
    options.signal?.throwIfAborted();
    if (this.receivedGoAway) {
      throw new MoqError("session is going away");
    }
    const track: FullTrackName = {
      namespace: trackNamespace.map(toBytes),
      name: toBytes(trackName),
    };
    const requestId = this.nextRequestId;
    const message = encodeSubscribe(
      { requestId, track, parameters: subscribeParameters(options) },
      this.peerMaxControlMessageSize,
    );
    this.nextRequestId += 2;

    let stream: BidirectionalStream;
    try {
      stream = await this.conn.createBidirectionalStream();
    } catch (err) {
      throw (this.closeError as SessionClosedError | undefined) ?? err;
    }
    const request = new RequestStream(stream);
    const sub = new TrackSubscription(
      requestId,
      track.namespace,
      track.name,
      request,
      this.subscriptionContext,
    );
    // The session may have closed while the stream was opened.
    const closeError = this.closeError as SessionClosedError | undefined;
    if (closeError) {
      request.cancel(StreamErrorCode.SessionClosed);
      throw closeError;
    }
    this.subscriptions.add(sub);
    if (options.fill) {
      this.startFill(sub, options);
    }
    this.logger.debug(
      `subscribing to ${formatTrack(track)} with request ${requestId}`,
    );
    request
      .write(message)
      .catch((err) =>
        this.afterTransportEvents(() =>
          sub.fail(
            this.closeError ??
              new MoqError("failed to send SUBSCRIBE", { cause: err }),
          ),
        ),
      );
    this.runSubscription(sub, track, options).catch((err) =>
      this.afterTransportEvents(() => this.fail(err)),
    );

    const signal = options.signal;
    if (signal) {
      const onAbort = () => sub.cancel(abortReason(signal));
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

  // Fetches past objects of a track (§3.2). Strings are encoded as UTF-8.
  // Resolves after FETCH_OK, rejects with FetchError on REQUEST_ERROR.
  async fetch(
    trackNamespace: (string | Uint8Array)[],
    trackName: string | Uint8Array,
    options: FetchOptions = {},
  ): Promise<Fetch> {
    if (this.closeError) {
      throw this.closeError;
    }
    options.signal?.throwIfAborted();
    if (this.receivedGoAway) {
      throw new MoqError("session is going away");
    }
    const track: FullTrackName = {
      namespace: trackNamespace.map(toBytes),
      name: toBytes(trackName),
    };
    const requestId = this.nextRequestId;
    const message = encodeFetch(
      { requestId, track, parameters: fetchParameters(options) },
      this.peerMaxControlMessageSize,
    );
    this.nextRequestId += 2;

    let stream: BidirectionalStream;
    try {
      stream = await this.conn.createBidirectionalStream();
    } catch (err) {
      throw (this.closeError as SessionClosedError | undefined) ?? err;
    }
    const request = new RequestStream(stream);
    const f = new TrackFetch(
      requestId,
      track.namespace,
      track.name,
      request,
      options.groupOrder,
      this.fetchContext,
    );
    // The session may have closed while the stream was opened.
    const closeError = this.closeError as SessionClosedError | undefined;
    if (closeError) {
      request.cancel(StreamErrorCode.SessionClosed);
      throw closeError;
    }
    this.fetches.set(requestId, f);
    this.logger.debug(
      `fetching from ${formatTrack(track)} with request ${requestId}`,
    );
    request
      .write(message)
      .catch((err) =>
        this.afterTransportEvents(() =>
          f.fail(
            this.closeError ??
              new MoqError("failed to send FETCH", { cause: err }),
          ),
        ),
      );
    this.runFetch(f, options).catch((err) =>
      this.afterTransportEvents(() => this.fail(err)),
    );

    const signal = options.signal;
    if (signal) {
      const onAbort = () => f.abort(abortReason(signal));
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
        f.done
          .catch(() => {})
          .finally(() => signal.removeEventListener("abort", onAbort));
      }
    }
    await f.ready;
    return f;
  }

  // Queries the status of a track with TRACK_STATUS. Strings are encoded as
  // UTF-8. Rejects with TrackStatusError on REQUEST_ERROR.
  async trackStatus(
    trackNamespace: (string | Uint8Array)[],
    trackName: string | Uint8Array,
    options: TrackStatusOptions = {},
  ): Promise<TrackStatus> {
    if (this.closeError) {
      throw this.closeError;
    }
    const signal = options.signal;
    signal?.throwIfAborted();
    if (this.receivedGoAway) {
      throw new MoqError("session is going away");
    }
    const track: FullTrackName = {
      namespace: trackNamespace.map(toBytes),
      name: toBytes(trackName),
    };
    const parameters: MessageParameters = {};
    if (options.includeProperties !== undefined) {
      parameters.includeProperties = options.includeProperties;
    }
    const requestId = this.nextRequestId;
    const message = encodeTrackStatus(
      { requestId, track, parameters },
      this.peerMaxControlMessageSize,
    );
    this.nextRequestId += 2;

    let stream: BidirectionalStream;
    try {
      stream = await this.conn.createBidirectionalStream();
    } catch (err) {
      throw (this.closeError as SessionClosedError | undefined) ?? err;
    }
    const request = new RequestStream(stream);
    const closeError = this.closeError as SessionClosedError | undefined;
    if (closeError) {
      request.cancel(StreamErrorCode.SessionClosed);
      throw closeError;
    }
    this.logger.debug(
      `requesting status of ${formatTrack(track)} with request ${requestId}`,
    );

    return new Promise<TrackStatus>((resolve, reject) => {
      const onAbort = () => {
        request.cancel(StreamErrorCode.Cancelled);
        reject(abortReason(signal!));
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      const fail = (err: Error) =>
        this.afterTransportEvents(() => reject(this.closeError ?? err));
      request
        .write(message)
        .then(() => request.finish())
        .catch((err) =>
          fail(new MoqError("failed to send TRACK_STATUS", { cause: err })),
        );
      this.runTrackStatus(request, requestId, resolve, fail)
        .catch((err) =>
          this.afterTransportEvents(() => {
            this.fail(err);
            reject(
              this.closeError ??
                new MoqError(`request ${requestId} failed`, { cause: err }),
            );
          }),
        )
        .finally(() => signal?.removeEventListener("abort", onAbort));
    });
  }

  // Subscribes to the namespaces matching a Track Namespace Prefix with
  // SUBSCRIBE_NAMESPACE (§4.2). Resolves after REQUEST_OK, rejects with
  // SubscribeError on REQUEST_ERROR.
  subscribeNamespace(
    prefix: (string | Uint8Array)[],
    options: Pick<SubscribeOptions, "signal" | "ongoaway"> = {},
  ): Promise<NamespaceSubscription> {
    return this.discover(prefix, options, NamespaceRequest, (m) =>
      encodeSubscribeNamespace(m, this.peerMaxControlMessageSize),
    );
  }

  // Asks the publisher to offer the tracks in namespaces matching a Track
  // Namespace Prefix with SUBSCRIBE_TRACKS (§3.6). priority, groupOrder and
  // filter are the initial parameters of the offered subscriptions. Resolves
  // after REQUEST_OK, rejects with SubscribeError on REQUEST_ERROR.
  subscribeTracks(
    prefix: (string | Uint8Array)[],
    options: SubscribeOptions = {},
  ): Promise<TracksSubscription> {
    return this.discover(prefix, options, TracksRequest, (m) =>
      encodeSubscribeTracks(m, this.peerMaxControlMessageSize),
    );
  }

  // Sends a SUBSCRIBE_NAMESPACE or SUBSCRIBE_TRACKS on a new request stream.
  private async discover<R extends NamespaceRequest | TracksRequest>(
    prefix: (string | Uint8Array)[],
    options: SubscribeOptions,
    Request: new (
      requestId: varint,
      prefix: TrackNamespace,
      request: RequestStream,
      ctx: DiscoveryContext,
    ) => R,
    encode: (m: NamespaceRequestMessage) => Uint8Array,
  ): Promise<R> {
    if (this.closeError) {
      throw this.closeError;
    }
    options.signal?.throwIfAborted();
    if (this.receivedGoAway) {
      throw new MoqError("session is going away");
    }
    const ns = prefix.map(toBytes);
    const requestId = this.nextRequestId;
    const message = encode({
      requestId,
      prefix: ns,
      parameters: subscribeParameters(options),
    });
    this.nextRequestId += 2;

    let stream: BidirectionalStream;
    try {
      stream = await this.conn.createBidirectionalStream();
    } catch (err) {
      throw (this.closeError as SessionClosedError | undefined) ?? err;
    }
    const request = new RequestStream(stream);
    const req = new Request(requestId, ns, request, this.discoveryContext);
    // The session may have closed while the stream was opened.
    const closeError = this.closeError as SessionClosedError | undefined;
    if (closeError) {
      request.cancel(StreamErrorCode.SessionClosed);
      throw closeError;
    }
    this.discoveries.set(requestId, req);
    this.logger.debug(
      `sending request ${requestId} for namespace prefix ${formatTrack({ namespace: ns, name: new Uint8Array() })}`,
    );
    request
      .write(message)
      .catch((err) =>
        this.afterTransportEvents(() =>
          req.close(
            this.closeError ??
              new MoqError("failed to send request", { cause: err }),
          ),
        ),
      );
    req
      .run(options.ongoaway)
      .catch((err) => this.afterTransportEvents(() => this.fail(err)));

    const signal = options.signal;
    if (signal) {
      const onAbort = () => req.cancel(abortReason(signal));
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
        req.done
          .catch(() => {})
          .finally(() => signal.removeEventListener("abort", onAbort));
      }
    }
    await req.ready;
    return req;
  }

  // Creates a track to publish. Strings are encoded as UTF-8. Incoming
  // SUBSCRIBE requests for it are accepted until it is closed.
  createTrack(
    trackNamespace: (string | Uint8Array)[],
    trackName: string | Uint8Array,
    options: TrackOptions = {},
  ): OutgoingTrack {
    return this.publisher.createTrack(
      trackNamespace.map(toBytes),
      toBytes(trackName),
      options,
    );
  }

  // Advertises a track namespace prefix with PUBLISH_NAMESPACE. Resolves
  // after PUBLISH_NAMESPACE_OK, rejects with PublishError on REQUEST_ERROR.
  publishNamespace(
    trackNamespacePrefix: (string | Uint8Array)[],
    options: PublishNamespaceOptions = {},
  ): Promise<PublishedNamespace> {
    return this.publisher.publishNamespace(
      trackNamespacePrefix.map(toBytes),
      options,
    );
  }

  // Message size limit from the server's SETUP.
  private get peerMaxControlMessageSize(): number {
    return Number(
      this.serverSetup?.maxControlMessageSize ??
        DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
    );
  }

  // Encodes a REQUEST_UPDATE for sub with the next Request ID (§9.5).
  private encodeUpdate(
    sub: TrackSubscription,
    options: UpdateOptions,
  ): Uint8Array {
    const requestId = this.nextRequestId;
    const message = encodeRequestUpdate(
      { requestId, parameters: updateParameters(options) },
      this.peerMaxControlMessageSize,
    );
    this.nextRequestId += 2;
    this.logger.debug(
      `updating request ${sub.requestId} with request ${requestId}`,
    );
    return message;
  }

  // Reads the responses on a SUBSCRIBE request stream (§6.4.2, §9.7, §9.9).
  private async runSubscription(
    sub: TrackSubscription,
    track: FullTrackName,
    options: SubscribeOptions,
    published = false,
  ) {
    const request = sub.request;
    let phase: "response" | "established" | "done" = published
      ? "established"
      : "response";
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
          this.afterTransportEvents(() =>
            sub.fail(
              this.closeError ??
                new MoqError(`request ${sub.requestId} was reset`, {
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
        if (phase !== "done") {
          sub.fail(
            new MoqError(
              `publisher closed request ${sub.requestId} before ${phase === "response" ? "responding" : "PUBLISH_DONE"}`,
            ),
          );
        }
        await request.finish();
        return;
      }
      switch (frame.type) {
        case ControlMessageType.GoAway: {
          if (published) {
            throw new WireError(
              SessionErrorCode.ProtocolViolation,
              `received GOAWAY on PUBLISH request ${sub.requestId}`,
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
          this.logger.info(
            `received GOAWAY on request ${sub.requestId} to ${formatGoAwayUri(m.newSessionUri)} with timeout ${m.timeout} ms`,
          );
          try {
            options.ongoaway?.(m.newSessionUri, m.timeout);
          } catch (err) {
            this.logger.error("ongoaway handler threw", err);
          }
          break;
        }
        case ControlMessageType.SubscribeOk: {
          if (phase !== "response") {
            throw unexpected(frame.type, `on request ${sub.requestId}`);
          }
          phase = "established";
          const m = parseSubscribeOk(frame.body);
          this.registerAlias(m.trackAlias, sub, track);
          this.logger.debug(
            `request ${sub.requestId} established with track alias ${m.trackAlias}`,
          );
          sub.onSubscribeOk(m);
          this.wakeAliasWaiters(m.trackAlias);
          break;
        }
        case ControlMessageType.RequestError: {
          if (phase !== "response") {
            if (!sub.updating) {
              throw unexpected(frame.type, `on request ${sub.requestId}`);
            }
            const err = new RequestUpdateError(parseRequestError(frame.body));
            this.logger.info(
              `update of request ${sub.requestId} failed: ${err.message}`,
            );
            sub.onUpdateError(err);
            break;
          }
          phase = "done";
          const m = parseRequestError(frame.body);
          const err = new SubscribeError(m);
          this.logger.info(`request ${sub.requestId} failed: ${err.message}`);
          sub.fail(err);
          break;
        }
        case ControlMessageType.RequestOk: {
          if (!sub.updating) {
            throw unexpected(frame.type, `on request ${sub.requestId}`);
          }
          const m = parseRequestOk(frame.body);
          if (m.trackProperties.length > 0) {
            throw new WireError(
              SessionErrorCode.InvalidField,
              `REQUEST_OK with track properties on request ${sub.requestId}`,
            );
          }
          this.logger.debug(`update of request ${sub.requestId} succeeded`);
          sub.onUpdateOk(m);
          break;
        }
        case ControlMessageType.PublishDone: {
          if (phase !== "established") {
            throw unexpected(frame.type, `on request ${sub.requestId}`);
          }
          phase = "done";
          const m = parsePublishDone(frame.body);
          this.logger.debug(
            `request ${sub.requestId} done with status ${m.statusCode}: ${sanitize(m.reason)}`,
          );
          sub.onPublishDone(m, PUBLISH_DONE_TIMEOUT_MS);
          break;
        }
        case ControlMessageType.PublishStateNotify: {
          if (phase !== "established") {
            throw unexpected(frame.type, `on request ${sub.requestId}`);
          }
          const m = parsePublishStateNotify(frame.body);
          if (m.largestObject) {
            sub.largestObject = m.largestObject;
          }
          this.logger.debug(
            `request ${sub.requestId} state changed${m.paused !== undefined ? `, paused: ${m.paused}` : ""}`,
          );
          break;
        }
        default:
          throw unexpected(frame.type, `on request ${sub.requestId}`);
      }
    }
  }

  // Reads the responses on a FETCH request stream (§6.4.2, §9.3, §9.4).
  private async runFetch(f: TrackFetch, options: FetchOptions) {
    const request = f.request!;
    let responded = false;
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
          this.afterTransportEvents(() =>
            f.fail(
              this.closeError ??
                new MoqError(`request ${f.requestId} was reset`, {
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
        if (!responded) {
          f.fail(
            new MoqError(
              `publisher closed request ${f.requestId} before responding`,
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
              `received a second GOAWAY on request ${f.requestId}`,
            );
          }
          receivedGoAway = true;
          const m = parseGoAway(frame.body);
          this.logger.info(
            `received GOAWAY on request ${f.requestId} to ${formatGoAwayUri(m.newSessionUri)} with timeout ${m.timeout} ms`,
          );
          try {
            options.ongoaway?.(m.newSessionUri, m.timeout);
          } catch (err) {
            this.logger.error("ongoaway handler threw", err);
          }
          break;
        }
        case ControlMessageType.RequestOk: {
          if (responded) {
            throw unexpected(frame.type, `on request ${f.requestId}`);
          }
          responded = true;
          const m = parseFetchOk(frame.body);
          const end: Location | undefined = options.end && {
            group: options.end.group,
            object: options.end.object ?? normalize(MAX_VI64),
          };
          f.onFetchOk(m, options.start ?? { group: 0, object: 0 }, end);
          this.logger.debug(`request ${f.requestId} fetch accepted`);
          break;
        }
        case ControlMessageType.RequestError: {
          if (responded) {
            throw unexpected(frame.type, `on request ${f.requestId}`);
          }
          responded = true;
          const err = new FetchError(parseRequestError(frame.body));
          this.logger.info(`request ${f.requestId} failed: ${err.message}`);
          f.fail(err);
          break;
        }
        default:
          throw unexpected(frame.type, `on request ${f.requestId}`);
      }
    }
  }

  // Reads the response on a TRACK_STATUS request stream (§9.12). Throws a
  // WireError on a protocol violation.
  private async runTrackStatus(
    request: RequestStream,
    requestId: varint,
    resolve: (s: TrackStatus) => void,
    reject: (err: Error) => void,
  ) {
    let responded = false;
    let receivedGoAway = false;
    for (;;) {
      let frame: ControlMessageFrame | null;
      try {
        frame = await request.read();
      } catch (err) {
        if (err instanceof WireError) {
          throw err;
        }
        if (!request.cancelled && !responded) {
          reject(
            new MoqError(`request ${requestId} was reset`, { cause: err }),
          );
        }
        return;
      }
      if (request.cancelled) {
        return;
      }
      if (frame === null) {
        if (!responded) {
          reject(
            new MoqError(
              `publisher closed request ${requestId} before responding`,
            ),
          );
        }
        return;
      }
      if (responded) {
        throw unexpected(frame.type, `on request ${requestId}`);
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
          this.logger.info(
            `received GOAWAY on request ${requestId} to ${formatGoAwayUri(m.newSessionUri)} with timeout ${m.timeout} ms`,
          );
          break;
        }
        case ControlMessageType.RequestOk: {
          responded = true;
          const m = parseTrackStatusOk(frame.body);
          this.logger.debug(`request ${requestId} received TRACK_STATUS_OK`);
          resolve({
            largestObject: m.parameters.largestObject,
            expires: m.parameters.expires ?? 0,
            trackProperties: m.trackProperties,
          });
          break;
        }
        case ControlMessageType.RequestError: {
          responded = true;
          const err = new TrackStatusError(parseRequestError(frame.body));
          this.logger.info(`request ${requestId} failed: ${err.message}`);
          reject(err);
          break;
        }
        default:
          throw unexpected(frame.type, `on request ${requestId}`);
      }
    }
  }

  // Registers the fill of a subscription with FILL_PARAMETERS (§3.4).
  private startFill(sub: TrackSubscription, options: SubscribeOptions) {
    const fill = new TrackFetch(
      sub.requestId,
      sub.trackNamespace,
      sub.trackName,
      undefined,
      options.fill!.groupOrder,
      this.fetchContext,
    );
    sub.fill = fill;
    this.fetches.set(sub.requestId, fill);
    sub.ready.then(
      () =>
        fill.establish(
          fetchRange(options.fill!.filter ?? options.filter, sub.largestObject),
        ),
      (err) => fill.fail(err),
    );
    sub.done.then(
      () => {
        if (sub.request.cancelled) {
          fill.abort();
        } else if (!fill.streamOpened) {
          fill.fail(
            new MoqError(
              `subscription ${sub.requestId} ended before its fill stream opened`,
            ),
          );
        }
      },
      (err) => fill.fail(err),
    );
  }

  // Associates an established subscription with its Track Alias (§3.1.3).
  private registerAlias(
    alias: varint,
    sub: TrackSubscription,
    track: FullTrackName,
  ) {
    const subs = this.aliases.get(alias) ?? [];
    for (const other of subs) {
      if (
        !sameTrack(
          { namespace: other.trackNamespace, name: other.trackName },
          track,
        )
      ) {
        throw new WireError(
          SessionErrorCode.DuplicateTrackAlias,
          `track alias ${alias} is already used by another track`,
        );
      }
    }
    subs.push(sub);
    this.aliases.set(alias, subs);
    this.endedAliases.delete(alias);
  }

  private wakeAliasWaiters(alias: varint) {
    for (const wake of [...(this.aliasWaiters.get(alias) ?? [])]) {
      wake();
    }
  }

  // Returns the subscriptions accepting objects for alias. Waits briefly for
  // an alias that is not established yet (§3.1.3.1).
  private async subscriptionsFor(alias: varint): Promise<TrackSubscription[]> {
    if (
      !this.closeError &&
      !this.aliases.has(alias) &&
      !this.endedAliases.has(alias)
    ) {
      await new Promise<void>((resolve) => {
        const waiters = this.aliasWaiters.get(alias) ?? new Set();
        this.aliasWaiters.set(alias, waiters);
        const wake = () => {
          clearTimeout(timer);
          waiters.delete(wake);
          if (waiters.size === 0 && this.aliasWaiters.get(alias) === waiters) {
            this.aliasWaiters.delete(alias);
          }
          resolve();
        };
        const timer = setTimeout(wake, UNKNOWN_TRACK_ALIAS_TIMEOUT_MS);
        waiters.add(wake);
      });
    }
    return (this.aliases.get(alias) ?? []).filter((s) => s.accepting);
  }

  private removeSubscription(sub: TrackSubscription) {
    this.subscriptions.delete(sub);
    const subs = this.aliases.get(sub.trackAlias);
    const i = subs?.indexOf(sub) ?? -1;
    if (subs && i >= 0) {
      subs.splice(i, 1);
      if (subs.length === 0) {
        this.aliases.delete(sub.trackAlias);
        this.endedAliases.add(sub.trackAlias);
        if (this.endedAliases.size > MAX_ENDED_ALIASES) {
          for (const oldest of this.endedAliases) {
            this.endedAliases.delete(oldest);
            break;
          }
        }
      }
    }
  }

  // Sends SETUP and resolves once the server's SETUP arrived.
  private async setup(
    implementation: string,
    grease: boolean,
  ): Promise<SetupOptions> {
    await this.controlWriter.write(
      encodeSetup(
        implementation === "" ? {} : { implementation },
        grease ? greaseKeyValuePairs(1 + Math.floor(Math.random() * 2)) : [],
      ),
    );
    return this.established;
  }

  // Runs f after pending transport events, so a closing transport is
  // reported through conn.closed rather than as a stream error.
  private afterTransportEvents(f: () => void) {
    setTimeout(f, 0);
  }

  private fail(err: unknown) {
    if (this.closeError) {
      return;
    }
    this.logger.error("session failed", err);
    const reason = err instanceof Error ? err.message : String(err);
    this.terminate(
      new SessionClosedError(closeCode(err), reason, { cause: err }),
      false,
    );
  }

  private terminate(err: SessionClosedError, clean: boolean) {
    if (this.closeError) {
      return;
    }
    this.closeError = err;
    this.logger.info(
      `session closed with code ${err.code}: ${sanitize(err.reason)}`,
    );
    this.rejectEstablished(err.cause ?? err);
    for (const sub of [...this.subscriptions]) {
      sub.fail(err);
    }
    for (const f of [...this.fetches.values()]) {
      f.fail(err);
    }
    for (const req of [...this.discoveries.values()]) {
      req.close(err);
    }
    this.publisher.terminate(err);
    for (const alias of [...this.aliasWaiters.keys()]) {
      this.wakeAliasWaiters(alias);
    }
    try {
      this.conn.close({ closeCode: err.code, reason: err.reason });
    } catch {
      // transport already closed
    }
    if (clean) {
      this.resolveClosed({ code: err.code, reason: err.reason });
    } else {
      this.rejectClosed(err);
    }
  }

  private async readIncomingStreams() {
    const reader = this.conn.incomingUnidirectionalStreams.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      this.readIncomingStream(value).catch((err) =>
        this.afterTransportEvents(() => this.fail(err)),
      );
    }
  }

  // Dispatches an incoming unidirectional stream by its type (§6.4.1).
  private async readIncomingStream(stream: ReceiveStream) {
    const reader = new StreamReader(stream);
    let type: varint;
    try {
      type = await reader.read((r) => r.readVi64());
    } catch (err) {
      this.logger.debug("stream ended before its type", err);
      await reader.cancel().catch(() => {});
      return;
    }
    if (type === StreamType.Setup) {
      await this.runControlStream(new ControlStreamReader(reader));
      return;
    }
    if (type === StreamType.Padding) {
      await reader.discardToEnd().catch(() => {});
      return;
    }
    if (type === StreamType.FetchHeader || isSubgroupHeaderType(type)) {
      if (!this.serverSetup) {
        this.logger.debug(`resetting data stream of type ${type} before setup`);
        await reader.cancel(StreamErrorCode.Cancelled).catch(() => {});
        return;
      }
      if (type === StreamType.FetchHeader) {
        await this.runFetchStream(reader);
        return;
      }
      await this.runSubgroupStream(reader, type);
      return;
    }
    await reader.cancel().catch(() => {});
    throw new WireError(
      SessionErrorCode.InvalidStreamHeader,
      `unknown stream type ${type}`,
    );
  }

  // Delivers the objects of a subgroup stream to its subscriptions (§11.3).
  private async runSubgroupStream(reader: StreamReader, type: varint) {
    let header: SubgroupHeader;
    try {
      header = await reader.read((r) => readSubgroupHeader(r, type));
    } catch (err) {
      await reader.cancel(StreamErrorCode.Cancelled).catch(() => {});
      if (err instanceof WireError) {
        throw err;
      }
      this.logger.debug("subgroup stream ended inside its header", err);
      return;
    }
    const subs = await this.subscriptionsFor(header.trackAlias);
    if (subs.length === 0) {
      this.logger.debug(
        `dropping subgroup stream for unknown track alias ${header.trackAlias}`,
      );
      await reader.cancel(StreamErrorCode.Cancelled).catch(() => {});
      return;
    }
    for (const sub of subs) {
      sub.streamStarted();
    }
    const stream = new SubgroupStream(reader, header);
    try {
      for (;;) {
        const o = await stream.next();
        if (!o) {
          return;
        }
        let delivered = false;
        for (const sub of subs) {
          const obj: MoqObject = {
            groupId: header.groupId,
            subgroupId: o.subgroupId,
            objectId: o.objectId,
            status: toObjectStatus(o.status),
            publisherPriority:
              header.publisherPriority ?? sub.publisherPriority,
            properties: o.properties,
            payload: o.payload,
          };
          if (await sub.push(obj)) {
            delivered = true;
          }
        }
        if (!delivered) {
          await reader.cancel(StreamErrorCode.Cancelled).catch(() => {});
          return;
        }
      }
    } catch (err) {
      if (err instanceof WireError) {
        await reader.cancel(StreamErrorCode.Cancelled).catch(() => {});
        throw err;
      }
      this.logger.debug(
        `subgroup stream of group ${header.groupId} on track alias ${header.trackAlias} was reset`,
        err,
      );
    } finally {
      for (const sub of subs) {
        sub.streamFinished();
      }
    }
  }

  // Delivers the objects of a fetch stream to its fetch (§11.4).
  private async runFetchStream(reader: StreamReader) {
    let requestId: varint;
    try {
      requestId = await reader.read(readFetchHeader);
    } catch (err) {
      await reader.cancel(StreamErrorCode.Cancelled).catch(() => {});
      this.logger.debug("fetch stream ended inside its header", err);
      return;
    }
    const f = this.fetches.get(requestId);
    if (!f?.attach(reader)) {
      this.logger.debug(`dropping fetch stream for request ${requestId}`);
      await reader.cancel(StreamErrorCode.Cancelled).catch(() => {});
      return;
    }
    await f.receive(reader);
  }

  private async runControlStream(cs: ControlStreamReader) {
    if (this.peerControlStream) {
      await cs.cancel().catch(() => {});
      throw new WireError(
        SessionErrorCode.ProtocolViolation,
        "peer opened a second control stream",
      );
    }
    this.peerControlStream = cs;
    try {
      this.serverSetup = await cs.readSetup();
    } catch (err) {
      throw controlStreamError(err);
    }
    this.logger.debug(
      `server implementation: ${sanitize(this.serverSetup.implementation ?? "unknown")}`,
    );
    this.resolveEstablished(this.serverSetup);
    for (;;) {
      let frame: ControlMessageFrame | null;
      try {
        frame = await cs.read();
      } catch (err) {
        throw controlStreamError(err);
      }
      if (!frame) {
        throw new WireError(
          SessionErrorCode.ClosedControlStream,
          "control stream closed by peer",
        );
      }
      this.handleControlMessage(frame);
    }
  }

  private handleControlMessage(frame: ControlMessageFrame) {
    if (frame.type !== ControlMessageType.GoAway) {
      throw new WireError(
        SessionErrorCode.UnexpectedMessage,
        `unexpected control message type ${frame.type}`,
      );
    }
    if (this.receivedGoAway) {
      throw new WireError(
        SessionErrorCode.UnexpectedMessage,
        "received a second GOAWAY",
      );
    }
    this.receivedGoAway = true;
    const m = parseGoAway(frame.body);
    this.logger.info(
      `received GOAWAY to ${formatGoAwayUri(m.newSessionUri)} with timeout ${m.timeout} ms`,
    );
    if (!this.ongoaway) {
      this.close(SessionErrorCode.NoError, "going away");
      return;
    }
    try {
      this.ongoaway(m.newSessionUri, m.timeout);
    } catch (err) {
      this.logger.error("ongoaway handler threw", err);
    }
  }

  private async readIncomingRequests() {
    const reader = this.conn.incomingBidirectionalStreams.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      this.rejectIncomingRequest(value).catch((err) =>
        this.afterTransportEvents(() => this.fail(err)),
      );
    }
  }

  // Answers a server-initiated request, unsupported ones with REQUEST_ERROR
  // (§6.4.2.3).
  private async rejectIncomingRequest(stream: BidirectionalStream) {
    const request = new RequestStream(stream);
    let frame: ControlMessageFrame | null;
    try {
      frame = await request.read();
    } catch (err) {
      if (err instanceof WireError) {
        throw err;
      }
      this.logger.debug("incoming request stream failed", err);
      request.cancel(StreamErrorCode.Cancelled);
      return;
    }
    if (frame === null) {
      await request.finish();
      return;
    }
    if (!REQUEST_MESSAGE_TYPES.has(frame.type)) {
      request.cancel(StreamErrorCode.Cancelled);
      throw unexpected(frame.type, "at the start of a request stream");
    }
    const requestId = parseRequestId(frame.body);
    if (!isOddType(requestId) || this.peerRequestIds.has(requestId)) {
      request.cancel(StreamErrorCode.Cancelled);
      throw new WireError(
        SessionErrorCode.InvalidRequestId,
        `invalid request ID ${requestId} from server`,
      );
    }
    this.peerRequestIds.add(requestId);
    if (frame.type === ControlMessageType.Publish) {
      const m = parsePublish(frame.body);
      const id = m.parameters.subscribeTracksId;
      if (id !== undefined) {
        const tracks = this.discoveries.get(id);
        if (tracks instanceof TracksRequest) {
          this.acceptPublish(request, m, tracks);
          return;
        }
        this.logger.debug(
          `rejecting PUBLISH ${requestId} for inactive request ${id}`,
        );
        await request.write(
          encodeRequestError({
            errorCode: RequestErrorCode.Uninterested,
            retryInterval: 0,
            reason: "uninterested",
            details: [],
          }),
        );
        await request.finish();
        await request.discard();
        return;
      }
    }
    if (frame.type === ControlMessageType.Subscribe) {
      await this.publisher.handleSubscribe(request, frame.body);
      return;
    }
    this.logger.debug(
      `rejecting unsupported request ${requestId} of type ${frame.type}`,
    );
    await request.write(
      encodeRequestError({
        errorCode: RequestErrorCode.NotSupported,
        retryInterval: 0,
        reason: "not supported",
        details: [],
      }),
    );
    await request.finish();
    await request.discard();
  }

  // Offers a PUBLISH for a SUBSCRIBE_TRACKS to the application (§3.6).
  private acceptPublish(
    request: RequestStream,
    m: Publish,
    tracks: TracksRequest,
  ) {
    const sub = new TrackSubscription(
      m.requestId,
      m.track.namespace,
      m.track.name,
      request,
      this.subscriptionContext,
    );
    sub.onSubscribeOk(m);
    this.registerAlias(m.trackAlias, sub, m.track);
    this.subscriptions.add(sub);
    this.logger.debug(
      `received PUBLISH ${m.requestId} for ${formatTrack(m.track)} with track alias ${m.trackAlias}`,
    );
    this.wakeAliasWaiters(m.trackAlias);
    this.runSubscription(sub, m.track, {}, true).catch((err) =>
      this.afterTransportEvents(() => this.fail(err)),
    );
    tracks.onPublish(new IncomingTrack(sub));
  }

  private checkPeerRequestId(id: varint) {
    if (!isOddType(id) || this.peerRequestIds.has(id)) {
      throw new WireError(
        SessionErrorCode.InvalidRequestId,
        `invalid request ID ${id} from server`,
      );
    }
    this.peerRequestIds.add(id);
  }

  private async readDatagrams() {
    const reader = this.conn.datagrams.readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      try {
        this.handleDatagram(value);
      } catch (err) {
        this.afterTransportEvents(() => this.fail(err));
        return;
      }
    }
  }

  // Delivers an OBJECT_DATAGRAM to its subscriptions (§11.2).
  private handleDatagram(bytes: Uint8Array) {
    if (!this.serverSetup) {
      this.logger.debug("dropping datagram before setup");
      return;
    }
    const d = parseDatagram(bytes);
    if (!d) {
      return;
    }
    const subs = this.aliases.get(d.trackAlias);
    if (!subs) {
      this.logger.debug(
        `dropping datagram for unknown track alias ${d.trackAlias}`,
      );
      return;
    }
    for (const sub of subs) {
      sub.pushDatagram({
        groupId: d.groupId,
        objectId: d.objectId,
        status: toObjectStatus(d.status),
        publisherPriority: d.publisherPriority ?? sub.publisherPriority,
        properties: d.properties,
        payload: d.payload,
      });
    }
  }
}
