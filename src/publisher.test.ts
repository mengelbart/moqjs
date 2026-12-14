import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MoqError, PublishError, SessionClosedError } from "./errors";
import { inLocationRange, resolveLocationFilter } from "./published_track";
import type { OutgoingTrack } from "./published_track";
import { Session } from "./session";
import { StreamReader } from "./stream_reader";
import { subgroupSendOrder } from "./subgroup_sender";
import { GroupOrder, ObjectStatus } from "./subscription";
import type {
  BidirectionalStream,
  SendStream,
  Transport,
} from "./webtransport";
import { Reader } from "./wire/buffer";
import { ControlMessageType, encodeGoAway, encodeSetup } from "./wire/control";
import { SessionErrorCode, WireError } from "./wire/errors";
import { readControlMessageFrame } from "./wire/framing";
import type { ControlMessageFrame } from "./wire/framing";
import {
  ObjectStatusCode,
  SubgroupIdMode,
  TrackPropertyType,
  parseDatagram,
  readSubgroupHeader,
  readSubgroupObject,
} from "./wire/objects";
import type { SubgroupHeader, WireObject } from "./wire/objects";
import { LocationFilterType } from "./wire/parameters";
import type { MessageParameters } from "./wire/parameters";
import {
  PublishDoneCode,
  RequestErrorCode,
  StreamErrorCode,
  encodeRequestError,
  encodeRequestOk,
  encodeRequestUpdate,
  encodeSubscribe,
  parsePublish,
  parsePublishDone,
  parsePublishNamespace,
  parseRequestError,
  parseRequestOk,
  parseSubscribeOk,
} from "./wire/request";
import type { SubscribeOk } from "./wire/request";
import type { varint } from "./wire/vi64";

class Pipe<T> {
  readonly readable: ReadableStream<T>;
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

// A request stream between the client and the fake server.
class FakeBidi {
  readonly toClient = new Pipe<Uint8Array>();
  readonly toServer = new Pipe<Uint8Array>();
  readonly client: BidirectionalStream;
  // Resolves with the reason when the client resets its sending direction.
  readonly aborted: Promise<unknown>;
  readonly finished: Promise<void>;
  private reader: StreamReader;
  private controller!: WritableStreamDefaultController;

  constructor() {
    let onAbort!: (reason: unknown) => void;
    let onFinish!: () => void;
    this.aborted = new Promise((resolve) => (onAbort = resolve));
    this.finished = new Promise((resolve) => (onFinish = resolve));
    const writable = new WritableStream<Uint8Array>({
      start: (c) => {
        this.controller = c;
      },
      write: (chunk) => this.toServer.push(chunk.slice()),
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
    this.reader = new StreamReader(this.toServer.readable);
  }

  // Resolves with the STOP_SENDING code the client sent.
  get stopSending(): Promise<unknown> {
    return this.toClient.cancelled;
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
    this.toClient.push(bytes);
  }

  fin() {
    this.toClient.close();
  }

  reset() {
    this.toClient.error(new Error("stream reset"));
  }

  // Sends STOP_SENDING for the client's direction.
  stop() {
    this.controller.error(new Error("stop sending"));
  }
}

// A data stream opened by the client.
class DataStream {
  readonly chunks: Uint8Array[] = [];
  readonly writable: SendStream & { sendOrder?: number };
  readonly finished: Promise<void>;
  readonly aborted: Promise<unknown>;
  isFinished = false;
  private gate?: Promise<void>;
  private controller!: WritableStreamDefaultController;

  constructor(sendOrder: number | undefined) {
    let onAbort!: (reason: unknown) => void;
    let onFinish!: () => void;
    this.aborted = new Promise((resolve) => (onAbort = resolve));
    this.finished = new Promise((resolve) => (onFinish = resolve));
    this.writable = new WritableStream<Uint8Array>({
      start: (c) => {
        this.controller = c;
      },
      write: async (chunk) => {
        this.chunks.push(chunk.slice());
        await this.gate;
      },
      close: () => {
        this.isFinished = true;
        onFinish();
      },
      abort: (reason) => onAbort(reason),
    });
    this.writable.sendOrder = sendOrder;
  }

  get sendOrder(): number | undefined {
    return this.writable.sendOrder;
  }

  // Holds writes after the next one until the returned function is called.
  block(): () => void {
    let release!: () => void;
    this.gate = new Promise((resolve) => (release = resolve));
    return () => {
      this.gate = undefined;
      release();
    };
  }

  // Sends STOP_SENDING.
  stop() {
    this.controller.error(new Error("stop sending"));
  }

  // Decodes the subgroup header and objects written so far.
  parse(): { header: SubgroupHeader; objects: WireObject[] } {
    const total = this.chunks.reduce((n, c) => n + c.byteLength, 0);
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const c of this.chunks) {
      bytes.set(c, offset);
      offset += c.byteLength;
    }
    const r = new Reader(bytes);
    const header = readSubgroupHeader(r, r.readVi64());
    const objects: WireObject[] = [];
    let prev: varint | undefined;
    while (r.remaining > 0) {
      const o = readSubgroupObject(r, header.hasProperties, prev);
      objects.push(o);
      prev = o.objectId;
    }
    return { header, objects };
  }
}

let transports: FakeTransport[] = [];

class FakeTransport implements Transport {
  readonly protocol = "moqt-23";
  readonly ready = Promise.resolve(undefined);
  readonly closed: Promise<WebTransportCloseInfo>;
  closeInfo?: WebTransportCloseInfo;
  readonly uni = new Pipe<ReadableStream<Uint8Array>>();
  readonly serverBidi = new Pipe<BidirectionalStream>();
  readonly clientBidi = new Pipe<FakeBidi>();
  readonly dataStreams = new Pipe<DataStream>();
  readonly sentDatagrams = new Pipe<Uint8Array>();
  readonly incomingUnidirectionalStreams = this.uni.readable;
  readonly incomingBidirectionalStreams = this.serverBidi.readable;
  readonly datagrams = {
    readable: new Pipe<Uint8Array>().readable,
    writable: new WritableStream<Uint8Array>({
      write: (d) => this.sentDatagrams.push(d.slice()),
    }),
  };
  dataStreamCount = 0;
  private opened = 0;
  private resolveClosed!: (info: WebTransportCloseInfo) => void;

  constructor() {
    this.closed = new Promise((resolve) => (this.resolveClosed = resolve));
    transports.push(this);
  }

  createBidirectionalStream(): Promise<BidirectionalStream> {
    const bidi = new FakeBidi();
    this.clientBidi.push(bidi);
    return Promise.resolve(bidi.client);
  }

  createUnidirectionalStream(options?: {
    sendOrder?: number;
  }): Promise<SendStream> {
    if (this.opened++ === 0) {
      return Promise.resolve(new WritableStream<Uint8Array>());
    }
    this.dataStreamCount++;
    const s = new DataStream(options?.sendOrder);
    this.dataStreams.push(s);
    return Promise.resolve(s.writable);
  }

  close(info: WebTransportCloseInfo = {}) {
    if (this.closeInfo) {
      return;
    }
    this.closeInfo = info;
    this.resolveClosed(info);
  }
}

// Server side of a fake transport.
class FakeServer {
  readonly transport: FakeTransport;
  private requests: ReadableStreamDefaultReader<FakeBidi>;
  private streams: ReadableStreamDefaultReader<DataStream>;
  private dgrams: ReadableStreamDefaultReader<Uint8Array>;
  private nextRequestId = 1;

  constructor(transport: FakeTransport) {
    this.transport = transport;
    this.requests = transport.clientBidi.readable.getReader();
    this.streams = transport.dataStreams.readable.getReader();
    this.dgrams = transport.sentDatagrams.readable.getReader();
    const control = new Pipe<Uint8Array>();
    transport.uni.push(control.readable);
    control.push(encodeSetup({}));
  }

  // Sends SUBSCRIBE on a new request stream.
  subscribe(
    parameters: MessageParameters = {},
    name = "track",
    namespace = ["ns"],
  ): FakeBidi {
    const bidi = new FakeBidi();
    this.transport.serverBidi.push(bidi.client);
    bidi.send(
      encodeSubscribe({
        requestId: this.allocateRequestId(),
        track: { namespace: namespace.map(bytes), name: bytes(name) },
        parameters,
      }),
    );
    return bidi;
  }

  async subscribeOk(
    parameters: MessageParameters = {},
  ): Promise<{ bidi: FakeBidi; ok: SubscribeOk }> {
    const bidi = this.subscribe(parameters);
    const ok = parseSubscribeOk(
      await bidi.expect(ControlMessageType.SubscribeOk),
    );
    return { bidi, ok };
  }

  allocateRequestId(): number {
    const id = this.nextRequestId;
    this.nextRequestId += 2;
    return id;
  }

  async acceptRequest(): Promise<FakeBidi> {
    const { value } = await this.requests.read();
    return value!;
  }

  async nextStream(): Promise<DataStream> {
    const { value } = await this.streams.read();
    return value!;
  }

  async nextDatagram(): Promise<Uint8Array> {
    const { value } = await this.dgrams.read();
    return value!;
  }
}

async function connect(): Promise<{ session: Session; server: FakeServer }> {
  const pending = Session.connect("https://example.com/moq");
  const server = new FakeServer(transports.at(-1)!);
  return { session: await pending, server };
}

function bytes(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function streamErrorCode(reason: unknown): unknown {
  return typeof WebTransportError === "function" &&
    reason instanceof WebTransportError
    ? reason.streamErrorCode
    : reason;
}

async function tick(n = 5) {
  for (let i = 0; i < n; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function expectClosedWith(session: Session, code: number) {
  const err: unknown = await session.closed.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(SessionClosedError);
  expect((err as SessionClosedError).code).toBe(code);
  expect((err as SessionClosedError).cause).toBeInstanceOf(WireError);
}

function writeObjects(track: OutgoingTrack, group: number, ids: number[]) {
  const sg = track.openSubgroup(group);
  for (const id of ids) {
    sg.write({ objectId: id, payload: bytes(`${group}.${id}`) });
  }
  sg.close();
}

beforeEach(() => {
  transports = [];
  vi.stubGlobal("WebTransport", FakeTransport);
});

afterEach(() => {
  for (const t of transports) {
    t.close();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("location filters", () => {
  const largest = { group: 5, object: 3 };

  it("resolves start and end locations", () => {
    expect(resolveLocationFilter(undefined, largest)).toEqual({
      start: { group: 0, object: 0 },
    });
    expect(
      resolveLocationFilter({ type: LocationFilterType.NextObject }, largest),
    ).toEqual({ start: { group: 5, object: 4 } });
    expect(
      resolveLocationFilter({ type: LocationFilterType.NextObject }, undefined),
    ).toEqual({ start: { group: 0, object: 0 } });
    expect(
      resolveLocationFilter(
        { type: LocationFilterType.RelativeStart, startGroup: 0 },
        largest,
      ),
    ).toEqual({ start: { group: 6, object: 0 } });
    expect(
      resolveLocationFilter(
        { type: LocationFilterType.RelativeStart, startGroup: 9 },
        largest,
      ),
    ).toEqual({ start: { group: 0, object: 0 } });
    expect(
      resolveLocationFilter(
        {
          type: LocationFilterType.AbsoluteRange,
          start: { group: 1, object: 2 },
          end: { group: 3, object: 4 },
        },
        largest,
      ),
    ).toEqual({ start: { group: 1, object: 2 }, endGroup: 3, endObject: 4 });
  });

  it("matches inclusive ranges", () => {
    const r = { start: { group: 1, object: 2 }, endGroup: 3, endObject: 4 };
    expect(inLocationRange(r, { group: 1, object: 1 })).toBe(false);
    expect(inLocationRange(r, { group: 1, object: 2 })).toBe(true);
    expect(inLocationRange(r, { group: 2, object: 100 })).toBe(true);
    expect(inLocationRange(r, { group: 3, object: 4 })).toBe(true);
    expect(inLocationRange(r, { group: 3, object: 5 })).toBe(false);
    expect(
      inLocationRange(
        { start: { group: 0, object: 0 }, endGroup: 3 },
        { group: 3, object: 2n ** 63n },
      ),
    ).toBe(true);
  });
});

describe("subgroup send order", () => {
  it("orders by subscriber priority, publisher priority, group and subgroup", () => {
    const order = (sub: number, pub: number, group: number, sg = 0) =>
      subgroupSendOrder(sub, pub, false, group, sg);
    expect(order(1, 255, 9)).toBeGreaterThan(order(2, 0, 0));
    expect(order(1, 1, 9)).toBeGreaterThan(order(1, 2, 0));
    expect(order(1, 1, 1)).toBeGreaterThan(order(1, 1, 2));
    expect(order(1, 1, 1, 0)).toBeGreaterThan(order(1, 1, 1, 1));
    expect(subgroupSendOrder(1, 1, true, 2, 0)).toBeGreaterThan(
      subgroupSendOrder(1, 1, true, 1, 0),
    );
  });

  it("stays below the default send order of control streams", () => {
    for (const [sub, pub] of [
      [0, 0],
      [255, 255],
    ]) {
      for (const desc of [false, true]) {
        for (const group of [0, 2 ** 31 - 1, 2n ** 63n]) {
          const v = subgroupSendOrder(sub!, pub!, desc, group, 0);
          expect(v).toBeLessThan(0);
          expect(Number.isSafeInteger(v)).toBe(true);
        }
      }
    }
  });
});

describe("Session publisher SUBSCRIBE", () => {
  it("accepts SUBSCRIBE for a created track", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track", {
      publisherPriority: 7,
      groupOrder: GroupOrder.Descending,
      objectDeliveryTimeout: 100,
      properties: [{ type: 0x3c, value: 1 }],
    });
    writeObjects(track, 3, [0, 1]);
    const { ok } = await server.subscribeOk();
    expect(ok.parameters).toEqual({ largestObject: { group: 3, object: 1 } });
    expect(ok.trackProperties).toEqual([
      { type: TrackPropertyType.ObjectDeliveryTimeout, value: 100 },
      { type: TrackPropertyType.DefaultPublisherPriority, value: 7 },
      { type: TrackPropertyType.DefaultPublisherGroupOrder, value: 2 },
      { type: 0x3c, value: 1 },
    ]);
    expect(track.subscriberCount).toBe(1);
  });

  it("omits track properties when INCLUDE_PROPERTIES is 0", async () => {
    const { session, server } = await connect();
    session.createTrack(["ns"], "track", { publisherPriority: 7 });
    const bidi = server.subscribe({ includeProperties: false });
    const ok = parseSubscribeOk(
      await bidi.expect(ControlMessageType.SubscribeOk),
    );
    expect(ok.trackProperties).toEqual([]);
    expect(ok.parameters).toEqual({});
  });

  it("uses distinct track aliases per subscription", async () => {
    const { session, server } = await connect();
    session.createTrack(["ns"], "track");
    const a = await server.subscribeOk();
    const b = await server.subscribeOk();
    expect(a.ok.trackAlias).not.toBe(b.ok.trackAlias);
  });

  it("rejects unknown tracks with DOES_NOT_EXIST", async () => {
    const { server } = await connect();
    const bidi = server.subscribe();
    const m = parseRequestError(
      await bidi.expect(ControlMessageType.RequestError),
    );
    expect(m.errorCode).toBe(RequestErrorCode.DoesNotExist);
    await bidi.finished;
  });

  it("asks onsubscribe for unknown tracks", async () => {
    const { session, server } = await connect();
    const asked: string[] = [];
    session.onsubscribe = (ns, name) => {
      const n = new TextDecoder().decode(name);
      asked.push(n);
      return n === "lazy" ? session.createTrack(ns, name) : undefined;
    };
    const lazy = server.subscribe({}, "lazy");
    await lazy.expect(ControlMessageType.SubscribeOk);
    const other = server.subscribe({}, "other");
    await other.expect(ControlMessageType.RequestError);
    expect(asked).toEqual(["lazy", "other"]);
  });

  it("rejects session-level tracks without asking the application", async () => {
    const { session, server } = await connect();
    const onsubscribe = vi.fn(() => undefined);
    session.onsubscribe = onsubscribe;
    const bidi = server.subscribe({}, "t", [".session"]);
    const m = parseRequestError(
      await bidi.expect(ControlMessageType.RequestError),
    );
    expect(m.errorCode).toBe(RequestErrorCode.DoesNotExist);
    expect(onsubscribe).not.toHaveBeenCalled();
    expect(() => session.createTrack([".session"], "t")).toThrow(MoqError);
  });

  it("rejects FILL_PARAMETERS and range filters", async () => {
    const { session, server } = await connect();
    session.createTrack(["ns"], "track");
    const fill = server.subscribe({ fillParameters: {} });
    expect(
      parseRequestError(await fill.expect(ControlMessageType.RequestError))
        .errorCode,
    ).toBe(RequestErrorCode.NotSupported);
    const range = server.subscribe({ objectIdFilter: new Uint8Array([0]) });
    expect(
      parseRequestError(await range.expect(ControlMessageType.RequestError))
        .errorCode,
    ).toBe(RequestErrorCode.InvalidFilter);
  });

  it("rejects a second track with the same name", async () => {
    const { session } = await connect();
    session.createTrack(["ns"], "track");
    expect(() => session.createTrack(["ns"], "track")).toThrow(MoqError);
  });

  it("closes with PROTOCOL_VIOLATION on GOAWAY from the subscriber", async () => {
    const { session, server } = await connect();
    session.createTrack(["ns"], "track");
    const { bidi } = await server.subscribeOk();
    bidi.send(encodeGoAway({ newSessionUri: "", timeout: 0 }));
    await expectClosedWith(session, SessionErrorCode.ProtocolViolation);
  });
});

describe("Session publisher data plane", () => {
  it("sends subgroup streams with resolved headers", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    const { ok } = await server.subscribeOk();
    const sg = track.openSubgroup(4, {
      subgroupId: 2,
      publisherPriority: 9,
      endOfGroup: true,
    });
    sg.write({
      objectId: 2,
      payload: bytes("a"),
      properties: [{ type: 0x3c, value: 5 }],
    });
    sg.write({ objectId: 5, status: ObjectStatus.EndOfGroup });
    sg.close();
    const s = await server.nextStream();
    await s.finished;
    expect(s.parse()).toEqual({
      header: {
        trackAlias: ok.trackAlias,
        groupId: 4,
        subgroupIdMode: SubgroupIdMode.FirstObjectId,
        publisherPriority: 9,
        hasProperties: true,
        endOfGroup: true,
        firstObject: true,
      },
      objects: [
        {
          objectId: 2,
          properties: [{ type: 0x3c, value: 5 }],
          status: ObjectStatusCode.Normal,
          payload: bytes("a"),
        },
        {
          objectId: 5,
          properties: [],
          status: ObjectStatusCode.EndOfGroup,
          payload: new Uint8Array(),
        },
      ],
    });
    expect(s.sendOrder).toBe(subgroupSendOrder(128, 9, false, 4, 2));
  });

  it("uses subgroup ID mode zero and the default priority", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    await server.subscribeOk({ subscriberPriority: 3 });
    const sg = track.openSubgroup(1, { objectProperties: false });
    sg.write({ objectId: 0, payload: bytes("x") });
    sg.close();
    const s = await server.nextStream();
    await s.finished;
    const { header } = s.parse();
    expect(header.subgroupIdMode).toBe(SubgroupIdMode.Zero);
    expect(header.publisherPriority).toBeUndefined();
    expect(header.hasProperties).toBe(false);
    expect(s.sendOrder).toBe(subgroupSendOrder(3, 128, false, 1, 0));
    expect(() =>
      track.openSubgroup(2, { objectProperties: false }).write({
        objectId: 0,
        properties: [{ type: 0x3c, value: 1 }],
      }),
    ).toThrow(TypeError);
  });

  it("rejects decreasing object IDs and writes after close", async () => {
    const { session } = await connect();
    const track = session.createTrack(["ns"], "track");
    const sg = track.openSubgroup(0);
    sg.write({ objectId: 3 });
    expect(() => sg.write({ objectId: 3 })).toThrow(RangeError);
    expect(() => track.openSubgroup(0)).toThrow(MoqError);
    sg.close();
    expect(() => sg.write({ objectId: 4 })).toThrow(MoqError);
    expect(() =>
      track.openSubgroup(1).write({
        objectId: 0,
        status: ObjectStatus.EndOfTrack,
        payload: bytes("x"),
      }),
    ).toThrow(TypeError);
  });

  it("applies the location filter", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    writeObjects(track, 0, [0, 1]);
    await server.subscribeOk({
      locationFilter: { type: LocationFilterType.NextObject },
    });
    const sg = track.openSubgroup(0, { subgroupId: 1 });
    sg.write({ objectId: 1, payload: bytes("old") });
    sg.write({ objectId: 2, payload: bytes("new") });
    sg.close();
    const s = await server.nextStream();
    await s.finished;
    const { header, objects } = s.parse();
    expect(objects.map((o) => o.objectId)).toEqual([2]);
    expect(header.firstObject).toBe(false);
    expect(header.subgroupIdMode).toBe(SubgroupIdMode.Present);
    expect(header.subgroupId).toBe(1);
  });

  it("stops at the end of an absolute range", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    await server.subscribeOk({
      locationFilter: {
        type: LocationFilterType.AbsoluteRange,
        start: { group: 1, object: 0 },
        end: { group: 1, object: 1 },
      },
    });
    writeObjects(track, 0, [0]);
    writeObjects(track, 1, [0, 1, 2]);
    writeObjects(track, 2, [0]);
    const s = await server.nextStream();
    await s.finished;
    expect(s.parse().header.groupId).toBe(1);
    expect(s.parse().objects.map((o) => o.objectId)).toEqual([0, 1]);
    await tick();
    expect(transports[0]!.dataStreamCount).toBe(1);
  });

  it("sends a stream per subscription", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    const a = await server.subscribeOk();
    const b = await server.subscribeOk();
    writeObjects(track, 0, [0]);
    const aliases = [
      (await server.nextStream()).parse().header.trackAlias,
      (await server.nextStream()).parse().header.trackAlias,
    ];
    expect(aliases.sort()).toEqual([a.ok.trackAlias, b.ok.trackAlias].sort());
  });

  it("sends datagrams to matching subscriptions", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    const { ok } = await server.subscribeOk({
      locationFilter: {
        type: LocationFilterType.AbsoluteStart,
        start: { group: 1, object: 0 },
      },
    });
    track.sendDatagram({ groupId: 0, objectId: 0, payload: bytes("skip") });
    track.sendDatagram({
      groupId: 1,
      objectId: 2,
      publisherPriority: 4,
      endOfGroup: true,
      payload: bytes("d"),
    });
    expect(parseDatagram(await server.nextDatagram())).toEqual({
      trackAlias: ok.trackAlias,
      groupId: 1,
      objectId: 2,
      publisherPriority: 4,
      properties: [],
      status: ObjectStatusCode.Normal,
      payload: bytes("d"),
      endOfGroup: true,
    });
    expect(track.largestObject).toEqual({ group: 1, object: 2 });
  });

  it("resets streams when the subscriber cancels", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    const { bidi } = await server.subscribeOk();
    const sg = track.openSubgroup(0);
    sg.write({ objectId: 0, payload: bytes("a") });
    const s = await server.nextStream();
    bidi.reset();
    bidi.stop();
    expect(streamErrorCode(await s.aborted)).toBe(StreamErrorCode.Cancelled);
    expect(track.subscriberCount).toBe(0);
    sg.write({ objectId: 1, payload: bytes("b") });
    sg.close();
  });

  it("opens no new stream for a subgroup after STOP_SENDING", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    await server.subscribeOk();
    const sg = track.openSubgroup(0);
    sg.write({ objectId: 0, payload: bytes("a") });
    const s = await server.nextStream();
    s.stop();
    await tick();
    sg.write({ objectId: 1, payload: bytes("b") });
    sg.close();
    writeObjects(track, 1, [0]);
    const next = await server.nextStream();
    expect(next.parse().header.groupId).toBe(1);
  });

  it("resets a stream on the object delivery timeout", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track", {
      objectDeliveryTimeout: 500,
    });
    await server.subscribeOk({ objectDeliveryTimeout: 100 });
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const sg = track.openSubgroup(0);
    sg.write({ objectId: 0, payload: bytes("a") });
    const s = await server.nextStream();
    const release = s.block();
    await tick();
    sg.write({ objectId: 1, payload: bytes("b") });
    now += 101;
    release();
    expect(streamErrorCode(await s.aborted)).toBe(
      StreamErrorCode.DeliveryTimeout,
    );
    expect(s.parse().objects.map((o) => o.objectId)).toEqual([0]);
  });

  it("uses an object property as the subgroup's delivery timeout", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track", {
      objectDeliveryTimeout: 50,
    });
    await server.subscribeOk();
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const sg = track.openSubgroup(0);
    sg.write({
      objectId: 0,
      payload: bytes("a"),
      properties: [{ type: TrackPropertyType.ObjectDeliveryTimeout, value: 0 }],
    });
    const s = await server.nextStream();
    const release = s.block();
    await tick();
    sg.write({ objectId: 1, payload: bytes("b") });
    now += 1000;
    release();
    sg.close();
    await s.finished;
    expect(s.parse().objects.map((o) => o.objectId)).toEqual([0, 1]);
  });

  it("resets a stream on the subgroup delivery timeout", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track", {
      subgroupDeliveryTimeout: 20,
    });
    await server.subscribeOk();
    const sg = track.openSubgroup(0);
    sg.write({ objectId: 0, payload: bytes("a") });
    const s = await server.nextStream();
    const release = s.block();
    await tick();
    sg.write({ objectId: 1, payload: bytes("b") });
    sg.close();
    await new Promise((resolve) => setTimeout(resolve, 40));
    release();
    expect(streamErrorCode(await s.aborted)).toBe(
      StreamErrorCode.DeliveryTimeout,
    );
    expect(s.isFinished).toBe(false);
  });

  it("ends subscriptions with PUBLISH_DONE when the track closes", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    const { bidi } = await server.subscribeOk();
    writeObjects(track, 0, [0]);
    const sg = track.openSubgroup(1);
    sg.write({ objectId: 0, payload: bytes("a") });
    const closed = track.close(PublishDoneCode.TrackEnded, "bye");
    const done = parsePublishDone(
      await bidi.expect(ControlMessageType.PublishDone),
    );
    expect(done).toEqual({
      statusCode: PublishDoneCode.TrackEnded,
      streamCount: 2,
      reason: "bye",
    });
    await bidi.finished;
    await closed;
    expect(() => track.openSubgroup(2)).toThrow(MoqError);
    const again = server.subscribe();
    expect(
      parseRequestError(await again.expect(ControlMessageType.RequestError))
        .errorCode,
    ).toBe(RequestErrorCode.DoesNotExist);
  });
});

describe("Session publisher REQUEST_UPDATE", () => {
  it("pauses and resumes a subscription", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    const { bidi } = await server.subscribeOk({ paused: true });
    const sg = track.openSubgroup(0);
    sg.write({ objectId: 0, payload: bytes("a") });
    bidi.send(
      encodeRequestUpdate({
        requestId: server.allocateRequestId(),
        parameters: { paused: false, subscriberPriority: 1 },
      }),
    );
    const ok = parseRequestOk(
      await bidi.expect(ControlMessageType.RequestOk),
      new Set([0x8, 0x9]),
    );
    expect(ok.parameters).toEqual({ largestObject: { group: 0, object: 0 } });
    sg.write({ objectId: 1, payload: bytes("b") });
    const s = await server.nextStream();
    expect(s.sendOrder).toBe(subgroupSendOrder(1, 128, false, 0, 0));
    bidi.send(
      encodeRequestUpdate({
        requestId: server.allocateRequestId(),
        parameters: { subscriberPriority: 200 },
      }),
    );
    await bidi.expect(ControlMessageType.RequestOk);
    expect(s.sendOrder).toBe(subgroupSendOrder(200, 128, false, 0, 0));
    bidi.send(
      encodeRequestUpdate({
        requestId: server.allocateRequestId(),
        parameters: { paused: true },
      }),
    );
    await bidi.expect(ControlMessageType.RequestOk);
    expect(streamErrorCode(await s.aborted)).toBe(StreamErrorCode.Cancelled);
    expect(s.parse().objects.map((o) => o.objectId)).toEqual([1]);
  });

  it("fails the subscription on an unsupported update", async () => {
    const { session, server } = await connect();
    session.createTrack(["ns"], "track");
    const { bidi } = await server.subscribeOk();
    bidi.send(
      encodeRequestUpdate({
        requestId: server.allocateRequestId(),
        parameters: { fillParameters: {} },
      }),
    );
    const err = parseRequestError(
      await bidi.expect(ControlMessageType.RequestError),
    );
    expect(err.errorCode).toBe(RequestErrorCode.NotSupported);
    const done = parsePublishDone(
      await bidi.expect(ControlMessageType.PublishDone),
    );
    expect(done.statusCode).toBe(PublishDoneCode.UpdateFailed);
  });

  it("closes with INVALID_REQUEST_ID on a reused request ID", async () => {
    const { session, server } = await connect();
    session.createTrack(["ns"], "track");
    const { bidi } = await server.subscribeOk();
    bidi.send(encodeRequestUpdate({ requestId: 1, parameters: {} }));
    await expectClosedWith(session, SessionErrorCode.InvalidRequestId);
  });
});

describe("Session PUBLISH", () => {
  it("cancels the request stream without sending PUBLISH if the track closes while it opens", async () => {
    const { session } = await connect();
    const track = session.createTrack(["ns"], "track");
    const bidi = new FakeBidi();
    const write = vi.spyOn(bidi.toServer, "push");
    let open!: (stream: BidirectionalStream) => void;
    const stream = new Promise<BidirectionalStream>((resolve) => {
      open = resolve;
    });
    const createStream = vi
      .spyOn(transports[0]!, "createBidirectionalStream")
      .mockReturnValueOnce(stream);

    const pending = track.publish();
    expect(createStream).toHaveBeenCalledOnce();
    await track.close();
    open(bidi.client);

    await expect(pending).rejects.toThrow("track is closed");
    expect(write).not.toHaveBeenCalled();
    expect(streamErrorCode(await bidi.aborted)).toBe(StreamErrorCode.Cancelled);
    expect(streamErrorCode(await bidi.stopSending)).toBe(
      StreamErrorCode.Cancelled,
    );
    expect(track.subscriberCount).toBe(0);
  });

  it("rejects a pending publication if the track closes before PUBLISH_OK is processed", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    const pending = track.publish();
    const bidi = await server.acceptRequest();
    await bidi.expect(ControlMessageType.Publish);

    bidi.send(encodeRequestOk({ parameters: {}, trackProperties: [] }));
    await track.close();

    await expect(pending).rejects.toThrow("track is closed");
    expect(streamErrorCode(await bidi.aborted)).toBe(StreamErrorCode.Cancelled);
    expect(track.subscriberCount).toBe(0);
  });

  it("publishes a track and sends objects after PUBLISH_OK", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track", {
      publisherPriority: 1,
    });
    writeObjects(track, 0, [0]);
    const pending = track.publish();
    const bidi = await server.acceptRequest();
    const m = parsePublish(await bidi.expect(ControlMessageType.Publish));
    expect(m).toMatchObject({
      requestId: 0,
      track: { namespace: [bytes("ns")], name: bytes("track") },
      parameters: { largestObject: { group: 0, object: 0 } },
      trackProperties: [
        { type: TrackPropertyType.DefaultPublisherPriority, value: 1 },
      ],
    });
    bidi.send(
      encodeRequestOk({ parameters: { expires: 9 }, trackProperties: [] }),
    );
    const publication = await pending;
    expect(publication.trackAlias).toBe(m.trackAlias);
    expect(publication.expires).toBe(9);
    expect(track.subscriberCount).toBe(1);
    writeObjects(track, 1, [0]);
    const s = await server.nextStream();
    expect(s.parse().header).toMatchObject({
      trackAlias: m.trackAlias,
      groupId: 1,
    });
    const stopped = publication.stop(PublishDoneCode.GoingAway, "moving");
    const done = parsePublishDone(
      await bidi.expect(ControlMessageType.PublishDone),
    );
    expect(done).toEqual({
      statusCode: PublishDoneCode.GoingAway,
      streamCount: 1,
      reason: "moving",
    });
    await stopped;
    await expect(publication.done).resolves.toBeUndefined();
  });

  it("rejects with PublishError on REQUEST_ERROR", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    const pending = track.publish();
    const bidi = await server.acceptRequest();
    await bidi.expect(ControlMessageType.Publish);
    bidi.send(
      encodeRequestError({
        errorCode: RequestErrorCode.Uninterested,
        retryInterval: 0,
        reason: "no",
        details: [],
      }),
    );
    const err: unknown = await pending.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect((err as PublishError).code).toBe(RequestErrorCode.Uninterested);
    await bidi.finished;
    expect(track.subscriberCount).toBe(0);
  });

  it("calls ongoaway on GOAWAY on the request", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    const ongoaway = vi.fn();
    const pending = track.publish({ ongoaway });
    const bidi = await server.acceptRequest();
    await bidi.expect(ControlMessageType.Publish);
    bidi.send(encodeGoAway({ newSessionUri: "https://b", timeout: 5 }));
    bidi.send(encodeRequestOk({ parameters: {}, trackProperties: [] }));
    await pending;
    expect(ongoaway).toHaveBeenCalledWith("https://b", 5);
  });

  it("closes with INVALID_FIELD on PUBLISH_OK with track properties", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    const pending = track.publish();
    const bidi = await server.acceptRequest();
    await bidi.expect(ControlMessageType.Publish);
    bidi.send(
      encodeRequestOk({
        parameters: {},
        trackProperties: [{ type: 2, value: 1 }],
      }),
    );
    await expect(pending).rejects.toBeInstanceOf(SessionClosedError);
    await expectClosedWith(session, SessionErrorCode.InvalidField);
  });

  it("cancels the request when the signal aborts", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    const controller = new AbortController();
    const pending = track.publish({ signal: controller.signal });
    const bidi = await server.acceptRequest();
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(streamErrorCode(await bidi.aborted)).toBe(StreamErrorCode.Cancelled);
  });
});

describe("Session PUBLISH_NAMESPACE", () => {
  it("resolves after PUBLISH_NAMESPACE_OK and withdraws by cancelling", async () => {
    const { session, server } = await connect();
    const pending = session.publishNamespace(["a", "b"]);
    const bidi = await server.acceptRequest();
    const m = parsePublishNamespace(
      await bidi.expect(ControlMessageType.PublishNamespace),
    );
    expect(m).toEqual({
      requestId: 0,
      trackNamespacePrefix: [bytes("a"), bytes("b")],
      parameters: {},
    });
    bidi.send(
      encodeRequestOk({ parameters: { expires: 3 }, trackProperties: [] }),
    );
    const ns = await pending;
    expect(ns.expires).toBe(3);
    ns.withdraw();
    expect(streamErrorCode(await bidi.aborted)).toBe(StreamErrorCode.Cancelled);
    expect(streamErrorCode(await bidi.stopSending)).toBe(
      StreamErrorCode.Cancelled,
    );
    await expect(ns.done).resolves.toBeUndefined();
  });

  it("rejects with PublishError on REQUEST_ERROR", async () => {
    const { session, server } = await connect();
    const pending = session.publishNamespace(["a"]);
    const bidi = await server.acceptRequest();
    await bidi.expect(ControlMessageType.PublishNamespace);
    bidi.send(
      encodeRequestError({
        errorCode: RequestErrorCode.Unauthorized,
        retryInterval: 0,
        reason: "",
        details: [],
      }),
    );
    await expect(pending).rejects.toBeInstanceOf(PublishError);
  });

  it("ends when the subscriber revokes it", async () => {
    const { session, server } = await connect();
    const pending = session.publishNamespace(["a"]);
    const bidi = await server.acceptRequest();
    await bidi.expect(ControlMessageType.PublishNamespace);
    bidi.send(encodeRequestOk({ parameters: {}, trackProperties: [] }));
    const ns = await pending;
    bidi.reset();
    await expect(ns.done).rejects.toBeInstanceOf(MoqError);
  });

  it("rejects the .session namespace", async () => {
    const { session } = await connect();
    await expect(session.publishNamespace([".session"])).rejects.toThrow(
      MoqError,
    );
  });
});

describe("Session publisher termination", () => {
  it("fails publications and namespaces when the session closes", async () => {
    const { session, server } = await connect();
    const track = session.createTrack(["ns"], "track");
    const pending = track.publish();
    const bidi = await server.acceptRequest();
    await bidi.expect(ControlMessageType.Publish);
    bidi.send(encodeRequestOk({ parameters: {}, trackProperties: [] }));
    const publication = await pending;
    const nsPending = session.publishNamespace(["a"]);
    const nsBidi = await server.acceptRequest();
    await nsBidi.expect(ControlMessageType.PublishNamespace);
    nsBidi.send(encodeRequestOk({ parameters: {}, trackProperties: [] }));
    const ns = await nsPending;
    session.close();
    await expect(publication.done).rejects.toBeInstanceOf(SessionClosedError);
    await expect(ns.done).rejects.toBeInstanceOf(SessionClosedError);
    expect(() => session.createTrack(["ns"], "other")).toThrow(
      SessionClosedError,
    );
  });
});
