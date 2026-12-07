import { BufferReader } from "./buffer";
import { FilterType } from "./control_messages";
import type { ControlMessage, Subscribe } from "./control_messages";
import { ControlStream } from "./control_stream";
import { decodeObjectDatagram } from "./data_messages";
import { ProtocolError, SessionClosedError, SubscribeError } from "./errors";
import { noopLogger, sanitize } from "./logger";
import type { Logger } from "./logger";
import { MessageType } from "./message_type";
import { ObjectStreamDecoder } from "./object_stream";
import { StreamReader } from "./stream_reader";
import { GroupOrder, TrackSubscription, toMoqObject } from "./subscription";
import type {
  SubscribeFilter,
  SubscribeOptions,
  Subscription,
} from "./subscription";
import type { ReceiveStream, Transport } from "./webtransport";

// Session termination codes
const NO_ERROR = 0x0;
const INTERNAL_ERROR = 0x1;
const PROTOCOL_VIOLATION = 0x3;

export interface ConnectOptions {
  // SHA-256 hashes of the server certificate, as base64 strings or raw bytes.
  serverCertificateHashes?: (string | BufferSource)[];
  logger?: Logger;
  // Aborting rejects a pending connect or closes the session.
  signal?: AbortSignal;
  // Called on GOAWAY with the URI to migrate to, empty for the current one.
  ongoaway?: (newSessionUri: string) => void;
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

function encodeGroupOrder(o: GroupOrder): number {
  switch (o) {
    case GroupOrder.Publisher:
      return 0x0;
    case GroupOrder.Ascending:
      return 0x1;
    case GroupOrder.Descending:
      return 0x2;
  }
}

function encodeFilter(
  f: SubscribeFilter,
): Pick<
  Subscribe,
  "filterType" | "startGroup" | "startObject" | "endGroup" | "endObject"
> {
  switch (f.type) {
    case "latest-group":
      return { filterType: FilterType.LatestGroup };
    case "latest-object":
      return { filterType: FilterType.LatestObject };
    case "absolute-start":
      return {
        filterType: FilterType.AbsoluteStart,
        startGroup: f.startGroup,
        startObject: f.startObject,
      };
    case "absolute-range":
      return {
        filterType: FilterType.AbsoluteRange,
        startGroup: f.startGroup,
        startObject: f.startObject,
        endGroup: f.endGroup,
        endObject: f.endObject,
      };
  }
}

// A MoQ Transport session in the subscriber role.
export class Session {
  // Resolves when the session closes cleanly, rejects with a
  // SessionClosedError if it fails.
  readonly closed: Promise<SessionCloseInfo>;
  // Called on GOAWAY with the URI to migrate to, empty for the current one.
  // The session is closed instead if unset.
  ongoaway?: (newSessionUri: string) => void;
  private conn: Transport;
  private controlStream: ControlStream;
  private logger: Logger;
  private subscriptions = new Map<number, TrackSubscription>();
  private nextSubscribeId = 0;
  private closeError?: SessionClosedError;
  private resolveClosed!: (info: SessionCloseInfo) => void;
  private rejectClosed!: (err: unknown) => void;

  private constructor(
    conn: Transport,
    controlStream: ControlStream,
    options: ConnectOptions,
  ) {
    this.conn = conn;
    this.controlStream = controlStream;
    this.logger = options.logger ?? noopLogger;
    this.ongoaway = options.ongoaway;
    this.closed = new Promise((resolve, reject) => {
      this.resolveClosed = resolve;
      this.rejectClosed = reject;
    });
    this.closed.catch(() => {});

    controlStream.onmessage = (m) => this.handle(m);
    controlStream
      .runReadLoop()
      .then(() =>
        this.afterTransportEvents(() =>
          this.fail(new ProtocolError("control stream closed by peer")),
        ),
      )
      .catch((err) =>
        this.afterTransportEvents(() =>
          this.fail(new ProtocolError("control stream failed", { cause: err })),
        ),
      );
    conn.closed.then(
      (info) =>
        this.terminate(
          new SessionClosedError(info.closeCode ?? NO_ERROR, info.reason ?? ""),
          true,
        ),
      (err) =>
        this.terminate(
          new SessionClosedError(NO_ERROR, "transport closed", { cause: err }),
          false,
        ),
    );
    this.readIncomingStreams().catch((err) =>
      this.logger.debug("incoming stream loop ended", err),
    );
    this.readDatagrams().catch((err) =>
      this.logger.debug("datagram loop ended", err),
    );
  }

  // Connects to a MoQ relay or publisher and completes the setup handshake.
  static async connect(
    url: string | URL,
    options: ConnectOptions = {},
  ): Promise<Session> {
    const logger = options.logger ?? noopLogger;
    const signal = options.signal;
    signal?.throwIfAborted();

    const wtOptions: WebTransportOptions = {};
    if (options.serverCertificateHashes) {
      wtOptions.serverCertificateHashes = options.serverCertificateHashes.map(
        (h) => ({
          algorithm: "sha-256",
          value: typeof h === "string" ? base64ToBytes(h) : h,
        }),
      );
    }
    logger.info(`connecting to ${String(url)}`);
    const conn: Transport = new WebTransport(url, wtOptions);
    let controlStream: ControlStream;
    try {
      await abortable(conn.ready, signal);
      logger.debug("WebTransport ready");
      const bidi = await abortable(conn.createBidirectionalStream(), signal);
      controlStream = new ControlStream(bidi.readable, bidi.writable);
      await abortable(controlStream.handshake(), signal);
    } catch (err) {
      const code = err instanceof ProtocolError ? PROTOCOL_VIOLATION : NO_ERROR;
      try {
        conn.close({ closeCode: code, reason: "" });
      } catch {
        // transport already closed
      }
      logger.warn("failed to set up session", err);
      throw err;
    }
    logger.info("session established");

    const session = new Session(conn, controlStream, options);
    if (signal) {
      const onAbort = () => session.close();
      signal.addEventListener("abort", onAbort, { once: true });
      session.closed
        .catch(() => {})
        .finally(() => signal.removeEventListener("abort", onAbort));
    }
    return session;
  }

  // Closes the session and fails open subscriptions with SessionClosedError.
  close(code = NO_ERROR, reason = "") {
    this.terminate(new SessionClosedError(code, reason), true);
  }

  // Subscribes to a track, resolves on SUBSCRIBE_OK and rejects with a
  // SubscribeError on SUBSCRIBE_ERROR.
  async subscribe(
    trackNamespace: string,
    trackName: string,
    options: SubscribeOptions = {},
  ): Promise<Subscription> {
    if (this.closeError) {
      throw this.closeError;
    }
    const signal = options.signal;
    signal?.throwIfAborted();

    const id = this.nextSubscribeId++;
    const sub = new TrackSubscription(id, trackNamespace, trackName, {
      logger: this.logger,
      sendUnsubscribe: (subscribeId) =>
        this.controlStream.send({ type: MessageType.Unsubscribe, subscribeId }),
      remove: (subscribeId) => {
        if (this.subscriptions.get(subscribeId) === sub) {
          this.subscriptions.delete(subscribeId);
        }
      },
    });
    this.subscriptions.set(id, sub);
    if (signal) {
      const onAbort = () => sub.cancel(abortReason(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      sub.done
        .catch(() => {})
        .finally(() => signal.removeEventListener("abort", onAbort));
    }

    this.logger.debug(
      `subscribing ${id} to ${sanitize(trackNamespace)}/${sanitize(trackName)}`,
    );
    try {
      await this.controlStream.send({
        type: MessageType.Subscribe,
        subscribeId: id,
        trackAlias: id,
        trackNamespace,
        trackName,
        subscriberPriority: options.priority ?? 0,
        groupOrder: encodeGroupOrder(
          options.groupOrder ?? GroupOrder.Ascending,
        ),
        ...encodeFilter(options.filter ?? { type: "latest-group" }),
        subscribeParameters: [],
      });
    } catch (err) {
      sub.fail(err);
      throw err;
    }
    await sub.ready;
    return sub;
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
    const code =
      err instanceof ProtocolError ? PROTOCOL_VIOLATION : INTERNAL_ERROR;
    const reason = err instanceof Error ? err.message : String(err);
    this.terminate(new SessionClosedError(code, reason, { cause: err }), false);
  }

  private terminate(err: SessionClosedError, clean: boolean) {
    if (this.closeError) {
      return;
    }
    this.closeError = err;
    this.logger.info(
      `session closed with code ${err.code}: ${sanitize(err.reason)}`,
    );
    for (const s of this.subscriptions.values()) {
      s.fail(err);
    }
    this.subscriptions.clear();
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
      this.readIncomingStream(value).catch((err) => {
        this.logger.debug("object stream ended with error", err);
      });
    }
  }

  private async readIncomingStream(stream: ReceiveStream) {
    const reader = new StreamReader(stream);
    const decoder = new ObjectStreamDecoder(reader);
    let sub: TrackSubscription | undefined;
    try {
      for (;;) {
        const value = await decoder.next();
        if (!value) {
          return;
        }
        if (!sub) {
          sub = this.subscriptions.get(Number(value.subscribeId));
          if (!sub) {
            this.logger.debug(
              `dropping stream for unknown subscription ${value.subscribeId}`,
            );
            await reader.cancel().catch(() => {});
            return;
          }
          sub.streamStarted();
        }
        if (!(await sub.push(toMoqObject(value)))) {
          await reader.cancel().catch(() => {});
          return;
        }
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    } finally {
      sub?.streamFinished();
    }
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
        this.logger.debug("dropping malformed datagram", err);
      }
    }
  }

  private handleDatagram(datagram: Uint8Array) {
    const r = new BufferReader(datagram);
    const mt = r.readVarint();
    if (mt !== MessageType.ObjectDatagram) {
      throw new ProtocolError(`unexpected datagram type: ${mt}`);
    }
    const m = decodeObjectDatagram(r);
    const sub = this.subscriptions.get(Number(m.subscribeId));
    if (!sub) {
      this.logger.debug(
        `dropping datagram for unknown subscription ${m.subscribeId}`,
      );
      return;
    }
    sub.pushDatagram(toMoqObject(m));
  }

  private handle(m: ControlMessage) {
    switch (m.type) {
      case MessageType.SubscribeOk:
        this.subscriptions.get(Number(m.subscribeId))?.onSubscribeOk();
        return;
      case MessageType.SubscribeError: {
        this.logger.warn(
          `subscription ${m.subscribeId} rejected with code ${m.errorCode}: ${sanitize(m.reasonPhrase)}`,
        );
        this.subscriptions
          .get(Number(m.subscribeId))
          ?.fail(new SubscribeError(m.errorCode, m.reasonPhrase));
        return;
      }
      case MessageType.SubscribeDone:
        this.logger.debug(
          `subscription ${m.subscribeId} done with status ${m.statusCode}: ${sanitize(m.reasonPhrase)}`,
        );
        this.subscriptions.get(Number(m.subscribeId))?.onSubscribeDone({
          statusCode: m.statusCode,
          reason: m.reasonPhrase,
          finalGroup: m.finalGroup,
          finalObject: m.finalObject,
        });
        return;
      case MessageType.GoAway:
        this.logger.info(`received GOAWAY to ${sanitize(m.newSessionURI)}`);
        if (!this.ongoaway) {
          this.close(NO_ERROR, "going away");
          return;
        }
        try {
          this.ongoaway(m.newSessionURI);
        } catch (err) {
          this.logger.error("ongoaway handler threw", err);
        }
        return;
      default:
        this.logger.debug(`ignoring control message type ${m.type}`);
    }
  }
}
