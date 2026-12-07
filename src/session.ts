import { TruncatedError } from "./buffer";
import { ControlStreamReader } from "./control_stream";
import { MoqError, ProtocolError, SessionClosedError } from "./errors";
import { noopLogger, sanitize } from "./logger";
import type { Logger } from "./logger";
import { StreamReader } from "./stream_reader";
import type { SubscribeOptions, Subscription } from "./subscription";
import type { varint } from "./varint";
import {
  ControlMessageType,
  MOQT_PROTOCOL,
  encodeSetup,
  parseGoAway,
} from "./wire/control";
import type { SetupOptions } from "./wire/control";
import { SessionErrorCode, WireError } from "./wire/errors";
import type { ControlMessageFrame } from "./wire/framing";
import { StreamType, isSubgroupHeaderType } from "./wire/streams";
import type {
  ReceiveStream,
  SendStream,
  Transport,
  TransportOptions,
} from "./webtransport";

const DEFAULT_IMPLEMENTATION = "moqjs";

export interface ConnectOptions {
  // SHA-256 hashes of the server certificate, as base64 strings or raw bytes.
  serverCertificateHashes?: (string | BufferSource)[];
  logger?: Logger;
  // Aborting rejects a pending connect or closes the session.
  signal?: AbortSignal;
  // Value of the MOQT_IMPLEMENTATION setup option, empty to omit it.
  implementation?: string;
  // Called on GOAWAY with the URI to migrate to, empty for the current one,
  // and the server's timeout in milliseconds, 0 if none.
  ongoaway?: (newSessionUri: string, timeout: varint) => void;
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

// A MoQ Transport session in the subscriber role.
export class Session {
  // Resolves when the session closes cleanly, rejects with a
  // SessionClosedError if it fails.
  readonly closed: Promise<SessionCloseInfo>;
  // Called on GOAWAY with the URI to migrate to, empty for the current one,
  // and the server's timeout in milliseconds. The session is closed instead
  // if unset.
  ongoaway?: (newSessionUri: string, timeout: varint) => void;
  private conn: Transport;
  private controlWriter: WritableStreamDefaultWriter<Uint8Array>;
  private logger: Logger;
  private peerControlStream?: ControlStreamReader;
  private serverSetup?: SetupOptions;
  private receivedGoAway = false;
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
    logger.info(`connecting to ${String(url)}`);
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
        session.setup(options.implementation ?? DEFAULT_IMPLEMENTATION),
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

  // Subscribes to a track. Not implemented for draft-23 yet.
  // eslint-disable-next-line @typescript-eslint/require-await
  async subscribe(
    trackNamespace: string,
    trackName: string,
    options: SubscribeOptions = {},
  ): Promise<Subscription> {
    if (this.closeError) {
      throw this.closeError;
    }
    options.signal?.throwIfAborted();
    if (this.receivedGoAway) {
      throw new MoqError("session is going away");
    }
    throw new MoqError(
      `cannot subscribe to ${sanitize(trackNamespace)}/${sanitize(trackName)}: SUBSCRIBE is not implemented for ${MOQT_PROTOCOL} yet`,
    );
  }

  // Sends SETUP and resolves once the server's SETUP arrived.
  private async setup(implementation: string): Promise<SetupOptions> {
    await this.controlWriter.write(
      encodeSetup(implementation === "" ? {} : { implementation }),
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
      type = await reader.readWire((r) => r.readVi64());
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
      this.logger.debug(
        this.serverSetup
          ? `dropping unsupported data stream of type ${type}`
          : `resetting data stream of type ${type} before setup`,
      );
      await reader.cancel().catch(() => {});
      return;
    }
    await reader.cancel().catch(() => {});
    throw new WireError(
      SessionErrorCode.InvalidStreamHeader,
      `unknown stream type ${type}`,
    );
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
      `received GOAWAY to ${sanitize(m.newSessionUri)} with timeout ${m.timeout} ms`,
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

  private async readDatagrams() {
    const reader = this.conn.datagrams.readable.getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) {
        return;
      }
      this.logger.debug("dropping unsupported datagram");
    }
  }
}
