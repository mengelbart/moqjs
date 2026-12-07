import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BufferWriter } from "./buffer";
import {
  FilterType,
  decodeControlMessage,
  encodeControlMessage,
} from "./control_messages";
import type { ControlMessage } from "./control_messages";
import {
  encodeObjectDatagram,
  encodeObjectStreamHeader,
  encodeStreamHeaderGroup,
  encodeStreamHeaderGroupObject,
} from "./data_messages";
import {
  MoqError,
  ProtocolError,
  SessionClosedError,
  SubscribeError,
} from "./errors";
import type { Logger } from "./logger";
import { MessageType } from "./message_type";
import { Session } from "./session";
import { StreamReader } from "./stream_reader";
import {
  GroupOrder,
  ObjectStatus,
  UNSUBSCRIBE_TIMEOUT_MS,
} from "./subscription";
import type { MoqObject, Subscription } from "./subscription";
import { concat, encode } from "./test_util";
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
} from "./wire/framing";
import { readKeyValuePairs, writeKeyValuePairs } from "./wire/key_value";
import type { KeyValuePair } from "./wire/key_value";
import { StreamType } from "./wire/streams";
import { Writer } from "./wire/buffer";

// Readable stream fed by the test.
class Pipe<T> {
  readonly readable: ReadableStream<T>;
  private controller!: ReadableStreamDefaultController<T>;

  constructor() {
    this.readable = new ReadableStream<T>({
      start: (c) => {
        this.controller = c;
      },
    });
  }

  push(v: T) {
    this.controller.enqueue(v);
  }

  error(err: unknown) {
    try {
      this.controller.error(err);
    } catch {
      // already errored or closed
    }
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
  readonly toClient = new Pipe<Uint8Array>();
  readonly toServer = new Pipe<Uint8Array>();
  readonly clientUni = new Pipe<Uint8Array>();
  clientUniStreams = 0;
  readonly uni = new Pipe<ReadableStream<Uint8Array>>();
  readonly dgrams = new Pipe<Uint8Array>();
  readonly incomingUnidirectionalStreams = this.uni.readable;
  readonly datagrams = { readable: this.dgrams.readable };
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
    const writable = new WritableStream<Uint8Array>({
      write: (chunk) => {
        if (this.closeInfo) {
          throw new Error("transport closed");
        }
        this.toServer.push(chunk.slice());
      },
    });
    return Promise.resolve({ readable: this.toClient.readable, writable });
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
      this.toClient,
      this.toServer,
      this.clientUni,
      this.uni,
      this.dgrams,
    ]) {
      p.error(err);
    }
    this.resolveClosed(info);
  }
}

function encodeMessage(m: ControlMessage): Uint8Array {
  return encode((w) => encodeControlMessage(w, m));
}

interface OpenedStream {
  // Resolves with the cancel reason when the client cancels the stream.
  cancelled: Promise<unknown>;
  push(b: Uint8Array): void;
  close(): void;
}

// Server side of a fake transport. Setup and the control streams follow
// draft-23, the request and data helpers still speak draft-05.
class FakeServer {
  readonly transport: FakeTransport;
  control?: OpenedStream;
  private reader: StreamReader;
  private clientControl: StreamReader;

  constructor(transport: FakeTransport) {
    this.transport = transport;
    this.reader = new StreamReader(transport.toServer.readable);
    this.clientControl = new StreamReader(transport.clientUni.readable);
  }

  // Reads the client's control stream type and SETUP options.
  async readClientSetup(): Promise<KeyValuePair[]> {
    const type = await this.clientControl.readWire((r) => r.readVi64());
    expect(type).toBe(StreamType.Setup);
    const body = await this.clientControl.readWire((r) =>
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

  read(): Promise<ControlMessage> {
    return this.reader.read(decodeControlMessage);
  }

  async expect<T extends ControlMessage["type"]>(
    type: T,
  ): Promise<Extract<ControlMessage, { type: T }>> {
    const m = await this.read();
    expect(m.type).toBe(type);
    return m as Extract<ControlMessage, { type: T }>;
  }

  send(m: ControlMessage) {
    this.transport.toClient.push(encodeMessage(m));
  }

  async acceptSubscribe() {
    const m = await this.expect(MessageType.Subscribe);
    this.send({
      type: MessageType.SubscribeOk,
      subscribeId: m.subscribeId,
      expires: 0,
      groupOrder: 1,
      contentExists: false,
    });
    return m;
  }

  subscribeDone(subscribeId: number, statusCode = 3, reasonPhrase = "ended") {
    this.send({
      type: MessageType.SubscribeDone,
      subscribeId,
      statusCode,
      reasonPhrase,
      contentExists: true,
      finalGroup: 9,
      finalObject: 8,
    });
  }

  openStream(): OpenedStream {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let onCancel!: (reason: unknown) => void;
    const cancelled = new Promise<unknown>((resolve) => (onCancel = resolve));
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => {
        controller = c;
      },
      cancel: (reason) => onCancel(reason),
    });
    this.transport.uni.push(stream);
    return {
      cancelled,
      push: (b) => controller.enqueue(b),
      close: () => controller.close(),
    };
  }

  // Opens a group stream carrying the given payloads as objects 0..n-1.
  sendGroup(
    subscribeId: number,
    groupId: number,
    payloads: Uint8Array[],
  ): OpenedStream {
    const s = this.openStream();
    const w = new BufferWriter();
    w.writeVarint(MessageType.StreamHeaderGroup);
    encodeStreamHeaderGroup(w, {
      type: MessageType.StreamHeaderGroup,
      subscribeId,
      trackAlias: subscribeId,
      groupId,
      publisherPriority: 7,
    });
    payloads.forEach((objectPayload, objectId) =>
      encodeStreamHeaderGroupObject(w, { objectId, objectPayload }),
    );
    s.push(w.finish().slice());
    return s;
  }

  sendDatagram(
    subscribeId: number,
    groupId: number,
    objectId: number,
    objectPayload: Uint8Array,
    objectStatus = 0,
  ) {
    this.transport.dgrams.push(
      encode((w) => {
        w.writeVarint(MessageType.ObjectDatagram);
        encodeObjectDatagram(w, {
          type: MessageType.ObjectDatagram,
          subscribeId,
          trackAlias: subscribeId,
          groupId,
          objectId,
          publisherPriority: 3,
          objectStatus,
          objectPayload,
        });
      }),
    );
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

async function subscribe(
  session: Session,
  server: FakeServer,
  options: Parameters<Session["subscribe"]>[2] = {},
): Promise<{ sub: Subscription; id: number }> {
  const pending = session.subscribe("ns", "track", options);
  const m = await server.acceptSubscribe();
  return { sub: await pending, id: Number(m.subscribeId) };
}

async function readAll(
  r: ReadableStreamDefaultReader<MoqObject>,
  n: number,
): Promise<MoqObject[]> {
  const out: MoqObject[] = [];
  for (let i = 0; i < n; i++) {
    const { done, value } = await r.read();
    expect(done).toBe(false);
    out.push(value!);
  }
  return out;
}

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

  it("cancels data streams it does not support yet", async () => {
    const { session, server } = await connect();
    for (const type of [0x10, 0x7f, StreamType.FetchHeader]) {
      const s = server.openStream();
      s.push(vi64(type));
      await s.cancelled;
    }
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

  it("calls ongoaway with the new session URI and timeout", async () => {
    const ongoaway = vi.fn();
    const { session, server } = await connect({ ongoaway });
    server.sendControl(
      encodeGoAway({ newSessionUri: "https://b/moq", timeout: 3000 }),
    );
    await vi.waitFor(() =>
      expect(ongoaway).toHaveBeenCalledWith("https://b/moq", 3000),
    );
    expect(server.transport.closeInfo).toBeUndefined();
    await expect(session.subscribe("ns", "track")).rejects.toThrow(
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
    const { session, server } = await connect();
    server.sendControl(encodeGoAway({ newSessionUri: "", timeout: 0 }));
    await expect(session.closed).resolves.toEqual({
      code: 0,
      reason: "going away",
    });
  });
});

describe("Session subscribe", () => {
  it("rejects because SUBSCRIBE is not implemented yet", async () => {
    const { session } = await connect();
    const err: unknown = await session
      .subscribe("ns", "track")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MoqError);
    expect((err as Error).message).toContain("not implemented");
  });
});

// Draft-05 subscription tests, to be ported with SUBSCRIBE (C3) and the data
// plane (C4).
describe.skip("Session subscriptions", () => {
  it("sends SUBSCRIBE with default options", async () => {
    const { session, server } = await connect();
    const pending = session.subscribe("ns", "track");
    const m = await server.acceptSubscribe();
    expect(m).toMatchObject({
      trackNamespace: "ns",
      trackName: "track",
      subscriberPriority: 0,
      groupOrder: 1,
      filterType: FilterType.LatestGroup,
      subscribeParameters: [],
    });
    const sub = await pending;
    expect(sub.trackNamespace).toBe("ns");
    expect(sub.trackName).toBe("track");
  });

  it("encodes subscribe options", async () => {
    const { session, server } = await connect();
    session
      .subscribe("ns", "track", {
        priority: 200,
        groupOrder: GroupOrder.Descending,
        filter: {
          type: "absolute-range",
          startGroup: 1,
          startObject: 2,
          endGroup: 3,
          endObject: 4,
        },
      })
      .catch(() => {});
    expect(await server.expect(MessageType.Subscribe)).toMatchObject({
      subscriberPriority: 200,
      groupOrder: 2,
      filterType: FilterType.AbsoluteRange,
      startGroup: 1,
      startObject: 2,
      endGroup: 3,
      endObject: 4,
    });
  });

  it("delivers objects from streams and datagrams", async () => {
    const { session, server } = await connect();
    const { sub, id } = await subscribe(session, server);
    const reader = sub.readable.getReader();

    const s = server.sendGroup(id, 5, [
      new Uint8Array([1, 2]),
      new Uint8Array(),
    ]);
    s.close();
    expect(await readAll(reader, 2)).toEqual([
      {
        groupId: 5,
        objectId: 0,
        status: ObjectStatus.Normal,
        publisherPriority: 7,
        payload: new Uint8Array([1, 2]),
      },
      {
        groupId: 5,
        objectId: 1,
        status: ObjectStatus.Normal,
        publisherPriority: 7,
        payload: new Uint8Array(),
      },
    ]);

    server.sendDatagram(id, 6, 0, new Uint8Array([9]));
    server.sendDatagram(id, 6, 1, new Uint8Array(), 3);
    expect(await readAll(reader, 2)).toEqual([
      {
        groupId: 6,
        objectId: 0,
        status: ObjectStatus.Normal,
        publisherPriority: 3,
        payload: new Uint8Array([9]),
      },
      {
        groupId: 6,
        objectId: 1,
        status: ObjectStatus.EndOfGroup,
        publisherPriority: 3,
        payload: new Uint8Array(),
      },
    ]);
  });

  it("delivers OBJECT_STREAM objects", async () => {
    const { session, server } = await connect();
    const { sub, id } = await subscribe(session, server);
    const s = server.openStream();
    s.push(
      concat(
        encode((w) => {
          w.writeVarint(MessageType.ObjectStream);
          encodeObjectStreamHeader(w, {
            type: MessageType.ObjectStream,
            subscribeId: id,
            trackAlias: id,
            groupId: 1,
            objectId: 2,
            publisherPriority: 4,
            objectStatus: 0,
          });
        }),
        new Uint8Array([5, 6, 7]),
      ),
    );
    s.close();
    expect(await readAll(sub.readable.getReader(), 1)).toEqual([
      {
        groupId: 1,
        objectId: 2,
        status: ObjectStatus.Normal,
        publisherPriority: 4,
        payload: new Uint8Array([5, 6, 7]),
      },
    ]);
  });

  it("rejects with SubscribeError on SUBSCRIBE_ERROR", async () => {
    const logger = recordingLogger();
    const { session, server } = await connect({ logger });
    const pending = session.subscribe("ns", "track");
    const m = await server.expect(MessageType.Subscribe);
    server.send({
      type: MessageType.SubscribeError,
      subscribeId: m.subscribeId,
      errorCode: 404,
      reasonPhrase: "not\nfound",
      trackAlias: m.trackAlias,
    });
    const err: unknown = await pending.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubscribeError);
    expect(err).toMatchObject({ code: 404, reason: "not\nfound" });
    expect(logger.lines.some((l) => l.includes("not\\u000afound"))).toBe(true);
    expect(logger.lines.some((l) => l.includes("not\nfound"))).toBe(false);
  });

  it("closes the readable and resolves done on SUBSCRIBE_DONE", async () => {
    const { session, server } = await connect();
    const { sub, id } = await subscribe(session, server);
    server.subscribeDone(id);
    await expect(sub.done).resolves.toEqual({
      statusCode: 3,
      reason: "ended",
      finalGroup: 9,
      finalObject: 8,
    });
    expect(await sub.readable.getReader().read()).toEqual({
      done: true,
      value: undefined,
    });
  });

  it("delivers in-flight stream objects before closing on SUBSCRIBE_DONE", async () => {
    const { session, server } = await connect();
    const { sub, id } = await subscribe(session, server);
    const reader = sub.readable.getReader();
    const s = server.sendGroup(id, 1, [new Uint8Array([1])]);
    expect(await readAll(reader, 1)).toHaveLength(1);
    server.subscribeDone(id);
    s.push(
      encode((w) =>
        encodeStreamHeaderGroupObject(w, {
          objectId: 1,
          objectPayload: new Uint8Array([2]),
        }),
      ),
    );
    s.close();
    expect((await readAll(reader, 1))[0]?.objectId).toBe(1);
    expect((await reader.read()).done).toBe(true);
    await expect(sub.done).resolves.toMatchObject({ statusCode: 3 });
  });

  it("unsubscribe sends UNSUBSCRIBE and closes the readable", async () => {
    const { session, server } = await connect();
    const { sub, id } = await subscribe(session, server);
    const unsubscribed = sub.unsubscribe();
    expect(await server.expect(MessageType.Unsubscribe)).toEqual({
      type: MessageType.Unsubscribe,
      subscribeId: id,
    });
    expect((await sub.readable.getReader().read()).done).toBe(true);

    const s = server.sendGroup(id, 1, [new Uint8Array([1])]);
    await s.cancelled;

    server.subscribeDone(id, 0, "unsubscribed");
    await unsubscribed;
    await expect(sub.done).resolves.toMatchObject({
      statusCode: 0,
      reason: "unsubscribed",
    });
  });

  it("ends an unsubscribed subscription after a timeout", async () => {
    const { session, server } = await connect();
    const { sub } = await subscribe(session, server);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const unsubscribed = sub.unsubscribe();
    await server.expect(MessageType.Unsubscribe);
    vi.advanceTimersByTime(UNSUBSCRIBE_TIMEOUT_MS);
    await unsubscribed;
    await expect(sub.done).resolves.toEqual({
      statusCode: 0,
      reason: "unsubscribed",
    });
  });

  it("unsubscribes when the readable is cancelled", async () => {
    const { session, server } = await connect();
    const { sub, id } = await subscribe(session, server);
    await sub.readable.cancel();
    expect(await server.expect(MessageType.Unsubscribe)).toMatchObject({
      subscribeId: id,
    });
  });

  it("drops objects for unknown subscriptions", async () => {
    const logger = recordingLogger();
    const { session, server } = await connect({ logger });
    const s = server.sendGroup(42, 1, [new Uint8Array([1])]);
    await s.cancelled;
    server.sendDatagram(42, 1, 0, new Uint8Array([1]));

    const { sub, id } = await subscribe(session, server);
    server.sendDatagram(id, 2, 0, new Uint8Array([2]));
    expect((await readAll(sub.readable.getReader(), 1))[0]?.groupId).toBe(2);
    expect(
      logger.lines.filter((l) => l.includes("unknown subscription 42")),
    ).toHaveLength(2);
  });

  it("rejects a pending subscribe when its signal aborts", async () => {
    const { session, server } = await connect();
    const ac = new AbortController();
    const pending = session.subscribe("ns", "track", { signal: ac.signal });
    const m = await server.expect(MessageType.Subscribe);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(await server.expect(MessageType.Unsubscribe)).toMatchObject({
      subscribeId: m.subscribeId,
    });
  });

  it("unsubscribes when the subscribe signal aborts later", async () => {
    const { session, server } = await connect();
    const ac = new AbortController();
    const { sub, id } = await subscribe(session, server, {
      signal: ac.signal,
    });
    ac.abort();
    expect(await server.expect(MessageType.Unsubscribe)).toMatchObject({
      subscribeId: id,
    });
    expect((await sub.readable.getReader().read()).done).toBe(true);
  });

  it("rejects an already aborted subscribe signal", async () => {
    const { session } = await connect();
    await expect(
      session.subscribe("ns", "track", { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("closes the session and fails open subscriptions", async () => {
    const { session, server } = await connect();
    const { sub } = await subscribe(session, server);
    session.close(0x10, "bye");
    await expect(session.closed).resolves.toEqual({
      code: 0x10,
      reason: "bye",
    });
    expect(server.transport.closeInfo).toEqual({
      closeCode: 0x10,
      reason: "bye",
    });
    await expect(sub.done).rejects.toBeInstanceOf(SessionClosedError);
    await expect(sub.readable.getReader().read()).rejects.toBeInstanceOf(
      SessionClosedError,
    );
    await expect(session.subscribe("ns", "track")).rejects.toBeInstanceOf(
      SessionClosedError,
    );
  });

  it("rejects a pending subscribe when the session closes", async () => {
    const { session, server } = await connect();
    const pending = session.subscribe("ns", "track");
    await server.expect(MessageType.Subscribe);
    session.close();
    await expect(pending).rejects.toBeInstanceOf(SessionClosedError);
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
    await expect(session.subscribe("ns", "track")).rejects.toBeInstanceOf(
      SessionClosedError,
    );
  });

  it("resolves closed when the peer closes the transport", async () => {
    const { session, server } = await connect();
    server.transport.close({ closeCode: 5, reason: "done" });
    await expect(session.closed).resolves.toEqual({ code: 5, reason: "done" });
  });
});
