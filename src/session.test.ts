import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BufferWriter } from "./buffer";
import type { BufferReader } from "./buffer";
import {
  FilterType,
  decodeClientSetup,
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
import { ProtocolError, SessionClosedError, SubscribeError } from "./errors";
import type { Logger } from "./logger";
import { CURRENT_SUPPORTED_DRAFT, MessageType } from "./message_type";
import { Session } from "./session";
import { StreamReader } from "./stream_reader";
import {
  GroupOrder,
  ObjectStatus,
  UNSUBSCRIBE_TIMEOUT_MS,
} from "./subscription";
import type { MoqObject, Subscription } from "./subscription";
import { concat, encode } from "./test_util";
import type { BidirectionalStream, Transport } from "./webtransport";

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
  readonly options?: WebTransportOptions;
  readonly ready: Promise<undefined>;
  readonly closed: Promise<WebTransportCloseInfo>;
  closeInfo?: WebTransportCloseInfo;
  readonly toClient = new Pipe<Uint8Array>();
  readonly toServer = new Pipe<Uint8Array>();
  readonly uni = new Pipe<ReadableStream<Uint8Array>>();
  readonly dgrams = new Pipe<Uint8Array>();
  readonly incomingUnidirectionalStreams = this.uni.readable;
  readonly datagrams = { readable: this.dgrams.readable };
  private resolveReady!: () => void;
  private resolveClosed!: (info: WebTransportCloseInfo) => void;

  constructor(url: string | URL, options?: WebTransportOptions) {
    this.url = String(url);
    this.options = options;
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

  close(info: WebTransportCloseInfo = {}) {
    if (this.closeInfo) {
      return;
    }
    this.closeInfo = info;
    const err = new Error("transport closed");
    for (const p of [this.toClient, this.toServer, this.uni, this.dgrams]) {
      p.error(err);
    }
    this.resolveClosed(info);
  }
}

// Decodes CLIENT_SETUP in addition to the messages a client accepts.
function decodeAnyControlMessage(r: BufferReader): ControlMessage {
  const start = r.offset;
  if (r.readVarint() === MessageType.ClientSetup) {
    return decodeClientSetup(r);
  }
  r.offset = start;
  return decodeControlMessage(r);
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

// Server side of a fake transport, speaking draft-05 to the client.
class FakeServer {
  readonly transport: FakeTransport;
  private reader: StreamReader;

  constructor(transport: FakeTransport) {
    this.transport = transport;
    this.reader = new StreamReader(transport.toServer.readable);
  }

  read(): Promise<ControlMessage> {
    return this.reader.read(decodeAnyControlMessage);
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

  async acceptSetup(version: number = CURRENT_SUPPORTED_DRAFT) {
    const setup = await this.expect(MessageType.ClientSetup);
    this.send({
      type: MessageType.ServerSetup,
      selectedVersion: version,
      parameters: [],
    });
    return setup;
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

describe("Session setup", () => {
  it("completes the handshake", async () => {
    const pending = Session.connect(SERVER_URL);
    const server = new FakeServer(transports[0]!);
    const setup = await server.acceptSetup();
    expect(setup.versions).toEqual([CURRENT_SUPPORTED_DRAFT]);
    expect(setup.parameters).toEqual([
      { type: 0, value: new Uint8Array([0x2]) },
    ]);
    const session = await pending;
    expect(session).toBeInstanceOf(Session);
    expect(transports[0]!.url).toBe(SERVER_URL);
    expect(transports[0]!.options?.serverCertificateHashes).toBeUndefined();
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

  it("rejects a version mismatch and closes the transport", async () => {
    const pending = Session.connect(SERVER_URL);
    const server = new FakeServer(transports[0]!);
    await server.acceptSetup(0xff000004);
    await expect(pending).rejects.toBeInstanceOf(ProtocolError);
    expect(transports[0]!.closeInfo?.closeCode).toBe(0x3);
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

describe("Session subscriptions", () => {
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
});

describe("Session termination", () => {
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

  it("resolves closed when the peer closes the transport", async () => {
    const { session, server } = await connect();
    server.transport.close({ closeCode: 5, reason: "done" });
    await expect(session.closed).resolves.toEqual({ code: 5, reason: "done" });
  });

  it("fails with a ProtocolError on a malformed control message", async () => {
    const { session, server } = await connect();
    server.transport.toClient.push(new Uint8Array([0x3f]));
    const err: unknown = await session.closed.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionClosedError);
    expect((err as SessionClosedError).cause).toBeInstanceOf(ProtocolError);
    expect(server.transport.closeInfo?.closeCode).toBe(0x3);
  });

  it("calls ongoaway with the new session URI", async () => {
    const ongoaway = vi.fn();
    const { session, server } = await connect({ ongoaway });
    server.send({ type: MessageType.GoAway, newSessionURI: "https://b/moq" });
    await vi.waitFor(() =>
      expect(ongoaway).toHaveBeenCalledWith("https://b/moq"),
    );
    expect(server.transport.closeInfo).toBeUndefined();
    session.close();
  });

  it("closes the session on GOAWAY without a handler", async () => {
    const { session, server } = await connect();
    server.send({ type: MessageType.GoAway, newSessionURI: "" });
    await expect(session.closed).resolves.toEqual({
      code: 0,
      reason: "going away",
    });
  });
});
