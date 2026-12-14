import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MoqError,
  ProtocolError,
  RequestUpdateError,
  SessionClosedError,
  SubscribeError,
  TrackStatusError,
} from "./errors";
import type { Logger } from "./logger";
import { Session, UNKNOWN_TRACK_ALIAS_TIMEOUT_MS } from "./session";
import { StreamReader } from "./stream_reader";
import {
  GroupOrder,
  ObjectStatus,
  PUBLISH_DONE_TIMEOUT_MS,
} from "./subscription";
import type {
  SubscribeOptions,
  Subscription,
  UpdateOptions,
} from "./subscription";
import type {
  BidirectionalStream,
  SendStream,
  Transport,
  TransportOptions,
} from "./webtransport";
import {
  ControlMessageType,
  MOQT_PROTOCOL,
  SetupOptionType,
  encodeGoAway,
  encodeSetup,
} from "./wire/control";
import type { SetupOptions } from "./wire/control";
import { SessionErrorCode, WireError } from "./wire/errors";
import {
  DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  encodeControlMessage as encodeFrame,
  parseBody,
  readControlMessageBody,
  readControlMessageFrame,
} from "./wire/framing";
import type { ControlMessageFrame } from "./wire/framing";
import { greaseKeyValuePairs, greaseValue, isGrease } from "./wire/grease";
import { readKeyValuePairs, writeKeyValuePairs } from "./wire/key_value";
import type { KeyValuePair } from "./wire/key_value";
import {
  ObjectStatusCode,
  PADDING_DATAGRAM_TYPE,
  SubgroupIdMode,
  TrackPropertyType,
  encodeObjectDatagram,
  writeSubgroupHeader,
  writeSubgroupObject,
} from "./wire/objects";
import type { SubgroupHeader } from "./wire/objects";
import { LocationFilterType } from "./wire/parameters";
import type { MessageParameters } from "./wire/parameters";
import {
  PublishDoneCode,
  RequestErrorCode,
  StreamErrorCode,
  encodePublishDone,
  encodePublishStateNotify,
  encodeRedirect,
  encodePublish,
  encodeRequestError,
  encodeRequestOk,
  encodeSubscribeOk,
  encodeTrackStatusOk,
  parseRequestError,
  parseRequestUpdate,
  parseRequestOk,
  parseSubscribe,
  parseTrackStatus,
} from "./wire/request";
import type {
  Publish,
  RequestUpdate,
  Subscribe,
  SubscribeOk,
} from "./wire/request";
import {
  encodeNamespace,
  encodeNamespaceDone,
  encodePublishSkipped,
  parseSubscribeNamespace,
  parseSubscribeTracks,
} from "./wire/namespace";
import type { NamespaceRequest } from "./wire/namespace";
import type { NamespaceEvent, PublishedTrack, TrackEvent } from "./discovery";
import { StreamType } from "./wire/streams";
import { Writer } from "./wire/buffer";
import { FetchError } from "./errors";
import { GapStatus } from "./fetch";
import type { Fetch, FetchOptions, FetchRecord } from "./fetch";
import {
  EndOfRange,
  encodeFetchOk,
  nextFetchPrior,
  parseFetch,
  writeFetchEntry,
  writeFetchHeader,
} from "./wire/fetch";
import type {
  Fetch as FetchMessage,
  FetchEntry,
  FetchOk,
  FetchPrior,
} from "./wire/fetch";
import { GroupOrder as WireGroupOrder } from "./wire/parameters";
import { hex } from "./wire/test_util";
import { MAX_VI64 } from "./wire/vi64";
import type { varint } from "./wire/vi64";

// Readable stream fed by the test.
class Pipe<T> {
  readonly readable: ReadableStream<T>;
  // Resolves with the reason when the reader cancels the stream.
  readonly cancelled: Promise<unknown>;
  private controller!: ReadableStreamDefaultController<T>;

  constructor() {
    let onCancel!: (reason: unknown) => void;
    this.cancelled = new Promise((resolve) => (onCancel = resolve));
    this.readable = new ReadableStream<T>({
      start: (c) => {
        this.controller = c;
      },
      cancel: (reason) => onCancel(reason),
    });
  }

  push(v: T) {
    this.controller.enqueue(v);
  }

  close() {
    this.controller.close();
  }

  error(err: unknown) {
    try {
      this.controller.error(err);
    } catch {
      // already errored or closed
    }
  }
}

// A bidirectional stream between the client and the fake server.
class FakeBidi {
  readonly toClient = new Pipe<Uint8Array>();
  readonly toServer = new Pipe<Uint8Array>();
  readonly client: BidirectionalStream;
  // Resolves with the reason when the client resets its sending direction.
  readonly aborted: Promise<unknown>;
  // Resolves when the client sends FIN.
  readonly finished: Promise<void>;

  constructor(transport: FakeTransport) {
    let onAbort!: (reason: unknown) => void;
    let onFinish!: () => void;
    this.aborted = new Promise((resolve) => (onAbort = resolve));
    this.finished = new Promise((resolve) => (onFinish = resolve));
    const writable = new WritableStream<Uint8Array>({
      write: (chunk) => {
        if (transport.closeInfo) {
          throw new Error("transport closed");
        }
        this.toServer.push(chunk.slice());
      },
      close: () => {
        this.toServer.close();
        onFinish();
      },
      abort: (reason) => {
        this.toServer.error(reason);
        onAbort(reason);
      },
    });
    this.client = { readable: this.toClient.readable, writable };
  }

  // Resolves with the STOP_SENDING code the client sent.
  get stopSending(): Promise<unknown> {
    return this.toClient.cancelled;
  }

  close() {
    this.toClient.error(new Error("transport closed"));
    this.toServer.error(new Error("transport closed"));
  }
}

let transports: FakeTransport[] = [];

class FakeTransport implements Transport {
  readonly url: string;
  readonly options?: TransportOptions;
  readonly protocol: string;
  readonly ready: Promise<undefined>;
  readonly closed: Promise<WebTransportCloseInfo>;
  closeInfo?: WebTransportCloseInfo;
  readonly clientUni = new Pipe<Uint8Array>();
  clientUniStreams = 0;
  readonly clientBidi = new Pipe<FakeBidi>();
  clientBidiStreams = 0;
  readonly bidis: FakeBidi[] = [];
  readonly uni = new Pipe<ReadableStream<Uint8Array>>();
  readonly serverBidi = new Pipe<BidirectionalStream>();
  readonly dgrams = new Pipe<Uint8Array>();
  readonly incomingUnidirectionalStreams = this.uni.readable;
  readonly incomingBidirectionalStreams = this.serverBidi.readable;
  readonly datagrams = {
    readable: this.dgrams.readable,
    writable: new WritableStream<Uint8Array>(),
  };
  private resolveReady!: () => void;
  private resolveClosed!: (info: WebTransportCloseInfo) => void;

  // The URL query parameter "protocol" overrides the negotiated protocol.
  constructor(url: string | URL, options?: TransportOptions) {
    this.url = String(url);
    this.options = options;
    this.protocol =
      new URL(this.url).searchParams.get("protocol") ??
      options?.protocols?.[0] ??
      "";
    this.ready = new Promise((resolve) => {
      this.resolveReady = () => resolve(undefined);
    });
    this.closed = new Promise((resolve) => (this.resolveClosed = resolve));
    transports.push(this);
    if (!this.url.includes("delay-ready")) {
      this.resolveReady();
    }
  }

  createBidirectionalStream(): Promise<BidirectionalStream> {
    this.clientBidiStreams++;
    const bidi = new FakeBidi(this);
    this.bidis.push(bidi);
    this.clientBidi.push(bidi);
    return Promise.resolve(bidi.client);
  }

  createUnidirectionalStream(): Promise<SendStream> {
    this.clientUniStreams++;
    return Promise.resolve(
      new WritableStream<Uint8Array>({
        write: (chunk) => {
          if (this.closeInfo) {
            throw new Error("transport closed");
          }
          this.clientUni.push(chunk.slice());
        },
      }),
    );
  }

  close(info: WebTransportCloseInfo = {}) {
    if (this.closeInfo) {
      return;
    }
    this.closeInfo = info;
    const err = new Error("transport closed");
    for (const p of [
      this.clientUni,
      this.clientBidi,
      this.uni,
      this.serverBidi,
      this.dgrams,
    ]) {
      p.error(err);
    }
    for (const b of this.bidis) {
      b.close();
    }
    this.resolveClosed(info);
  }
}

interface OpenedStream {
  // Resolves with the cancel reason when the client cancels the stream.
  cancelled: Promise<unknown>;
  push(b: Uint8Array): void;
  close(): void;
  reset(): void;
}

// Server side of a request stream.
class ServerRequest {
  readonly bidi: FakeBidi;
  private reader: StreamReader;

  constructor(bidi: FakeBidi) {
    this.bidi = bidi;
    this.reader = new StreamReader(bidi.toServer.readable);
  }

  async read(): Promise<ControlMessageFrame | null> {
    if (await this.reader.atEof()) {
      return null;
    }
    return this.reader.read((r) => readControlMessageFrame(r, 1 << 20));
  }

  async expect(type: number): Promise<Uint8Array> {
    const frame = await this.read();
    expect(frame?.type).toBe(type);
    return frame!.body;
  }

  send(bytes: Uint8Array) {
    this.bidi.toClient.push(bytes);
  }

  fin() {
    this.bidi.toClient.close();
  }

  reset() {
    this.bidi.toClient.error(new Error("stream reset"));
  }
}

// Server side of a fake transport.
class FakeServer {
  readonly transport: FakeTransport;
  control?: OpenedStream;
  private clientControl: StreamReader;
  private requests: ReadableStreamDefaultReader<FakeBidi>;

  constructor(transport: FakeTransport) {
    this.transport = transport;
    this.clientControl = new StreamReader(transport.clientUni.readable);
    this.requests = transport.clientBidi.readable.getReader();
  }

  // Reads the client's control stream type and SETUP options.
  async readClientSetup(): Promise<KeyValuePair[]> {
    const type = await this.clientControl.read((r) => r.readVi64());
    expect(type).toBe(StreamType.Setup);
    const body = await this.clientControl.read((r) =>
      readControlMessageBody(r, DEFAULT_MAX_CONTROL_MESSAGE_SIZE),
    );
    return parseBody(body, readKeyValuePairs);
  }

  // Opens the server control stream and sends SETUP.
  openControlStream(setup: SetupOptions = {}): OpenedStream {
    this.control = this.openStream();
    this.control.push(encodeSetup(setup));
    return this.control;
  }

  async acceptSetup(setup: SetupOptions = {}): Promise<KeyValuePair[]> {
    const pairs = await this.readClientSetup();
    this.openControlStream(setup);
    return pairs;
  }

  sendControl(bytes: Uint8Array) {
    this.control!.push(bytes);
  }

  async acceptRequest(): Promise<ServerRequest> {
    const { value } = await this.requests.read();
    return new ServerRequest(value!);
  }

  async acceptSubscribe(): Promise<{ request: ServerRequest; msg: Subscribe }> {
    const request = await this.acceptRequest();
    const msg = parseSubscribe(
      await request.expect(ControlMessageType.Subscribe),
    );
    return { request, msg };
  }

  // Opens a server-initiated request stream.
  openRequest(): ServerRequest {
    const bidi = new FakeBidi(this.transport);
    this.transport.bidis.push(bidi);
    this.transport.serverBidi.push(bidi.client);
    return new ServerRequest(bidi);
  }

  openStream(): OpenedStream {
    const pipe = new Pipe<Uint8Array>();
    this.transport.uni.push(pipe.readable);
    return {
      cancelled: pipe.cancelled,
      push: (b) => pipe.push(b),
      close: () => pipe.close(),
      reset: () => pipe.error(new Error("stream reset")),
    };
  }
}

const SERVER_URL = "https://example.com/moq";

async function connect(
  options: Parameters<typeof Session.connect>[1] = {},
): Promise<{ session: Session; server: FakeServer }> {
  const pending = Session.connect(SERVER_URL, options);
  const server = new FakeServer(transports.at(-1)!);
  await server.acceptSetup();
  return { session: await pending, server };
}

function subscribeOk(m: Partial<SubscribeOk> = {}): Uint8Array {
  return encodeSubscribeOk({
    trackAlias: 7,
    parameters: {},
    trackProperties: [],
    ...m,
  });
}

async function subscribe(
  session: Session,
  server: FakeServer,
  options: SubscribeOptions = {},
  ok: Partial<SubscribeOk> = {},
): Promise<{ sub: Subscription; request: ServerRequest; msg: Subscribe }> {
  const pending = session.subscribe(["ns"], "track", options);
  const { request, msg } = await server.acceptSubscribe();
  request.send(subscribeOk(ok));
  return { sub: await pending, request, msg };
}

function bytes(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

// Stream error code of a reset or STOP_SENDING reason.
function streamErrorCode(reason: unknown): unknown {
  return typeof WebTransportError === "function" &&
    reason instanceof WebTransportError
    ? reason.streamErrorCode
    : reason;
}

describe("request stream cancellation", () => {
  const requests = {
    subscribe: (session, signal) =>
      session.subscribe(["ns"], "track", { signal }),
    fetch: (session, signal) => session.fetch(["ns"], "track", { signal }),
    trackStatus: (session, signal) =>
      session.trackStatus(["ns"], "track", { signal }),
    subscribeNamespace: (session, signal) =>
      session.subscribeNamespace(["ns"], { signal }),
    subscribeTracks: (session, signal) =>
      session.subscribeTracks(["ns"], { signal }),
    publish: (session, signal) =>
      session.createTrack(["ns"], "track").publish({ signal }),
    publishNamespace: (session, signal) =>
      session.publishNamespace(["ns"], { signal }),
  } satisfies Record<
    string,
    (session: Session, signal: AbortSignal) => Promise<unknown>
  >;

  it.each(Object.entries(requests))(
    "%s rejects before the stream opens and cancels the late stream",
    async (_name, startRequest) => {
      const { session, server } = await connect();
      const bidi = new FakeBidi(server.transport);
      const write = vi.spyOn(bidi.toServer, "push");
      let open!: (stream: BidirectionalStream) => void;
      const opening = new Promise<BidirectionalStream>((resolve) => {
        open = resolve;
      });
      const createStream = vi
        .spyOn(server.transport, "createBidirectionalStream")
        .mockReturnValueOnce(opening);
      const controller = new AbortController();
      const reason = new Error("request aborted");

      const pending = startRequest(session, controller.signal);
      expect(createStream).toHaveBeenCalledOnce();
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
      open(bidi.client);

      expect(streamErrorCode(await bidi.aborted)).toBe(
        StreamErrorCode.Cancelled,
      );
      expect(streamErrorCode(await bidi.stopSending)).toBe(
        StreamErrorCode.Cancelled,
      );
      expect(write).not.toHaveBeenCalled();
    },
  );

  it("cancels the late stream if the session closes while it opens", async () => {
    const { session, server } = await connect();
    const bidi = new FakeBidi(server.transport);
    const write = vi.spyOn(bidi.toServer, "push");
    let open!: (stream: BidirectionalStream) => void;
    vi.spyOn(server.transport, "createBidirectionalStream").mockReturnValueOnce(
      new Promise<BidirectionalStream>((resolve) => {
        open = resolve;
      }),
    );

    const pending = session.subscribe(["ns"], "track");
    session.close();
    open(bidi.client);

    await expect(pending).rejects.toBeInstanceOf(SessionClosedError);
    expect(streamErrorCode(await bidi.aborted)).toBe(
      StreamErrorCode.SessionClosed,
    );
    expect(streamErrorCode(await bidi.stopSending)).toBe(
      StreamErrorCode.SessionClosed,
    );
    expect(write).not.toHaveBeenCalled();
  });

  it("handles a stream open failure after the request has already aborted", async () => {
    const { session, server } = await connect();
    let failOpen!: (err: Error) => void;
    vi.spyOn(server.transport, "createBidirectionalStream").mockReturnValueOnce(
      new Promise<BidirectionalStream>((_resolve, reject) => {
        failOpen = reject;
      }),
    );
    const controller = new AbortController();
    const reason = new Error("request aborted");
    const pending = session.subscribe(["ns"], "track", {
      signal: controller.signal,
    });

    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    failOpen(new Error("stream open failed"));
    // Let an unhandled rejection surface without attaching to the open promise.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });

  it("handles an abort fired synchronously by the request logger", async () => {
    const controller = new AbortController();
    const reason = new Error("request aborted");
    const { session, server } = await connect({
      logger: {
        ...recordingLogger(),
        debug: (message) => {
          if (message.startsWith("requesting status of ")) {
            controller.abort(reason);
          }
        },
      },
    });

    await expect(
      session.trackStatus(["ns"], "track", { signal: controller.signal }),
    ).rejects.toBe(reason);
    const bidi = server.transport.bidis[0]!;
    expect(streamErrorCode(await bidi.aborted)).toBe(StreamErrorCode.Cancelled);
    expect(streamErrorCode(await bidi.stopSending)).toBe(
      StreamErrorCode.Cancelled,
    );
  });
});

function recordingLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const log = (m: string) => {
    lines.push(m);
  };
  return { lines, debug: log, info: log, warn: log, error: log };
}

beforeEach(() => {
  transports = [];
  vi.stubGlobal("WebTransport", FakeTransport);
});

afterEach(() => {
  for (const t of transports) {
    t.close();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setupMessage(pairs: KeyValuePair[]): Uint8Array {
  return encodeFrame(ControlMessageType.Setup, (w) =>
    writeKeyValuePairs(w, pairs),
  );
}

function vi64(v: number): Uint8Array {
  const w = new Writer();
  w.writeVi64(v);
  return w.finish().slice();
}

// Resolves with the error that closed the session.
async function closeError(session: Session): Promise<SessionClosedError> {
  const err: unknown = await session.closed.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(SessionClosedError);
  return err as SessionClosedError;
}

async function expectClosedWith(session: Session, code: number) {
  const err = await closeError(session);
  expect(err.code).toBe(code);
  expect(err.cause).toBeInstanceOf(WireError);
  expect((err.cause as WireError).code).toBe(code);
  expect(transports[0]!.closeInfo?.closeCode).toBe(code);
}

describe("Session setup", () => {
  it("logs only the connection origin", async () => {
    const logger = recordingLogger();
    const url = new URL("https://example.com:8443/private?token=secret");
    const pending = Session.connect(url, { logger });
    const server = new FakeServer(transports[0]!);
    await server.acceptSetup();
    await pending;

    expect(
      logger.lines.filter((line) => line.startsWith("connecting to")),
    ).toEqual(["connecting to https://example.com:8443"]);
    expect(transports[0]!.url).toBe(url.href);
  });

  it("exchanges SETUP on unidirectional control streams", async () => {
    const pending = Session.connect(SERVER_URL);
    const server = new FakeServer(transports[0]!);
    const pairs = await server.acceptSetup({
      implementation: "relay/1",
      maxControlMessageSize: 100000,
      maxRequestUpdates: 4,
    });
    expect(pairs).toEqual([
      {
        type: SetupOptionType.MoqtImplementation,
        value: new TextEncoder().encode("moqjs"),
      },
    ]);
    const session = await pending;
    expect(session.peerSetup).toEqual({
      implementation: "relay/1",
      maxControlMessageSize: 100000,
      maxRequestUpdates: 4,
    });
    expect(transports[0]!.url).toBe(SERVER_URL);
    expect(transports[0]!.options).toEqual({ protocols: [MOQT_PROTOCOL] });
    expect(transports[0]!.clientUniStreams).toBe(1);
  });

  it("sends a configured MOQT_IMPLEMENTATION or none", async () => {
    let pending = Session.connect(SERVER_URL, { implementation: "app/2" });
    let server = new FakeServer(transports[0]!);
    expect(await server.acceptSetup()).toEqual([
      {
        type: SetupOptionType.MoqtImplementation,
        value: new TextEncoder().encode("app/2"),
      },
    ]);
    await pending;

    pending = Session.connect(SERVER_URL, { implementation: "" });
    server = new FakeServer(transports[1]!);
    expect(await server.acceptSetup()).toEqual([]);
    await pending;
  });

  it("ignores unknown setup options", async () => {
    const pending = Session.connect(SERVER_URL);
    const server = new FakeServer(transports[0]!);
    await server.readClientSetup();
    server.openStream().push(
      setupMessage([
        { type: 0x0a, value: 1 },
        { type: 0x0a, value: 2 },
        { type: 0x2f01, value: new Uint8Array(3) },
      ]),
    );
    expect((await pending).peerSetup).toEqual({});
  });

  it("sends greased setup options only when enabled", async () => {
    let pending = Session.connect(SERVER_URL, { grease: true });
    let server = new FakeServer(transports[0]!);
    const pairs = await server.acceptSetup();
    await pending;
    const greased = pairs.filter((kv) => isGrease(kv.type));
    expect(greased.length).toBeGreaterThanOrEqual(1);
    expect(pairs.length - greased.length).toBe(1);

    pending = Session.connect(SERVER_URL);
    server = new FakeServer(transports[1]!);
    expect((await server.acceptSetup()).some((kv) => isGrease(kv.type))).toBe(
      false,
    );
    await pending;
  });

  it("ignores greased setup options from the server", async () => {
    const pending = Session.connect(SERVER_URL);
    const server = new FakeServer(transports[0]!);
    await server.readClientSetup();
    server
      .openStream()
      .push(
        encodeSetup({ maxRequestUpdates: 3 }, [
          ...greaseKeyValuePairs(3),
          { type: greaseValue(0), value: new Uint8Array(1) },
          { type: greaseValue(0), value: new Uint8Array(2) },
        ]),
      );
    const session = await pending;
    expect(session.peerSetup).toEqual({ maxRequestUpdates: 3 });
  });

  it("passes certificate hashes to WebTransport", async () => {
    const raw = new Uint8Array(32).fill(1);
    const base64 = btoa(String.fromCharCode(...new Uint8Array(32).fill(2)));
    await connect({ serverCertificateHashes: [base64, raw] });
    expect(transports[0]!.options?.serverCertificateHashes).toEqual([
      { algorithm: "sha-256", value: new Uint8Array(32).fill(2) },
      { algorithm: "sha-256", value: raw },
    ]);
  });

  it("rejects a different negotiated protocol", async () => {
    const pending = Session.connect(`${SERVER_URL}?protocol=moqt-22`);
    await expect(pending).rejects.toBeInstanceOf(ProtocolError);
    expect(transports[0]!.closeInfo?.closeCode).toBe(
      SessionErrorCode.ProtocolViolation,
    );
    expect(transports[0]!.clientUniStreams).toBe(0);
  });

  it("continues with a warning if no protocol was negotiated", async () => {
    const logger = recordingLogger();
    const pending = Session.connect(`${SERVER_URL}?protocol=`, { logger });
    const server = new FakeServer(transports[0]!);
    await server.acceptSetup();
    await pending;
    expect(logger.lines).toContain(
      `server did not confirm ${MOQT_PROTOCOL}, continuing`,
    );
  });

  it("rejects a server SETUP with PATH", async () => {
    const pending = Session.connect(SERVER_URL);
    const server = new FakeServer(transports[0]!);
    await server.readClientSetup();
    server
      .openStream()
      .push(
        setupMessage([
          { type: SetupOptionType.Path, value: new Uint8Array([0x2f]) },
        ]),
      );
    await expect(pending).rejects.toMatchObject({
      code: SessionErrorCode.InvalidPath,
    });
    expect(transports[0]!.closeInfo?.closeCode).toBe(
      SessionErrorCode.InvalidPath,
    );
  });

  it("uses the default size limit for the server SETUP", async () => {
    const pending = Session.connect(SERVER_URL);
    const server = new FakeServer(transports[0]!);
    await server.readClientSetup();
    const big = new Uint8Array(DEFAULT_MAX_CONTROL_MESSAGE_SIZE);
    server.openStream().push(
      setupMessage([
        { type: 0x0b, value: big.subarray(0, 0xfff0) },
        { type: 0x0d, value: big.subarray(0, 0x20) },
      ]),
    );
    await expect(pending).rejects.toMatchObject({
      code: SessionErrorCode.FieldLengthExceeded,
    });
  });

  it("rejects when the control stream ends during SETUP", async () => {
    const pending = Session.connect(SERVER_URL);
    const server = new FakeServer(transports[0]!);
    await server.readClientSetup();
    const s = server.openStream();
    s.push(setupMessage([]).subarray(0, 2));
    s.close();
    await expect(pending).rejects.toMatchObject({
      code: SessionErrorCode.ClosedControlStream,
    });
  });

  it("rejects when the transport closes during setup", async () => {
    const pending = Session.connect(SERVER_URL);
    const server = new FakeServer(transports[0]!);
    await server.readClientSetup();
    server.transport.close({ closeCode: 7, reason: "no" });
    await expect(pending).rejects.toMatchObject({ code: 7, reason: "no" });
  });

  it("resets data streams that arrive before SETUP", async () => {
    const pending = Session.connect(SERVER_URL);
    const server = new FakeServer(transports[0]!);
    await server.readClientSetup();
    const data = server.openStream();
    data.push(vi64(0x10));
    await data.cancelled;
    server.openControlStream();
    await pending;
  });

  it("rejects when the connect signal aborts during setup", async () => {
    const ac = new AbortController();
    const pending = Session.connect(`${SERVER_URL}?delay-ready`, {
      signal: ac.signal,
    });
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(transports[0]!.closeInfo).toBeDefined();
  });

  it("rejects when the connect signal aborts while waiting for SETUP", async () => {
    const ac = new AbortController();
    const pending = Session.connect(SERVER_URL, { signal: ac.signal });
    const server = new FakeServer(transports[0]!);
    await server.readClientSetup();
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(transports[0]!.closeInfo).toEqual({ closeCode: 0, reason: "" });
  });

  it("rejects an already aborted signal without connecting", async () => {
    await expect(
      Session.connect(SERVER_URL, { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(transports).toHaveLength(0);
  });

  it("closes the session when the connect signal aborts later", async () => {
    const ac = new AbortController();
    const { session } = await connect({ signal: ac.signal });
    ac.abort();
    await expect(session.closed).resolves.toEqual({ code: 0, reason: "" });
    expect(transports[0]!.closeInfo).toEqual({ closeCode: 0, reason: "" });
  });
});

describe("Session control stream", () => {
  it("closes with UNEXPECTED_MESSAGE on an unknown message", async () => {
    const { session, server } = await connect();
    server.sendControl(encodeFrame(0x3, () => {}));
    await expectClosedWith(session, SessionErrorCode.UnexpectedMessage);
  });

  it("closes with UNEXPECTED_MESSAGE on a second SETUP", async () => {
    const { session, server } = await connect();
    server.sendControl(encodeSetup({}));
    await expectClosedWith(session, SessionErrorCode.UnexpectedMessage);
  });

  it("closes with CLOSED_CONTROL_STREAM when the peer ends it", async () => {
    const { session, server } = await connect();
    server.control!.close();
    await expectClosedWith(session, SessionErrorCode.ClosedControlStream);
  });

  it("closes with CLOSED_CONTROL_STREAM when it ends mid-message", async () => {
    const { session, server } = await connect();
    server.sendControl(new Uint8Array([0x10, 0x05, 0x00]));
    server.control!.close();
    await expectClosedWith(session, SessionErrorCode.ClosedControlStream);
  });

  it("closes with FIELD_LENGTH_EXCEEDED on an oversized message", async () => {
    const { session, server } = await connect();
    const w = new Writer();
    w.writeVi64(ControlMessageType.GoAway);
    w.writeVi64(DEFAULT_MAX_CONTROL_MESSAGE_SIZE + 1);
    server.sendControl(w.finish().slice());
    await expectClosedWith(session, SessionErrorCode.FieldLengthExceeded);
  });

  it("closes with PROTOCOL_VIOLATION on a second control stream", async () => {
    const { session, server } = await connect();
    server.openStream().push(encodeSetup({}));
    await expectClosedWith(session, SessionErrorCode.ProtocolViolation);
  });

  it("closes with INVALID_STREAM_HEADER on an unknown stream type", async () => {
    const { session, server } = await connect();
    const s = server.openStream();
    s.push(vi64(0x06));
    await s.cancelled;
    await expectClosedWith(session, SessionErrorCode.InvalidStreamHeader);
  });

  it("discards padding streams", async () => {
    const { session, server } = await connect();
    const s = server.openStream();
    s.push(vi64(StreamType.Padding));
    s.push(new Uint8Array(1000));
    s.close();
    server.sendControl(encodeGoAway({ newSessionUri: "", timeout: 0 }));
    await expect(session.closed).resolves.toEqual({
      code: 0,
      reason: "going away",
    });
  });

  it("cancels fetch streams for unknown requests", async () => {
    const { session, server } = await connect();
    const s = server.openStream();
    s.push(vi64(StreamType.FetchHeader));
    s.push(vi64(4));
    await s.cancelled;
    session.close();
    await expect(session.closed).resolves.toEqual({ code: 0, reason: "" });
  });

  it("ignores a stream that ends before its type", async () => {
    const { session, server } = await connect();
    const s = server.openStream();
    s.push(new Uint8Array([0x80]));
    s.close();
    server.sendControl(encodeGoAway({ newSessionUri: "", timeout: 0 }));
    await expect(session.closed).resolves.toEqual({
      code: 0,
      reason: "going away",
    });
  });

  it("passes the full GOAWAY URI to the callback and logs only its origin", async () => {
    const logger = recordingLogger();
    const ongoaway = vi.fn();
    const { session, server } = await connect({ logger, ongoaway });
    const newSessionUri = "https://user:pass@b/moq?token=secret#fragment";
    server.sendControl(encodeGoAway({ newSessionUri, timeout: 3000 }));
    await vi.waitFor(() =>
      expect(ongoaway).toHaveBeenCalledWith(newSessionUri, 3000),
    );
    expect(logger.lines.filter((line) => line.includes("GOAWAY"))).toEqual([
      "received GOAWAY to https://b with timeout 3000 ms",
    ]);
    expect(server.transport.closeInfo).toBeUndefined();
    await expect(session.subscribe(["ns"], "track")).rejects.toThrow(
      "going away",
    );
    session.close();
  });

  it("closes with UNEXPECTED_MESSAGE on a second GOAWAY", async () => {
    const { session, server } = await connect({ ongoaway: () => {} });
    const goAway = encodeGoAway({ newSessionUri: "", timeout: 0 });
    server.sendControl(goAway);
    server.sendControl(goAway);
    await expectClosedWith(session, SessionErrorCode.UnexpectedMessage);
  });

  it("closes with MALFORMED_MESSAGE on a GOAWAY with trailing bytes", async () => {
    const { session, server } = await connect();
    server.sendControl(
      encodeFrame(ControlMessageType.GoAway, (w) => {
        w.writeVi64(0);
        w.writeVi64(0);
        w.writeVi64(0);
      }),
    );
    await expectClosedWith(session, SessionErrorCode.MalformedMessage);
  });

  it("closes the session on GOAWAY without a handler", async () => {
    const logger = recordingLogger();
    const { session, server } = await connect({ logger });
    server.sendControl(encodeGoAway({ newSessionUri: "", timeout: 0 }));
    await expect(session.closed).resolves.toEqual({
      code: 0,
      reason: "going away",
    });
    expect(logger.lines).toContain(
      "received GOAWAY to (current URI) with timeout 0 ms",
    );
  });
});

describe("Session subscribe", () => {
  it("sends SUBSCRIBE on a new request stream with even request IDs", async () => {
    const { session, server } = await connect();
    const first = await subscribe(
      session,
      server,
      {},
      {
        trackAlias: 3,
        parameters: { expires: 1000, largestObject: { group: 4, object: 5 } },
        trackProperties: [{ type: 0x78, value: 9 }],
      },
    );
    expect(first.msg).toEqual({
      requestId: 0,
      track: { namespace: [bytes("ns")], name: bytes("track") },
      parameters: {},
    });
    expect(first.sub).toMatchObject({
      trackNamespace: [bytes("ns")],
      trackName: bytes("track"),
      trackAlias: 3,
      expires: 1000,
      largestObject: { group: 4, object: 5 },
      trackProperties: [{ type: 0x78, value: 9 }],
    });

    const pending = session.subscribe(
      ["a", new Uint8Array([0xff])],
      new Uint8Array([1, 2]),
    );
    const second = await server.acceptSubscribe();
    expect(second.msg).toMatchObject({
      requestId: 2,
      track: {
        namespace: [bytes("a"), new Uint8Array([0xff])],
        name: new Uint8Array([1, 2]),
      },
    });
    second.request.send(subscribeOk({ trackAlias: 4 }));
    await pending;
    expect(server.transport.clientBidiStreams).toBe(2);
  });

  it("encodes subscribe options as parameters", async () => {
    const { session, server } = await connect();
    session
      .subscribe(["ns"], "track", {
        priority: 200,
        groupOrder: GroupOrder.Descending,
        filter: { type: "latest-group" },
      })
      .catch(() => {});
    expect((await server.acceptSubscribe()).msg.parameters).toEqual({
      subscriberPriority: 200,
      groupOrder: 2,
      locationFilter: { type: LocationFilterType.RelativeStart, startGroup: 1 },
    });
  });

  it.each<[SubscribeOptions["filter"], MessageParameters["locationFilter"]]>([
    [{ type: "next-object" }, { type: LocationFilterType.NextObject }],
    [
      { type: "relative-start", startGroup: 3 },
      { type: LocationFilterType.RelativeStart, startGroup: 3 },
    ],
    [
      { type: "absolute-start", startGroup: 1, startObject: 2 },
      {
        type: LocationFilterType.AbsoluteStart,
        start: { group: 1, object: 2 },
      },
    ],
    [
      {
        type: "absolute-start-group-end",
        startGroup: 1,
        startObject: 2,
        endGroup: 5,
      },
      {
        type: LocationFilterType.AbsoluteStartGroupEnd,
        start: { group: 1, object: 2 },
        endGroup: 5,
      },
    ],
    [
      {
        type: "absolute-range",
        startGroup: 1,
        startObject: 2,
        endGroup: 5,
        endObject: 6,
      },
      {
        type: LocationFilterType.AbsoluteRange,
        start: { group: 1, object: 2 },
        end: { group: 5, object: 6 },
      },
    ],
  ])("encodes filter %j", async (filter, locationFilter) => {
    const { session, server } = await connect();
    session
      .subscribe(["ns"], "track", {
        filter,
        groupOrder: GroupOrder.Ascending,
      })
      .catch(() => {});
    expect((await server.acceptSubscribe()).msg.parameters).toEqual({
      groupOrder: 1,
      locationFilter,
    });
  });

  it("rejects an invalid track name without sending SUBSCRIBE", async () => {
    const { session, server } = await connect();
    await expect(
      session.subscribe(["ns"], new Uint8Array(4095)),
    ).rejects.toThrow("too long");
    expect(server.transport.clientBidiStreams).toBe(0);
    const { msg } = await subscribe(session, server);
    expect(msg.requestId).toBe(0);
  });

  it("rejects with SubscribeError on REQUEST_ERROR and closes the stream", async () => {
    const logger = recordingLogger();
    const { session, server } = await connect({ logger });
    const pending = session.subscribe(["ns"], "track");
    const { request } = await server.acceptSubscribe();
    request.send(
      encodeRequestError({
        errorCode: RequestErrorCode.DoesNotExist,
        retryInterval: 1001,
        reason: "not\nfound",
        details: [],
      }),
    );
    const err: unknown = await pending.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubscribeError);
    expect(err).toMatchObject({
      code: RequestErrorCode.DoesNotExist,
      retryInterval: 1001,
      reason: "not\nfound",
    });
    expect(logger.lines.some((l) => l.includes("not\\u000afound"))).toBe(true);
    expect(logger.lines.some((l) => l.includes("not\nfound"))).toBe(false);
    request.fin();
    await request.bidi.finished;
  });

  it("keeps the session open on REQUEST_ERROR with greased code and details", async () => {
    const { session, server } = await connect();
    const pending = session.subscribe(["ns"], "track");
    const { request } = await server.acceptSubscribe();
    request.send(
      encodeRequestError({
        errorCode: greaseValue(3),
        retryInterval: 0,
        reason: "",
        details: greaseKeyValuePairs(2),
      }),
    );
    await expect(pending).rejects.toMatchObject({ code: greaseValue(3) });
    const { sub, request: r2 } = await subscribe(
      session,
      server,
      {},
      {
        trackProperties: greaseKeyValuePairs(2),
      },
    );
    r2.send(
      encodePublishDone({
        statusCode: greaseValue(4),
        streamCount: 0,
        reason: "",
      }),
    );
    await expect(sub.done).resolves.toMatchObject({
      statusCode: greaseValue(4),
    });
    expect(transports[0]!.closeInfo).toBeUndefined();
  });

  it("reports the REDIRECT error detail", async () => {
    const { session, server } = await connect();
    const pending = session.subscribe(["ns"], "track");
    const { request } = await server.acceptSubscribe();
    const redirect = {
      connectUri: "https://other/moq",
      track: { namespace: [bytes("x")], name: bytes("y") },
    };
    request.send(
      encodeRequestError({
        errorCode: RequestErrorCode.Redirect,
        retryInterval: 0,
        reason: "",
        details: [encodeRedirect(redirect)],
      }),
    );
    await expect(pending).rejects.toMatchObject({ redirect });
  });

  it("closes with MALFORMED_MESSAGE on REDIRECT without detail", async () => {
    const { session, server } = await connect();
    session.subscribe(["ns"], "track").catch(() => {});
    const { request } = await server.acceptSubscribe();
    request.send(
      encodeRequestError({
        errorCode: RequestErrorCode.Redirect,
        retryInterval: 0,
        reason: "",
        details: [],
      }),
    );
    await expectClosedWith(session, SessionErrorCode.MalformedMessage);
  });

  it("ends on PUBLISH_DONE once all streams were received", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    request.send(
      encodePublishDone({
        statusCode: PublishDoneCode.TrackEnded,
        streamCount: 0,
        reason: "ended",
      }),
    );
    await expect(sub.done).resolves.toEqual({
      statusCode: PublishDoneCode.TrackEnded,
      streamCount: 0,
      reason: "ended",
    });
    expect((await sub.readable.getReader().read()).done).toBe(true);
    request.fin();
    await request.bidi.finished;
  });

  it("ends after a timeout when PUBLISH_DONE reports pending streams", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    request.send(
      encodePublishDone({ statusCode: 2, streamCount: 3, reason: "" }),
    );
    request.fin();
    await request.bidi.finished;
    let ended = false;
    void sub.done.then(() => (ended = true));
    await Promise.resolve();
    expect(ended).toBe(false);
    vi.advanceTimersByTime(PUBLISH_DONE_TIMEOUT_MS);
    await expect(sub.done).resolves.toMatchObject({ streamCount: 3 });
  });

  it("unsubscribe cancels the request stream", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    await sub.unsubscribe();
    expect(streamErrorCode(await request.bidi.aborted)).toBe(
      StreamErrorCode.Cancelled,
    );
    expect(streamErrorCode(await request.bidi.stopSending)).toBe(
      StreamErrorCode.Cancelled,
    );
    await expect(sub.done).resolves.toEqual({ reason: "unsubscribed" });
    expect((await sub.readable.getReader().read()).done).toBe(true);
  });

  it("unsubscribes when the readable is cancelled", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    await sub.readable.cancel();
    await request.bidi.aborted;
    await expect(sub.done).resolves.toEqual({ reason: "unsubscribed" });
  });

  it("rejects a pending subscribe when its signal aborts", async () => {
    const { session, server } = await connect();
    const ac = new AbortController();
    const pending = session.subscribe(["ns"], "track", { signal: ac.signal });
    const { request } = await server.acceptSubscribe();
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await request.bidi.aborted;
  });

  it("unsubscribes when the subscribe signal aborts later", async () => {
    const { session, server } = await connect();
    const ac = new AbortController();
    const { sub, request } = await subscribe(session, server, {
      signal: ac.signal,
    });
    ac.abort();
    await request.bidi.aborted;
    expect((await sub.readable.getReader().read()).done).toBe(true);
  });

  it("rejects an already aborted subscribe signal", async () => {
    const { session, server } = await connect();
    await expect(
      session.subscribe(["ns"], "track", { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(server.transport.clientBidiStreams).toBe(0);
  });

  it("fails when the publisher sends FIN before responding", async () => {
    const { session, server } = await connect();
    const pending = session.subscribe(["ns"], "track");
    const { request } = await server.acceptSubscribe();
    request.fin();
    await expect(pending).rejects.toThrow("before responding");
    await request.bidi.finished;
  });

  it("fails when the publisher sends FIN before PUBLISH_DONE", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    request.fin();
    await expect(sub.done).rejects.toThrow("before PUBLISH_DONE");
    await expect(sub.readable.getReader().read()).rejects.toBeInstanceOf(
      MoqError,
    );
  });

  it("fails when the publisher resets the request stream", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    request.reset();
    await expect(sub.done).rejects.toThrow("was reset");
    expect(server.transport.closeInfo).toBeUndefined();
  });

  it.each([
    ["a second SUBSCRIBE_OK", [subscribeOk(), subscribeOk()]],
    [
      "PUBLISH_DONE before SUBSCRIBE_OK",
      [encodePublishDone({ statusCode: 0, streamCount: 0, reason: "" })],
    ],
    [
      "PUBLISH_STATE_NOTIFY before SUBSCRIBE_OK",
      [encodePublishStateNotify({})],
    ],
    [
      "REQUEST_ERROR after SUBSCRIBE_OK",
      [
        subscribeOk(),
        encodeRequestError({
          errorCode: 0,
          retryInterval: 0,
          reason: "",
          details: [],
        }),
      ],
    ],
    [
      "REQUEST_OK",
      [encodeFrame(ControlMessageType.RequestOk, (w) => w.writeVi64(0))],
    ],
    ["an unknown message", [encodeFrame(0x3f, () => {})]],
    [
      "a message after PUBLISH_DONE",
      [
        subscribeOk(),
        encodePublishDone({ statusCode: 0, streamCount: 0, reason: "" }),
        encodePublishStateNotify({}),
      ],
    ],
  ])("closes with UNEXPECTED_MESSAGE on %s", async (_, messages) => {
    const { session, server } = await connect();
    session.subscribe(["ns"], "track").catch(() => {});
    const { request } = await server.acceptSubscribe();
    for (const m of messages) {
      request.send(m);
    }
    await expectClosedWith(session, SessionErrorCode.UnexpectedMessage);
  });

  it("closes with INVALID_PARAMETER on a parameter not allowed in SUBSCRIBE_OK", async () => {
    const { session, server } = await connect();
    session.subscribe(["ns"], "track").catch(() => {});
    const { request } = await server.acceptSubscribe();
    request.send(subscribeOk({ parameters: { subscriberPriority: 1 } }));
    await expectClosedWith(session, SessionErrorCode.InvalidParameter);
  });

  it("applies PUBLISH_STATE_NOTIFY", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    request.send(
      encodePublishStateNotify({
        largestObject: { group: 8, object: 1 },
        paused: true,
      }),
    );
    await vi.waitFor(() =>
      expect(sub.largestObject).toEqual({ group: 8, object: 1 }),
    );
  });

  it("closes with DUPLICATE_TRACK_ALIAS for another track", async () => {
    const { session, server } = await connect();
    await subscribe(session, server, {}, { trackAlias: 1 });
    const same = session.subscribe(["ns"], "track");
    (await server.acceptSubscribe()).request.send(
      subscribeOk({ trackAlias: 1 }),
    );
    await same;
    session.subscribe(["ns"], "other").catch(() => {});
    (await server.acceptSubscribe()).request.send(
      subscribeOk({ trackAlias: 1 }),
    );
    await expectClosedWith(session, SessionErrorCode.DuplicateTrackAlias);
  });

  it("allows reusing the track alias of an ended subscription", async () => {
    const { session, server } = await connect();
    const { sub } = await subscribe(session, server, {}, { trackAlias: 1 });
    await sub.unsubscribe();
    const pending = session.subscribe(["ns"], "other");
    (await server.acceptSubscribe()).request.send(
      subscribeOk({ trackAlias: 1 }),
    );
    await expect(pending).resolves.toMatchObject({ trackAlias: 1 });
  });

  it("calls the subscription's ongoaway on GOAWAY on its request stream", async () => {
    const ongoaway = vi.fn();
    const { session, server } = await connect();
    const { request } = await subscribe(session, server, { ongoaway });
    const goAway = encodeGoAway({ newSessionUri: "https://b/moq", timeout: 5 });
    request.send(goAway);
    await vi.waitFor(() =>
      expect(ongoaway).toHaveBeenCalledWith("https://b/moq", 5),
    );
    request.send(goAway);
    await expectClosedWith(session, SessionErrorCode.UnexpectedMessage);
  });

  it("fails open subscriptions when the session closes", async () => {
    const { session, server } = await connect();
    const { sub } = await subscribe(session, server);
    const pending = session.subscribe(["ns"], "track");
    await server.acceptSubscribe();
    session.close(0x10, "bye");
    await expect(sub.done).rejects.toBeInstanceOf(SessionClosedError);
    await expect(sub.readable.getReader().read()).rejects.toBeInstanceOf(
      SessionClosedError,
    );
    await expect(pending).rejects.toBeInstanceOf(SessionClosedError);
  });
});

describe("Session subscription update", () => {
  async function expectUpdate(request: ServerRequest): Promise<RequestUpdate> {
    return parseRequestUpdate(
      await request.expect(ControlMessageType.RequestUpdate),
    );
  }

  function requestOk(parameters: MessageParameters = {}): Uint8Array {
    return encodeRequestOk({ parameters, trackProperties: [] });
  }

  it("sends REQUEST_UPDATE with a new request ID and resolves on REQUEST_OK", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(
      session,
      server,
      {},
      { parameters: { expires: 1000 } },
    );
    expect(sub.expires).toBe(1000);
    const pending = sub.update();
    expect(await expectUpdate(request)).toEqual({
      requestId: 2,
      parameters: {},
    });
    request.send(
      requestOk({ expires: 5000, largestObject: { group: 4, object: 2 } }),
    );
    await pending;
    expect(sub.expires).toBe(5000);
    expect(sub.largestObject).toEqual({ group: 4, object: 2 });
    const { msg } = await subscribe(session, server);
    expect(msg.requestId).toBe(4);
  });

  it("keeps expires when REQUEST_OK omits it", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(
      session,
      server,
      {},
      { parameters: { expires: 1000 } },
    );
    const pending = sub.update({ priority: 1 });
    await expectUpdate(request);
    request.send(requestOk());
    await pending;
    expect(sub.expires).toBe(1000);
  });

  it.each<[UpdateOptions, MessageParameters]>([
    [{ paused: true }, { paused: true }],
    [{ paused: false }, { paused: false }],
    [{ priority: 3 }, { subscriberPriority: 3 }],
    [
      { filter: { type: "absolute-start", startGroup: 5, startObject: 0 } },
      {
        locationFilter: {
          type: LocationFilterType.AbsoluteStart,
          start: { group: 5, object: 0 },
        },
      },
    ],
    [{ filter: null }, { locationFilter: { type: LocationFilterType.None } }],
  ])("encodes update options %j", async (options, parameters) => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    sub.update(options).catch(() => {});
    expect((await expectUpdate(request)).parameters).toEqual(parameters);
  });

  it("subscribes paused", async () => {
    const { session, server } = await connect();
    session.subscribe(["ns"], "track", { paused: true }).catch(() => {});
    expect((await server.acceptSubscribe()).msg.parameters).toEqual({
      paused: true,
    });
  });

  it("settles updates in order", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    const first = sub.update({ paused: true });
    const second = sub.update({ paused: false });
    expect((await expectUpdate(request)).requestId).toBe(2);
    expect((await expectUpdate(request)).requestId).toBe(4);
    request.send(requestOk({ expires: 1 }));
    await first;
    expect(sub.expires).toBe(1);
    request.send(requestOk({ expires: 2 }));
    await second;
    expect(sub.expires).toBe(2);
  });

  it("waits while MAX_REQUEST_UPDATES updates are outstanding", async () => {
    const pendingSession = Session.connect(SERVER_URL);
    const server = new FakeServer(transports[0]!);
    await server.acceptSetup({ maxRequestUpdates: 1 });
    const session = await pendingSession;
    const { sub, request } = await subscribe(session, server);
    const first = sub.update({ priority: 1 });
    const second = sub.update({ priority: 2 });
    expect((await expectUpdate(request)).parameters).toEqual({
      subscriberPriority: 1,
    });
    let sent = false;
    const next = expectUpdate(request).then((m) => {
      sent = true;
      return m;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sent).toBe(false);
    request.send(requestOk());
    await first;
    expect(await next).toEqual({
      requestId: 4,
      parameters: { subscriberPriority: 2 },
    });
    request.send(requestOk());
    await second;
  });

  it("frees the update slot when the write fails", async () => {
    const pendingSession = Session.connect(SERVER_URL);
    const server = new FakeServer(transports[0]!);
    await server.acceptSetup({ maxRequestUpdates: 1 });
    const session = await pendingSession;
    const { sub, request } = await subscribe(session, server);
    const stream = sub as unknown as {
      request: { write(bytes: Uint8Array): Promise<void> };
    };
    const write = vi
      .spyOn(stream.request, "write")
      .mockRejectedValueOnce(new Error("write failed"));
    await expect(sub.update()).rejects.toThrow("failed to send REQUEST_UPDATE");
    write.mockRestore();
    const pending = sub.update();
    // Request IDs are not reused after a failed update.
    expect((await expectUpdate(request)).requestId).toBe(4);
    request.send(requestOk());
    await pending;
  });

  it("rejects with RequestUpdateError on REQUEST_ERROR", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    const first = sub.update({ priority: 1 });
    const second = sub.update({ priority: 2 });
    await expectUpdate(request);
    await expectUpdate(request);
    request.send(
      encodeRequestError({
        errorCode: RequestErrorCode.InvalidRange,
        retryInterval: 0,
        reason: "bad",
        details: [],
      }),
    );
    const err: unknown = await first.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestUpdateError);
    expect(err).toMatchObject({
      code: RequestErrorCode.InvalidRange,
      reason: "bad",
    });
    await expect(second).rejects.toBe(err);
    await expect(sub.update()).rejects.toThrow("not active");
    request.send(
      encodePublishDone({
        statusCode: PublishDoneCode.UpdateFailed,
        streamCount: 0,
        reason: "",
      }),
    );
    await expect(sub.done).resolves.toMatchObject({
      statusCode: PublishDoneCode.UpdateFailed,
    });
    expect(server.transport.closeInfo).toBeUndefined();
  });

  it("accepts the response to an outstanding update after PUBLISH_DONE", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    const pending = sub.update();
    await expectUpdate(request);
    request.send(
      encodePublishDone({ statusCode: 0, streamCount: 0, reason: "" }),
    );
    await sub.done;
    await expect(pending).rejects.toThrow("subscription ended");
    await expect(sub.update()).rejects.toThrow("not active");
    request.send(requestOk());
    request.fin();
    await request.bidi.finished;
    expect(server.transport.closeInfo).toBeUndefined();
  });

  it("rejects outstanding updates on unsubscribe", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    const pending = sub.update();
    await expectUpdate(request);
    await sub.unsubscribe();
    await expect(pending).rejects.toThrow("subscription ended");
  });

  it("rejects outstanding updates when the session closes", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    const pending = sub.update();
    await expectUpdate(request);
    session.close();
    await expect(pending).rejects.toBeInstanceOf(SessionClosedError);
    await expect(sub.update()).rejects.toThrow("not active");
  });

  it("closes with INVALID_FIELD on REQUEST_OK with track properties", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    sub.update().catch(() => {});
    await expectUpdate(request);
    request.send(
      encodeRequestOk({
        parameters: {},
        trackProperties: [{ type: 0x2, value: 1 }],
      }),
    );
    await expectClosedWith(session, SessionErrorCode.InvalidField);
  });

  it.each([
    ["REQUEST_OK", () => requestOk()],
    [
      "REQUEST_ERROR",
      () =>
        encodeRequestError({
          errorCode: 0,
          retryInterval: 0,
          reason: "",
          details: [],
        }),
    ],
  ])(
    "closes with UNEXPECTED_MESSAGE on %s without an outstanding update",
    async (_, message) => {
      const { session, server } = await connect();
      const { sub, request } = await subscribe(session, server);
      const pending = sub.update();
      await expectUpdate(request);
      request.send(requestOk());
      await pending;
      request.send(message());
      await expectClosedWith(session, SessionErrorCode.UnexpectedMessage);
    },
  );
});

describe("Session trackStatus", () => {
  async function acceptTrackStatus(
    server: FakeServer,
  ): Promise<{ request: ServerRequest; msg: Subscribe }> {
    const request = await server.acceptRequest();
    const msg = parseTrackStatus(
      await request.expect(ControlMessageType.TrackStatus),
    );
    return { request, msg };
  }

  const ok = encodeTrackStatusOk({ parameters: {}, trackProperties: [] });

  it("sends TRACK_STATUS with FIN and resolves with the track status", async () => {
    const { session, server } = await connect();
    await subscribe(session, server);
    const pending = session.trackStatus(["ns"], "track");
    const { request, msg } = await acceptTrackStatus(server);
    expect(msg).toEqual({
      requestId: 2,
      track: { namespace: [bytes("ns")], name: bytes("track") },
      parameters: {},
    });
    expect(await request.read()).toBeNull();
    request.send(
      encodeTrackStatusOk({
        parameters: { expires: 1000, largestObject: { group: 4, object: 5 } },
        trackProperties: [{ type: 0x78, value: 9 }],
      }),
    );
    request.fin();
    expect(await pending).toEqual({
      largestObject: { group: 4, object: 5 },
      expires: 1000,
      trackProperties: [{ type: 0x78, value: 9 }],
    });
    const next = session.subscribe(["ns"], "track");
    const { msg: sub } = await server.acceptSubscribe();
    expect(sub.requestId).toBe(4);
    next.catch(() => {});
  });

  it("resolves without LARGEST_OBJECT and EXPIRES", async () => {
    const { session, server } = await connect();
    const pending = session.trackStatus(["ns"], "track");
    const { request } = await acceptTrackStatus(server);
    request.send(ok);
    request.fin();
    const status = await pending;
    expect(status.largestObject).toBeUndefined();
    expect(status.expires).toBe(0);
  });

  it("encodes INCLUDE_PROPERTIES", async () => {
    const { session, server } = await connect();
    session
      .trackStatus(["ns"], "track", { includeProperties: false })
      .catch(() => {});
    const { msg } = await acceptTrackStatus(server);
    expect(msg.parameters).toEqual({ includeProperties: false });
  });

  it("rejects with TrackStatusError on REQUEST_ERROR", async () => {
    const { session, server } = await connect();
    const pending = session.trackStatus(["ns"], "track");
    const { request } = await acceptTrackStatus(server);
    const redirect = {
      connectUri: "https://other/moq",
      track: { namespace: [bytes("x")], name: bytes("y") },
    };
    request.send(
      encodeRequestError({
        errorCode: RequestErrorCode.Redirect,
        retryInterval: 1001,
        reason: "moved",
        details: [encodeRedirect(redirect)],
      }),
    );
    request.fin();
    const err: unknown = await pending.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrackStatusError);
    expect(err).toMatchObject({
      code: RequestErrorCode.Redirect,
      retryInterval: 1001,
      reason: "moved",
      redirect,
    });
    expect(server.transport.closeInfo).toBeUndefined();
  });

  it("fails when the publisher sends FIN before responding", async () => {
    const { session, server } = await connect();
    const pending = session.trackStatus(["ns"], "track");
    const { request } = await acceptTrackStatus(server);
    request.fin();
    await expect(pending).rejects.toThrow("before responding");
  });

  it("fails when the publisher resets the request stream", async () => {
    const { session, server } = await connect();
    const pending = session.trackStatus(["ns"], "track");
    const { request } = await acceptTrackStatus(server);
    request.reset();
    await expect(pending).rejects.toThrow("was reset");
    expect(server.transport.closeInfo).toBeUndefined();
  });

  it("ignores a GOAWAY on the request stream", async () => {
    const { session, server } = await connect();
    const pending = session.trackStatus(["ns"], "track");
    const { request } = await acceptTrackStatus(server);
    request.send(encodeGoAway({ newSessionUri: "", timeout: 0 }));
    request.send(ok);
    await expect(pending).resolves.toMatchObject({ expires: 0 });
  });

  it.each([
    ["SUBSCRIBE_OK", [subscribeOk()]],
    ["a message after REQUEST_OK", [ok, ok]],
    [
      "a second GOAWAY",
      [
        encodeGoAway({ newSessionUri: "", timeout: 0 }),
        encodeGoAway({ newSessionUri: "", timeout: 0 }),
      ],
    ],
  ])("closes with UNEXPECTED_MESSAGE on %s", async (_, messages) => {
    const { session, server } = await connect();
    const pending = session.trackStatus(["ns"], "track");
    const { request } = await acceptTrackStatus(server);
    for (const m of messages) {
      request.send(m);
    }
    await expectClosedWith(session, SessionErrorCode.UnexpectedMessage);
    await pending.catch(() => {});
  });

  it("closes with INVALID_PARAMETER on a parameter not allowed in TRACK_STATUS_OK", async () => {
    const { session, server } = await connect();
    const pending = session.trackStatus(["ns"], "track");
    const { request } = await acceptTrackStatus(server);
    request.send(
      encodeTrackStatusOk({
        parameters: { subscriberPriority: 1 },
        trackProperties: [],
      }),
    );
    await expectClosedWith(session, SessionErrorCode.InvalidParameter);
    await expect(pending).rejects.toBeInstanceOf(SessionClosedError);
  });

  it("cancels the request when its signal aborts", async () => {
    const { session, server } = await connect();
    const ac = new AbortController();
    const pending = session.trackStatus(["ns"], "track", {
      signal: ac.signal,
    });
    const { request } = await acceptTrackStatus(server);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(streamErrorCode(await request.bidi.stopSending)).toBe(
      StreamErrorCode.Cancelled,
    );
  });

  it("rejects an already aborted signal without sending TRACK_STATUS", async () => {
    const { session, server } = await connect();
    await expect(
      session.trackStatus(["ns"], "track", { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(server.transport.clientBidiStreams).toBe(0);
  });

  it("rejects with SessionClosedError when the session closes", async () => {
    const { session, server } = await connect();
    const pending = session.trackStatus(["ns"], "track");
    await acceptTrackStatus(server);
    session.close(0x10, "bye");
    await expect(pending).rejects.toBeInstanceOf(SessionClosedError);
    await expect(session.trackStatus(["ns"], "track")).rejects.toBeInstanceOf(
      SessionClosedError,
    );
  });
});

describe("Session incoming requests", () => {
  function publish(requestId: number): Uint8Array {
    return encodePublish({
      requestId,
      track: { namespace: [], name: bytes("t") },
      trackAlias: 0,
      parameters: {},
      trackProperties: [],
    });
  }

  it("rejects server requests with NOT_SUPPORTED", async () => {
    const { session, server } = await connect();
    const request = server.openRequest();
    request.send(publish(1));
    const m = parseRequestError(
      await request.expect(ControlMessageType.RequestError),
    );
    expect(m).toMatchObject({
      errorCode: RequestErrorCode.NotSupported,
      retryInterval: 0,
    });
    await request.bidi.finished;
    request.fin();
    session.close();
    await expect(session.closed).resolves.toEqual({ code: 0, reason: "" });
  });

  it("closes with INVALID_REQUEST_ID on an even request ID", async () => {
    const { session, server } = await connect();
    server.openRequest().send(publish(2));
    await expectClosedWith(session, SessionErrorCode.InvalidRequestId);
  });

  it("closes with INVALID_REQUEST_ID on a duplicate request ID", async () => {
    const { session, server } = await connect();
    const first = server.openRequest();
    first.send(publish(3));
    await first.expect(ControlMessageType.RequestError);
    server.openRequest().send(publish(3));
    await expectClosedWith(session, SessionErrorCode.InvalidRequestId);
  });

  it("closes with UNEXPECTED_MESSAGE on a non-request first message", async () => {
    const { session, server } = await connect();
    server.openRequest().send(subscribeOk());
    await expectClosedWith(session, SessionErrorCode.UnexpectedMessage);
  });

  it("closes with MALFORMED_MESSAGE on a request without Request ID", async () => {
    const { session, server } = await connect();
    server.openRequest().send(encodeFrame(ControlMessageType.Fetch, () => {}));
    await expectClosedWith(session, SessionErrorCode.MalformedMessage);
  });
});

describe("Session termination", () => {
  it("closes the session with a code and reason", async () => {
    const { session, server } = await connect();
    session.close(0x10, "bye");
    await expect(session.closed).resolves.toEqual({
      code: 0x10,
      reason: "bye",
    });
    expect(server.transport.closeInfo).toEqual({
      closeCode: 0x10,
      reason: "bye",
    });
    await expect(session.subscribe(["ns"], "track")).rejects.toBeInstanceOf(
      SessionClosedError,
    );
  });

  it("resolves closed when the peer closes the transport", async () => {
    const { session, server } = await connect();
    server.transport.close({ closeCode: 5, reason: "done" });
    await expect(session.closed).resolves.toEqual({ code: 5, reason: "done" });
  });
});

function subgroupHeader(h: Partial<SubgroupHeader> = {}): Uint8Array {
  return encodeWire((w) =>
    writeSubgroupHeader(w, {
      trackAlias: 7,
      groupId: 5,
      subgroupIdMode: SubgroupIdMode.Zero,
      hasProperties: false,
      endOfGroup: false,
      firstObject: false,
      ...h,
    }),
  );
}

// Encodes subgroup objects with consecutive Object IDs from first.
function subgroupObjects(
  first: number,
  payloads: Uint8Array[],
  hasProperties = false,
): Uint8Array {
  return encodeWire((w) => {
    let prev: number | undefined;
    payloads.forEach((payload, i) => {
      const objectId = first + i;
      writeSubgroupObject(
        w,
        {
          objectId,
          properties: [],
          status: ObjectStatusCode.Normal,
          payload,
        },
        hasProperties,
        prev,
      );
      prev = objectId;
    });
  });
}

function encodeWire(f: (w: Writer) => void): Uint8Array {
  const w = new Writer();
  f(w);
  return w.finish().slice();
}

describe("Session data plane", () => {
  it("delivers subgroup objects with resolved fields", async () => {
    const { session, server } = await connect();
    const { sub } = await subscribe(
      session,
      server,
      {},
      {
        trackProperties: [
          { type: TrackPropertyType.DefaultPublisherPriority, value: 9 },
        ],
      },
    );
    const s = server.openStream();
    s.push(
      subgroupHeader({
        subgroupIdMode: SubgroupIdMode.FirstObjectId,
        hasProperties: true,
      }),
    );
    s.push(
      encodeWire((w) => {
        writeSubgroupObject(
          w,
          {
            objectId: 3,
            properties: [{ type: 2, value: 1 }],
            status: ObjectStatusCode.Normal,
            payload: bytes("a"),
          },
          true,
        );
        writeSubgroupObject(
          w,
          {
            objectId: 4,
            properties: [],
            status: ObjectStatusCode.EndOfGroup,
            payload: new Uint8Array(),
          },
          true,
          3,
        );
      }),
    );
    s.close();
    const reader = sub.readable.getReader();
    expect((await reader.read()).value).toEqual({
      groupId: 5,
      subgroupId: 3,
      objectId: 3,
      status: ObjectStatus.Normal,
      publisherPriority: 9,
      properties: [{ type: 2, value: 1 }],
      payload: bytes("a"),
    });
    expect((await reader.read()).value).toMatchObject({
      subgroupId: 3,
      objectId: 4,
      status: ObjectStatus.EndOfGroup,
      payload: new Uint8Array(),
    });
  });

  it("uses the publisher priority and subgroup ID from the header", async () => {
    const { session, server } = await connect();
    const { sub } = await subscribe(session, server);
    const s = server.openStream();
    s.push(
      subgroupHeader({
        subgroupIdMode: SubgroupIdMode.Present,
        subgroupId: 2,
        publisherPriority: 1,
      }),
    );
    s.push(subgroupObjects(0, [bytes("x")]));
    const { value } = await sub.readable.getReader().read();
    expect(value).toMatchObject({
      subgroupId: 2,
      publisherPriority: 1,
      properties: [],
    });
  });

  it("defaults the publisher priority to 128", async () => {
    const { session, server } = await connect();
    const { sub } = await subscribe(session, server);
    const s = server.openStream();
    s.push(subgroupHeader());
    s.push(subgroupObjects(0, [bytes("x")]));
    const { value } = await sub.readable.getReader().read();
    expect(value).toMatchObject({ subgroupId: 0, publisherPriority: 128 });
  });

  it("closes with MALFORMED_KEY_VALUE on a default priority above 255", async () => {
    const { session, server } = await connect();
    const pending = session.subscribe(["ns"], "track");
    const { request } = await server.acceptSubscribe();
    request.send(
      subscribeOk({
        trackProperties: [
          { type: TrackPropertyType.DefaultPublisherPriority, value: 256 },
        ],
      }),
    );
    await expect(pending).rejects.toBeInstanceOf(SessionClosedError);
    await expectClosedWith(session, SessionErrorCode.MalformedKeyValue);
  });

  it("holds a stream with an unknown alias until SUBSCRIBE_OK", async () => {
    const { session, server } = await connect();
    const pending = session.subscribe(["ns"], "track");
    const { request } = await server.acceptSubscribe();
    const s = server.openStream();
    s.push(subgroupHeader());
    s.push(subgroupObjects(0, [bytes("early")]));
    await new Promise((resolve) => setTimeout(resolve, 10));
    request.send(subscribeOk());
    const sub = await pending;
    const { value } = await sub.readable.getReader().read();
    expect(value?.payload).toEqual(bytes("early"));
  });

  it("cancels a stream whose alias stays unknown", async () => {
    const { server } = await connect();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const s = server.openStream();
    s.push(subgroupHeader({ trackAlias: 99 }));
    let cancelled = false;
    void s.cancelled.then(() => (cancelled = true));
    await vi.advanceTimersByTimeAsync(UNKNOWN_TRACK_ALIAS_TIMEOUT_MS - 1);
    expect(cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(streamErrorCode(await s.cancelled)).toBe(StreamErrorCode.Cancelled);
  });

  it("cancels late streams of an ended subscription without waiting", async () => {
    const { session, server } = await connect();
    const { sub } = await subscribe(session, server);
    await sub.unsubscribe();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const s = server.openStream();
    s.push(subgroupHeader());
    await s.cancelled;
  });

  it("cancels an idle subgroup stream after unsubscribe", async () => {
    const { session, server } = await connect();
    const { sub } = await subscribe(session, server);
    const s = server.openStream();
    s.push(subgroupHeader());
    s.push(subgroupObjects(0, [bytes("a")]));
    const reader = sub.readable.getReader();
    await reader.read();
    reader.releaseLock();
    await sub.unsubscribe();
    expect(streamErrorCode(await s.cancelled)).toBe(StreamErrorCode.Cancelled);
  });

  it("keeps a shared subgroup stream open until its last subscription ends", async () => {
    const { session, server } = await connect();
    const a = await subscribe(session, server);
    const b = await subscribe(session, server);
    const s = server.openStream();
    s.push(subgroupHeader());
    s.push(subgroupObjects(0, [bytes("x")]));
    const aReader = a.sub.readable.getReader();
    const bReader = b.sub.readable.getReader();
    expect((await aReader.read()).value?.payload).toEqual(bytes("x"));
    expect((await bReader.read()).value?.payload).toEqual(bytes("x"));

    await a.sub.unsubscribe();
    s.push(subgroupObjects(1, [bytes("y")]));
    expect((await bReader.read()).value?.payload).toEqual(bytes("y"));

    await bReader.cancel();
    expect(streamErrorCode(await s.cancelled)).toBe(StreamErrorCode.Cancelled);
  });

  it("cancels a partial subgroup object when the PUBLISH_DONE drain times out", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    const s = server.openStream();
    s.push(subgroupHeader());
    s.push(subgroupObjects(0, [bytes("x")]));
    await sub.readable.getReader().read();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    s.push(subgroupObjects(1, [bytes("abc")]).subarray(0, 3));
    request.send(
      encodePublishDone({ statusCode: 2, streamCount: 1, reason: "" }),
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(PUBLISH_DONE_TIMEOUT_MS + 1);
    await expect(sub.done).resolves.toMatchObject({ streamCount: 1 });
    expect(streamErrorCode(await s.cancelled)).toBe(StreamErrorCode.Cancelled);
    expect(server.transport.closeInfo).toBeUndefined();
  });

  it("closes with TRUNCATED_OBJECT on FIN inside an object", async () => {
    const { session, server } = await connect();
    await subscribe(session, server);
    const s = server.openStream();
    s.push(subgroupHeader());
    s.push(subgroupObjects(0, [bytes("abc")]).subarray(0, 3));
    s.close();
    await expectClosedWith(session, SessionErrorCode.TruncatedObject);
  });

  it("closes with INVALID_STREAM_HEADER on a reserved subgroup ID mode", async () => {
    const { session, server } = await connect();
    const s = server.openStream();
    s.push(new Uint8Array([0x16, 0x07, 0x05]));
    await expectClosedWith(session, SessionErrorCode.InvalidStreamHeader);
  });

  it("ignores a stream that ends inside its header", async () => {
    const { session, server } = await connect();
    const s = server.openStream();
    s.push(new Uint8Array([0x10, 0x07]));
    s.close();
    server.sendControl(encodeGoAway({ newSessionUri: "", timeout: 0 }));
    await expect(session.closed).resolves.toEqual({
      code: 0,
      reason: "going away",
    });
  });

  it("ends after PUBLISH_DONE once the counted streams finished or reset", async () => {
    const { session, server } = await connect();
    const { sub, request } = await subscribe(session, server);
    const reader = sub.readable.getReader();
    const s1 = server.openStream();
    s1.push(subgroupHeader({ groupId: 1 }));
    s1.push(subgroupObjects(0, [bytes("a")]));
    const s2 = server.openStream();
    s2.push(subgroupHeader({ groupId: 2 }));
    s2.push(subgroupObjects(0, [bytes("b")]));
    await reader.read();
    await reader.read();
    request.send(
      encodePublishDone({ statusCode: 2, streamCount: 2, reason: "" }),
    );
    let ended = false;
    void sub.done.then(() => (ended = true));
    s1.close();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ended).toBe(false);
    s2.reset();
    await expect(sub.done).resolves.toMatchObject({ streamCount: 2 });
    expect((await reader.read()).done).toBe(true);
  });

  it("delivers datagrams", async () => {
    const { session, server } = await connect();
    const { sub } = await subscribe(session, server);
    server.transport.dgrams.push(
      encodeObjectDatagram({
        trackAlias: 7,
        groupId: 3,
        objectId: 4,
        properties: [],
        status: ObjectStatusCode.Normal,
        payload: bytes("d"),
        endOfGroup: false,
      }),
    );
    const { value } = await sub.readable.getReader().read();
    expect(value).toEqual({
      groupId: 3,
      objectId: 4,
      status: ObjectStatus.Normal,
      publisherPriority: 128,
      properties: [],
      payload: bytes("d"),
    });
  });

  it("drops datagrams for a full subscription and resumes when there is room", async () => {
    const { session, server } = await connect();
    const { sub } = await subscribe(session, server);
    const { sub: other } = await subscribe(
      session,
      server,
      {},
      { trackAlias: 8 },
    );
    const sendDatagram = (trackAlias: number, objectId: number) => {
      server.transport.dgrams.push(
        encodeObjectDatagram({
          trackAlias,
          groupId: 0,
          objectId,
          properties: [],
          status: ObjectStatusCode.Normal,
          payload: bytes("d"),
          endOfGroup: false,
        }),
      );
    };

    const queueCapacity = 16;
    for (let objectId = 0; objectId <= queueCapacity; objectId++) {
      sendDatagram(7, objectId);
    }
    // The other subscription receives its datagram after the overflow is handled.
    sendDatagram(8, 0);
    expect(await other.readable.getReader().read()).toMatchObject({
      value: { objectId: 0 },
    });

    const reader = sub.readable.getReader();
    expect(await reader.read()).toMatchObject({ value: { objectId: 0 } });
    const nextObjectId = queueCapacity + 1;
    sendDatagram(7, nextObjectId);
    for (let objectId = 1; objectId < queueCapacity; objectId++) {
      expect(await reader.read()).toMatchObject({ value: { objectId } });
    }
    expect(await reader.read()).toMatchObject({
      value: { objectId: nextObjectId },
    });
  });

  it("drops padding and datagrams for unknown aliases", async () => {
    const { session, server } = await connect();
    const { sub } = await subscribe(session, server);
    server.transport.dgrams.push(
      encodeWire((w) => w.writeVi64(PADDING_DATAGRAM_TYPE)),
    );
    server.transport.dgrams.push(
      encodeObjectDatagram({
        trackAlias: 8,
        groupId: 0,
        objectId: 0,
        properties: [],
        status: ObjectStatusCode.Normal,
        payload: bytes("other"),
        endOfGroup: false,
      }),
    );
    server.transport.dgrams.push(
      encodeObjectDatagram({
        trackAlias: 7,
        groupId: 0,
        objectId: 1,
        properties: [],
        status: ObjectStatusCode.EndOfTrack,
        payload: new Uint8Array(),
        endOfGroup: false,
      }),
    );
    const { value } = await sub.readable.getReader().read();
    expect(value).toMatchObject({
      objectId: 1,
      status: ObjectStatus.EndOfTrack,
    });
  });

  it("closes with INVALID_STREAM_HEADER on an unknown datagram type", async () => {
    const { session, server } = await connect();
    server.transport.dgrams.push(new Uint8Array([0x10, 0x07, 0x00]));
    await expectClosedWith(session, SessionErrorCode.InvalidStreamHeader);
  });
});

async function acceptFetch(
  server: FakeServer,
): Promise<{ request: ServerRequest; msg: FetchMessage }> {
  const request = await server.acceptRequest();
  const msg = parseFetch(await request.expect(ControlMessageType.Fetch));
  return { request, msg };
}

function fetchOk(m: Partial<FetchOk> = {}): Uint8Array {
  return encodeFetchOk({ parameters: {}, trackProperties: [], ...m });
}

function fetchObject(
  groupId: number,
  objectId: number,
  payload = "",
): FetchEntry {
  return {
    type: "object",
    groupId,
    subgroupId: 0,
    objectId,
    publisherPriority: 1,
    properties: [],
    payload: bytes(payload),
  };
}

// Opens a fetch stream for requestId and sends entries.
function openFetchStream(
  server: FakeServer,
  requestId: varint,
  entries: FetchEntry[],
  order: WireGroupOrder = WireGroupOrder.Ascending,
): OpenedStream {
  const s = server.openStream();
  s.push(
    encodeWire((w) => {
      writeFetchHeader(w, requestId);
      let prior: FetchPrior | undefined;
      for (const e of entries) {
        writeFetchEntry(w, e, prior, order);
        prior = nextFetchPrior(prior, e);
      }
    }),
  );
  return s;
}

async function collect(f: Fetch): Promise<FetchRecord[]> {
  const out: FetchRecord[] = [];
  for await (const r of f) {
    out.push(r);
  }
  return out;
}

function gapRecord(
  start: [number, varint],
  end: [number, varint],
  status = GapStatus.DoesNotExist,
): FetchRecord {
  return {
    type: "gap",
    status,
    start: { group: start[0], object: start[1] },
    end: { group: end[0], object: end[1] },
  };
}

describe("Session fetch", () => {
  it("sends FETCH and delivers objects, gaps and end markers", async () => {
    const { session, server } = await connect();
    const pending = session.fetch(["ns"], "track", {
      start: { group: 1, object: 0 },
      end: { group: 3 },
    });
    const { request, msg } = await acceptFetch(server);
    expect(msg).toEqual({
      requestId: 0,
      track: { namespace: [bytes("ns")], name: bytes("track") },
      parameters: {
        locationFilter: {
          type: LocationFilterType.AbsoluteStartGroupEnd,
          start: { group: 1, object: 0 },
          endGroup: 3,
        },
      },
    });
    request.send(
      fetchOk({
        parameters: { expires: 50, largestObject: { group: 2, object: 4 } },
        trackProperties: [{ type: 2, value: 1 }],
      }),
    );
    const f = await pending;
    expect(f.expires).toBe(50);
    expect(f.largestObject).toEqual({ group: 2, object: 4 });
    expect(f.trackProperties).toEqual([{ type: 2, value: 1 }]);
    const s = openFetchStream(server, 0, [
      fetchObject(1, 1, "a"),
      { type: "end-of-group" },
      {
        type: "end-of-range",
        status: EndOfRange.Gone,
        groupId: 2,
        objectId: 1,
      },
      fetchObject(2, 2, "b"),
    ]);
    s.close();
    expect(await collect(f)).toEqual([
      gapRecord([1, 0], [1, 0]),
      {
        type: "object",
        groupId: 1,
        subgroupId: 0,
        objectId: 1,
        status: ObjectStatus.Normal,
        publisherPriority: 1,
        properties: [],
        payload: bytes("a"),
      },
      { type: "end-of-group", location: { group: 1, object: 1 } },
      gapRecord([2, 0], [2, 1], GapStatus.Gone),
      expect.objectContaining({ type: "object", groupId: 2, objectId: 2 }),
      gapRecord([2, 3], [2, 4]),
    ]);
    await expect(f.done).resolves.toBeUndefined();
    request.fin();
    await request.bidi.finished;
  });

  it("encodes fetch options as parameters", async () => {
    const { session, server } = await connect();
    const cases: [FetchOptions, MessageParameters][] = [
      [{}, {}],
      [
        { start: { group: 2, object: 1 } },
        {
          locationFilter: {
            type: LocationFilterType.AbsoluteStart,
            start: { group: 2, object: 1 },
          },
        },
      ],
      [
        {
          end: { group: 4, object: 2 },
          priority: 3,
          groupOrder: GroupOrder.Descending,
          fillTimeout: 100,
        },
        {
          subscriberPriority: 3,
          groupOrder: WireGroupOrder.Descending,
          fillTimeout: 100,
          locationFilter: {
            type: LocationFilterType.AbsoluteRange,
            start: { group: 0, object: 0 },
            end: { group: 4, object: 2 },
          },
        },
      ],
    ];
    for (const [options, parameters] of cases) {
      void session.fetch(["ns"], "track", options).catch(() => {});
      const { msg } = await acceptFetch(server);
      expect(msg.parameters).toEqual(parameters);
    }
  });

  it("rejects with FetchError on REQUEST_ERROR", async () => {
    const { session, server } = await connect();
    const pending = session.fetch(["ns"], "track");
    const { request } = await acceptFetch(server);
    request.send(
      encodeRequestError({
        errorCode: RequestErrorCode.InvalidRange,
        retryInterval: 0,
        reason: "empty",
        details: [],
      }),
    );
    request.fin();
    const err: unknown = await pending.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FetchError);
    expect(err).toMatchObject({
      code: RequestErrorCode.InvalidRange,
      reason: "empty",
    });
    await request.bidi.finished;
    const s = openFetchStream(server, 0, []);
    await s.cancelled;
  });

  it("holds a data stream that arrives before FETCH_OK", async () => {
    const { session, server } = await connect();
    const pending = session.fetch(["ns"], "track", {
      start: { group: 0, object: 0 },
      end: { group: 0, object: 1 },
    });
    const { request } = await acceptFetch(server);
    const s = openFetchStream(server, 0, [fetchObject(0, 0)]);
    s.close();
    await new Promise((r) => setTimeout(r, 0));
    request.send(fetchOk());
    const f = await pending;
    expect(await collect(f)).toEqual([
      expect.objectContaining({ type: "object", objectId: 0 }),
      gapRecord([0, 1], [0, 1]),
    ]);
  });

  it("reports gaps in descending group order", async () => {
    const { session, server } = await connect();
    const pending = session.fetch(["ns"], "track", {
      groupOrder: GroupOrder.Descending,
    });
    const { request } = await acceptFetch(server);
    request.send(
      fetchOk({ parameters: { largestObject: { group: 3, object: 0 } } }),
    );
    const f = await pending;
    const s = openFetchStream(
      server,
      0,
      [fetchObject(3, 0), fetchObject(1, 0)],
      WireGroupOrder.Descending,
    );
    s.close();
    expect(await collect(f)).toEqual([
      expect.objectContaining({ groupId: 3, objectId: 0 }),
      gapRecord([2, 0], [2, MAX_VI64]),
      expect.objectContaining({ groupId: 1, objectId: 0 }),
      gapRecord([1, 1], [1, MAX_VI64]),
      gapRecord([0, 0], [0, MAX_VI64]),
    ]);
  });

  it("cancels the request and data streams when iteration stops", async () => {
    const { session, server } = await connect();
    const pending = session.fetch(["ns"], "track");
    const { request } = await acceptFetch(server);
    request.send(fetchOk());
    const f = await pending;
    const s = openFetchStream(server, 0, [fetchObject(0, 0)]);
    for await (const r of f) {
      expect(r.type).toBe("object");
      break;
    }
    expect(streamErrorCode(await request.bidi.aborted)).toBe(
      StreamErrorCode.Cancelled,
    );
    expect(streamErrorCode(await request.bidi.stopSending)).toBe(
      StreamErrorCode.Cancelled,
    );
    expect(streamErrorCode(await s.cancelled)).toBe(StreamErrorCode.Cancelled);
    await expect(f.done).resolves.toBeUndefined();
  });

  it("cancels a pending fetch when its signal aborts", async () => {
    const { session, server } = await connect();
    const ac = new AbortController();
    const pending = session.fetch(["ns"], "track", { signal: ac.signal });
    const { request } = await acceptFetch(server);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(streamErrorCode(await request.bidi.aborted)).toBe(
      StreamErrorCode.Cancelled,
    );
  });

  it("fails when the data stream is reset", async () => {
    const { session, server } = await connect();
    const pending = session.fetch(["ns"], "track");
    const { request } = await acceptFetch(server);
    request.send(fetchOk());
    const f = await pending;
    const s = openFetchStream(server, 0, [fetchObject(0, 0)]);
    const reader = f.readable.getReader();
    expect((await reader.read()).value?.type).toBe("object");
    s.reset();
    await expect(f.done).rejects.toThrow("was reset");
    await expect(reader.read()).rejects.toThrow("was reset");
  });

  it("fails when the publisher closes the request before responding", async () => {
    const { session, server } = await connect();
    const pending = session.fetch(["ns"], "track");
    const { request } = await acceptFetch(server);
    request.fin();
    await expect(pending).rejects.toThrow("before responding");
  });

  it("finishes the request stream after the publisher's FIN", async () => {
    const { session, server } = await connect();
    const pending = session.fetch(["ns"], "track");
    const { request } = await acceptFetch(server);
    request.send(fetchOk());
    request.fin();
    const f = await pending;
    await request.bidi.finished;
    openFetchStream(server, 0, [fetchObject(0, 0)]).close();
    expect(await collect(f)).toHaveLength(1);
  });

  it("cancels a second data stream for the same fetch", async () => {
    const { session, server } = await connect();
    const pending = session.fetch(["ns"], "track");
    const { request } = await acceptFetch(server);
    request.send(fetchOk());
    await pending;
    openFetchStream(server, 0, []);
    const second = openFetchStream(server, 0, []);
    await second.cancelled;
  });

  it("closes with MALFORMED_OBJECT on invalid serialization flags", async () => {
    const { session, server } = await connect();
    const pending = session.fetch(["ns"], "track");
    const { request } = await acceptFetch(server);
    request.send(fetchOk());
    await pending;
    const s = openFetchStream(server, 0, []);
    s.push(hex("80 82"));
    await expectClosedWith(session, SessionErrorCode.MalformedObject);
  });

  it("closes with TRUNCATED_OBJECT on FIN inside an object", async () => {
    const { session, server } = await connect();
    const pending = session.fetch(["ns"], "track");
    const { request } = await acceptFetch(server);
    request.send(fetchOk());
    await pending;
    const s = openFetchStream(server, 0, []);
    s.push(hex("1c 00"));
    s.close();
    await expectClosedWith(session, SessionErrorCode.TruncatedObject);
  });

  it("closes with INVALID_PARAMETER on a parameter not allowed in FETCH_OK", async () => {
    const { session, server } = await connect();
    session.fetch(["ns"], "track").catch(() => {});
    const { request } = await acceptFetch(server);
    request.send(fetchOk({ parameters: { paused: true } }));
    await expectClosedWith(session, SessionErrorCode.InvalidParameter);
  });

  it("fails open fetches when the session closes", async () => {
    const { session, server } = await connect();
    const pending = session.fetch(["ns"], "track");
    const { request } = await acceptFetch(server);
    request.send(fetchOk());
    const f = await pending;
    const other = session.fetch(["ns"], "track");
    await acceptFetch(server);
    session.close();
    await expect(f.done).rejects.toBeInstanceOf(SessionClosedError);
    await expect(other).rejects.toBeInstanceOf(SessionClosedError);
  });
});

describe("Session subscribe with fill", () => {
  it("sends FILL_PARAMETERS and delivers the fill stream", async () => {
    const { session, server } = await connect();
    const { sub, msg } = await subscribe(
      session,
      server,
      {
        filter: { type: "next-object" },
        fill: { filter: { type: "relative-start", startGroup: 2 } },
      },
      { parameters: { largestObject: { group: 5, object: 1 } } },
    );
    expect(msg.parameters.fillParameters).toEqual({
      groupOrder: WireGroupOrder.Ascending,
      locationFilter: { type: LocationFilterType.RelativeStart, startGroup: 2 },
    });
    const s = openFetchStream(server, msg.requestId, [
      fetchObject(4, 0),
      fetchObject(5, 1),
    ]);
    s.close();
    expect(await collect(sub.fill!)).toEqual([
      expect.objectContaining({ groupId: 4, objectId: 0 }),
      gapRecord([4, 1], [5, 0]),
      expect.objectContaining({ groupId: 5, objectId: 1 }),
    ]);
  });

  it("ends the fill without records when the range is empty", async () => {
    const { session, server } = await connect();
    const { sub } = await subscribe(session, server, { fill: {} });
    await expect(sub.fill!.done).resolves.toBeUndefined();
    expect(await collect(sub.fill!)).toEqual([]);
  });

  it.each(["finished", "open"] as const)(
    "drains when the only data stream is a fill (%s at PUBLISH_DONE)",
    async (state) => {
      const { session, server } = await connect();
      const { sub, msg, request } = await subscribe(
        session,
        server,
        { fill: {} },
        { parameters: { largestObject: { group: 0, object: 0 } } },
      );
      const fill = openFetchStream(server, msg.requestId, [fetchObject(0, 0)]);
      if (state === "finished") {
        fill.close();
        await sub.fill!.done;
      } else {
        const reader = sub.fill!.readable.getReader();
        expect((await reader.read()).value?.type).toBe("object");
        reader.releaseLock();
      }

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let ended = false;
      void sub.done.then(
        () => (ended = true),
        () => {},
      );
      request.send(
        encodePublishDone({ statusCode: 2, streamCount: 1, reason: "" }),
      );
      request.fin();
      await request.bidi.finished;
      if (state === "open") {
        expect(ended).toBe(false);
        fill.reset();
        await expect(sub.fill!.done).rejects.toThrow("was reset");
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(ended).toBe(true);
      await expect(sub.done).resolves.toMatchObject({ streamCount: 1 });
    },
  );

  it.each(["cancelled", "late"] as const)(
    "drains when the fill stream opens after PUBLISH_DONE (fill %s)",
    async (state) => {
      const { session, server } = await connect();
      const { sub, msg, request } = await subscribe(
        session,
        server,
        { fill: {} },
        { parameters: { largestObject: { group: 0, object: 0 } } },
      );
      if (state === "cancelled") {
        await sub.fill!.cancel();
      }

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let ended = false;
      void sub.done.then(
        () => (ended = true),
        () => {},
      );
      request.send(
        encodePublishDone({ statusCode: 2, streamCount: 1, reason: "" }),
      );
      request.fin();
      await request.bidi.finished;
      expect(ended).toBe(false);

      openFetchStream(server, msg.requestId, [fetchObject(0, 0)]).close();
      if (state === "late") {
        expect(await collect(sub.fill!)).toHaveLength(1);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(ended).toBe(true);
    },
  );

  it("cancels the fill stream on unsubscribe", async () => {
    const { session, server } = await connect();
    const { sub, msg } = await subscribe(
      session,
      server,
      { fill: {} },
      { parameters: { largestObject: { group: 0, object: 3 } } },
    );
    const s = openFetchStream(server, msg.requestId, [fetchObject(0, 0)]);
    await new Promise((r) => setTimeout(r, 0));
    await sub.unsubscribe();
    expect(streamErrorCode(await s.cancelled)).toBe(StreamErrorCode.Cancelled);
    await expect(sub.fill!.done).resolves.toBeUndefined();
  });

  it("keeps the subscription when the fill stream is reset", async () => {
    const { session, server } = await connect();
    const { sub, msg } = await subscribe(
      session,
      server,
      { fill: {} },
      { parameters: { largestObject: { group: 0, object: 3 } } },
    );
    const fill = openFetchStream(server, msg.requestId, [fetchObject(0, 0)]);
    expect((await sub.fill!.readable.getReader().read()).value?.type).toBe(
      "object",
    );
    fill.reset();
    await expect(sub.fill!.done).rejects.toThrow("was reset");
    const s = server.openStream();
    s.push(subgroupHeader());
    s.push(subgroupObjects(0, [bytes("x")]));
    expect((await sub.readable.getReader().read()).value).toMatchObject({
      payload: bytes("x"),
    });
  });
});

describe("Session namespace discovery", () => {
  const ok = () => encodeRequestOk({ parameters: {}, trackProperties: [] });

  async function acceptNamespaceRequest(
    server: FakeServer,
    type: number,
  ): Promise<{ request: ServerRequest; msg: NamespaceRequest }> {
    const request = await server.acceptRequest();
    const body = await request.expect(type);
    const msg =
      type === ControlMessageType.SubscribeNamespace
        ? parseSubscribeNamespace(body)
        : parseSubscribeTracks(body);
    return { request, msg };
  }

  async function subscribeNamespace(
    session: Session,
    server: FakeServer,
    options: Parameters<Session["subscribeNamespace"]>[1] = {},
  ) {
    const pending = session.subscribeNamespace(["ns"], options);
    const { request, msg } = await acceptNamespaceRequest(
      server,
      ControlMessageType.SubscribeNamespace,
    );
    request.send(ok());
    return { ns: await pending, request, msg };
  }

  async function subscribeTracks(
    session: Session,
    server: FakeServer,
    options: SubscribeOptions = {},
  ) {
    const pending = session.subscribeTracks(["ns"], options);
    const { request, msg } = await acceptNamespaceRequest(
      server,
      ControlMessageType.SubscribeTracks,
    );
    request.send(ok());
    return { tracks: await pending, request, msg };
  }

  function publish(m: Partial<Publish> = {}): Uint8Array {
    return encodePublish({
      requestId: 1,
      track: { namespace: [bytes("ns"), bytes("a")], name: bytes("t") },
      trackAlias: 7,
      parameters: { subscribeTracksId: 0 },
      trackProperties: [],
      ...m,
    });
  }

  function publishedTrack(e: unknown): PublishedTrack {
    expect((e as TrackEvent).type).toBe("published");
    return (e as Extract<TrackEvent, { type: "published" }>).track;
  }

  function added(...suffix: string[]): NamespaceEvent {
    return {
      type: "added",
      trackNamespace: [bytes("ns"), ...suffix.map(bytes)],
      suffix: suffix.map(bytes),
    };
  }

  function removed(...suffix: string[]): NamespaceEvent {
    return { ...added(...suffix), type: "removed" };
  }

  it("sends SUBSCRIBE_NAMESPACE and yields NAMESPACE and NAMESPACE_DONE", async () => {
    const { session, server } = await connect();
    await subscribe(session, server);
    const pending = session.subscribeNamespace(["ns"]);
    const { request, msg } = await acceptNamespaceRequest(
      server,
      ControlMessageType.SubscribeNamespace,
    );
    expect(msg).toEqual({
      requestId: 2,
      prefix: [bytes("ns")],
      parameters: {},
    });
    request.send(
      encodeRequestOk({ parameters: { expires: 500 }, trackProperties: [] }),
    );
    const ns = await pending;
    expect(ns.trackNamespacePrefix).toEqual([bytes("ns")]);
    expect(ns.expires).toBe(500);

    request.send(encodeNamespace({ suffix: [bytes("a")], parameters: {} }));
    request.send(encodeNamespace({ suffix: [bytes("a")], parameters: {} }));
    request.send(
      encodeNamespace({ suffix: [bytes("b"), bytes("c")], parameters: {} }),
    );
    request.send(encodeNamespaceDone([bytes("a")]));
    request.send(encodeNamespace({ suffix: [], parameters: {} }));
    const it = ns[Symbol.asyncIterator]();
    expect((await it.next()).value).toEqual(added("a"));
    expect((await it.next()).value).toEqual(added("b", "c"));
    expect((await it.next()).value).toEqual(removed("a"));
    expect((await it.next()).value).toEqual(added());
  });

  it("removes all namespaces and ends when the publisher sends FIN", async () => {
    const { session, server } = await connect();
    const { ns, request } = await subscribeNamespace(session, server);
    request.send(encodeNamespace({ suffix: [bytes("a")], parameters: {} }));
    request.send(encodeNamespace({ suffix: [bytes("b")], parameters: {} }));
    request.fin();
    const events: NamespaceEvent[] = [];
    for await (const e of ns) {
      events.push(e);
    }
    expect(events).toEqual([
      added("a"),
      added("b"),
      removed("a"),
      removed("b"),
    ]);
    await expect(ns.done).resolves.toBeUndefined();
    await request.bidi.finished;
  });

  it("removes all namespaces and fails when the publisher resets", async () => {
    const { session, server } = await connect();
    const { ns, request } = await subscribeNamespace(session, server);
    request.send(encodeNamespace({ suffix: [bytes("a")], parameters: {} }));
    const it = ns[Symbol.asyncIterator]();
    expect((await it.next()).value).toEqual(added("a"));
    request.reset();
    expect((await it.next()).value).toEqual(removed("a"));
    await expect(it.next()).rejects.toThrow("was reset");
    await expect(ns.done).rejects.toThrow("was reset");
    expect(server.transport.closeInfo).toBeUndefined();
  });

  it("rejects with SubscribeError on REQUEST_ERROR", async () => {
    const { session, server } = await connect();
    const pending = session.subscribeNamespace([]);
    const { request, msg } = await acceptNamespaceRequest(
      server,
      ControlMessageType.SubscribeNamespace,
    );
    expect(msg.prefix).toEqual([]);
    request.send(
      encodeRequestError({
        errorCode: RequestErrorCode.Unauthorized,
        retryInterval: 0,
        reason: "no",
        details: [],
      }),
    );
    const err: unknown = await pending.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubscribeError);
    expect(err).toMatchObject({ code: RequestErrorCode.Unauthorized });
    request.fin();
    await request.bidi.finished;
  });

  it("fails when the publisher sends FIN before responding", async () => {
    const { session, server } = await connect();
    const pending = session.subscribeNamespace(["ns"]);
    const { request } = await acceptNamespaceRequest(
      server,
      ControlMessageType.SubscribeNamespace,
    );
    request.fin();
    await expect(pending).rejects.toThrow("before responding");
  });

  it("closes with UNEXPECTED_MESSAGE on NAMESPACE before REQUEST_OK", async () => {
    const { session, server } = await connect();
    session.subscribeNamespace(["ns"]).catch(() => {});
    const { request } = await acceptNamespaceRequest(
      server,
      ControlMessageType.SubscribeNamespace,
    );
    request.send(encodeNamespace({ suffix: [bytes("a")], parameters: {} }));
    await expectClosedWith(session, SessionErrorCode.UnexpectedMessage);
  });

  it("closes with UNEXPECTED_MESSAGE on NAMESPACE_DONE before NAMESPACE", async () => {
    const { session, server } = await connect();
    const { request } = await subscribeNamespace(session, server);
    request.send(encodeNamespace({ suffix: [bytes("a")], parameters: {} }));
    request.send(encodeNamespaceDone([bytes("b")]));
    await expectClosedWith(session, SessionErrorCode.UnexpectedMessage);
  });

  it("closes with UNEXPECTED_MESSAGE on PUBLISH_SKIPPED", async () => {
    const { session, server } = await connect();
    const { request } = await subscribeNamespace(session, server);
    request.send(encodePublishSkipped({ namespace: [], name: bytes("t") }));
    await expectClosedWith(session, SessionErrorCode.UnexpectedMessage);
  });

  it("closes with INVALID_TRACK_NAMESPACE when prefix and suffix exceed 32 fields", async () => {
    const { session, server } = await connect();
    const { request } = await subscribeNamespace(session, server);
    request.send(
      encodeNamespace({
        suffix: Array.from({ length: 32 }, () => bytes("a")),
        parameters: {},
      }),
    );
    await expectClosedWith(session, SessionErrorCode.InvalidTrackNamespace);
  });

  it("closes with FIELD_LENGTH_EXCEEDED when the namespace exceeds 4096 bytes", async () => {
    const { session, server } = await connect();
    const { request } = await subscribeNamespace(session, server);
    request.send(
      encodeNamespace({ suffix: [new Uint8Array(4095)], parameters: {} }),
    );
    await expectClosedWith(session, SessionErrorCode.FieldLengthExceeded);
  });

  it("rejects an invalid prefix without sending a request", async () => {
    const { session, server } = await connect();
    await expect(
      session.subscribeNamespace(["a", new Uint8Array()]),
    ).rejects.toThrow("empty track namespace field");
    await expect(
      session.subscribeTracks(Array.from({ length: 33 }, () => "a")),
    ).rejects.toThrow("33 fields");
    expect(server.transport.clientBidiStreams).toBe(0);
  });

  it("unsubscribe cancels the request stream", async () => {
    const { session, server } = await connect();
    const { ns, request } = await subscribeNamespace(session, server);
    request.send(encodeNamespace({ suffix: [bytes("a")], parameters: {} }));
    await ns.unsubscribe();
    expect(streamErrorCode(await request.bidi.aborted)).toBe(
      StreamErrorCode.Cancelled,
    );
    expect(streamErrorCode(await request.bidi.stopSending)).toBe(
      StreamErrorCode.Cancelled,
    );
    expect(await ns[Symbol.asyncIterator]().next()).toEqual({
      value: undefined,
      done: true,
    });
  });

  it("unsubscribes when the iteration stops", async () => {
    const { session, server } = await connect();
    const { ns, request } = await subscribeNamespace(session, server);
    request.send(encodeNamespace({ suffix: [bytes("a")], parameters: {} }));
    for await (const e of ns) {
      expect(e).toEqual(added("a"));
      break;
    }
    await request.bidi.aborted;
    await expect(ns.done).resolves.toBeUndefined();
  });

  it("stops reading while events are not consumed", async () => {
    const { session, server } = await connect();
    const { ns, request } = await subscribeNamespace(session, server);
    for (let i = 0; i < 20; i++) {
      request.send(
        encodeNamespace({ suffix: [bytes(`${i}`)], parameters: {} }),
      );
    }
    request.send(encodeNamespaceDone([bytes("x")]));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(server.transport.closeInfo).toBeUndefined();
    const it = ns[Symbol.asyncIterator]();
    for (let i = 0; i < 20; i++) {
      expect((await it.next()).value).toEqual(added(`${i}`));
    }
    await expectClosedWith(session, SessionErrorCode.UnexpectedMessage);
  });

  it("rejects a pending request when its signal aborts", async () => {
    const { session, server } = await connect();
    const ac = new AbortController();
    const pending = session.subscribeNamespace(["ns"], { signal: ac.signal });
    const { request } = await acceptNamespaceRequest(
      server,
      ControlMessageType.SubscribeNamespace,
    );
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await request.bidi.aborted;
  });

  it("calls ongoaway on GOAWAY on its request stream", async () => {
    const ongoaway = vi.fn();
    const { session, server } = await connect();
    const { request } = await subscribeNamespace(session, server, {
      ongoaway,
    });
    request.send(encodeGoAway({ newSessionUri: "", timeout: 3 }));
    await vi.waitFor(() => expect(ongoaway).toHaveBeenCalledWith("", 3));
  });

  it("fails namespace requests when the session closes", async () => {
    const { session, server } = await connect();
    const { ns, request } = await subscribeNamespace(session, server);
    request.send(encodeNamespace({ suffix: [bytes("a")], parameters: {} }));
    const it = ns[Symbol.asyncIterator]();
    await it.next();
    const pending = session.subscribeTracks(["ns"]);
    await server.acceptRequest();
    session.close();
    expect((await it.next()).value).toEqual(removed("a"));
    await expect(it.next()).rejects.toBeInstanceOf(SessionClosedError);
    await expect(ns.done).rejects.toBeInstanceOf(SessionClosedError);
    await expect(pending).rejects.toBeInstanceOf(SessionClosedError);
  });

  it("sends SUBSCRIBE_TRACKS with subscription parameters", async () => {
    const { session, server } = await connect();
    const { tracks, msg } = await subscribeTracks(session, server, {
      priority: 3,
      groupOrder: GroupOrder.Descending,
      filter: { type: "next-object" },
    });
    expect(msg).toEqual({
      requestId: 0,
      prefix: [bytes("ns")],
      parameters: {
        subscriberPriority: 3,
        groupOrder: 2,
        locationFilter: { type: LocationFilterType.NextObject },
      },
    });
    expect(tracks.trackNamespacePrefix).toEqual([bytes("ns")]);
  });

  it("offers a PUBLISH for SUBSCRIBE_TRACKS and accepts it", async () => {
    const { session, server } = await connect();
    const { tracks } = await subscribeTracks(session, server);
    const publisher = server.openRequest();
    publisher.send(
      publish({
        trackProperties: [
          { type: TrackPropertyType.DefaultPublisherPriority, value: 9 },
        ],
      }),
    );
    const s = server.openStream();
    s.push(subgroupHeader());
    s.push(subgroupObjects(0, [bytes("x")]));
    s.close();

    const it = tracks[Symbol.asyncIterator]();
    const track = publishedTrack((await it.next()).value);
    expect(track).toMatchObject({
      trackNamespace: [bytes("ns"), bytes("a")],
      trackName: bytes("t"),
      trackAlias: 7,
    });
    const sub = track.accept();
    expect(() => track.accept()).toThrow("already answered");
    expect(
      parseRequestOk(await publisher.expect(ControlMessageType.RequestOk)),
    ).toEqual({ parameters: {}, trackProperties: [] });
    const reader = sub.readable.getReader();
    expect((await reader.read()).value).toMatchObject({
      groupId: 5,
      objectId: 0,
      publisherPriority: 9,
      payload: bytes("x"),
    });

    publisher.send(
      encodePublishDone({
        statusCode: PublishDoneCode.TrackEnded,
        streamCount: 1,
        reason: "",
      }),
    );
    await expect(sub.done).resolves.toMatchObject({ streamCount: 1 });
  });

  it("rejects a PUBLISH with UNINTERESTED", async () => {
    const { session, server } = await connect();
    const { tracks } = await subscribeTracks(session, server);
    const publisher = server.openRequest();
    publisher.send(publish());
    publishedTrack(
      (await tracks[Symbol.asyncIterator]().next()).value,
    ).reject();
    expect(
      parseRequestError(
        await publisher.expect(ControlMessageType.RequestError),
      ),
    ).toMatchObject({ errorCode: RequestErrorCode.Uninterested });
    await publisher.bidi.finished;
    expect(streamErrorCode(await publisher.bidi.stopSending)).toBe(
      StreamErrorCode.Cancelled,
    );
  });

  it("yields PUBLISH_SKIPPED with the full track name", async () => {
    const { session, server } = await connect();
    const { tracks, request } = await subscribeTracks(session, server);
    request.send(
      encodePublishSkipped({ namespace: [bytes("a")], name: bytes("t") }),
    );
    expect((await tracks[Symbol.asyncIterator]().next()).value).toEqual({
      type: "skipped",
      trackNamespace: [bytes("ns"), bytes("a")],
      trackName: bytes("t"),
    });
  });

  it("rejects a PUBLISH for an unknown or ended SUBSCRIBE_TRACKS", async () => {
    const { session, server } = await connect();
    const { ns } = await subscribeNamespace(session, server);
    for (const [requestId, id] of [
      [1, 0],
      [3, 2],
    ]) {
      const publisher = server.openRequest();
      publisher.send(
        publish({
          requestId,
          trackAlias: requestId,
          parameters: { subscribeTracksId: id },
        }),
      );
      expect(
        parseRequestError(
          await publisher.expect(ControlMessageType.RequestError),
        ),
      ).toMatchObject({ errorCode: RequestErrorCode.Uninterested });
    }
    await ns.unsubscribe();
  });

  it("rejects buffered PUBLISHes when SUBSCRIBE_TRACKS is cancelled", async () => {
    const logger = recordingLogger();
    const { session, server } = await connect({ logger });
    const { tracks, request } = await subscribeTracks(session, server);
    const publisher = server.openRequest();
    publisher.send(publish());
    await vi.waitFor(() =>
      expect(logger.lines.some((l) => l.startsWith("received PUBLISH 1"))).toBe(
        true,
      ),
    );
    await tracks.unsubscribe();
    await request.bidi.aborted;
    expect(
      parseRequestError(
        await publisher.expect(ControlMessageType.RequestError),
      ),
    ).toMatchObject({ errorCode: RequestErrorCode.Uninterested });
    await publisher.bidi.stopSending;
  });

  it("closes with PROTOCOL_VIOLATION on GOAWAY on a PUBLISH stream", async () => {
    const { session, server } = await connect();
    await subscribeTracks(session, server);
    const publisher = server.openRequest();
    publisher.send(publish());
    publisher.send(encodeGoAway({ newSessionUri: "", timeout: 0 }));
    await expectClosedWith(session, SessionErrorCode.ProtocolViolation);
  });
});
