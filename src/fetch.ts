import { MoqError } from "./errors";
import { FetchGapTracker, GapStatus } from "./fetch_gaps";
import type { FetchGap } from "./fetch_gaps";
import type { Logger } from "./logger";
import type { RequestStream } from "./request_stream";
import type { StreamReader } from "./stream_reader";
import { GroupOrder, ObjectStatus } from "./subscription";
import type { MoqObject, SubscribeFilter } from "./subscription";
import { TruncatedError } from "./wire/buffer";
import { SessionErrorCode, WireError } from "./wire/errors";
import { EndOfRange, nextFetchPrior, readFetchEntry } from "./wire/fetch";
import type { FetchEntry, FetchOk, FetchPrior } from "./wire/fetch";
import type { KeyValuePair } from "./wire/key_value";
import { GroupOrder as WireGroupOrder } from "./wire/parameters";
import type { Location, TrackNamespace } from "./wire/primitives";
import { StreamErrorCode } from "./wire/request";
import { MAX_VI64, normalize } from "./wire/vi64";
import type { varint } from "./wire/vi64";

export { GapStatus };
export type { FetchGap };

// Records buffered in a fetch's readable before backpressure applies.
const READABLE_HIGH_WATER_MARK = 16;

// An object of a fetch, its status is always ObjectStatus.Normal.
export interface FetchedObject extends MoqObject {
  type: "object";
}

// The entry at location is the last of its group or of the track.
export interface FetchEnd {
  type: "end-of-group" | "end-of-track";
  location: Location;
}

// Records of a fetch in stream order.
export type FetchRecord = FetchedObject | FetchGap | FetchEnd;

export interface FetchOptions {
  // First Location of the range, defaults to {0, 0}.
  start?: Location;
  // Last Location of the range, the whole group if object is unset. Defaults
  // to the Largest Object.
  end?: { group: varint; object?: varint };
  // Subscriber priority, 0 is the highest. The publisher uses 128 if unset.
  priority?: number;
  // Defaults to GroupOrder.Ascending.
  groupOrder?: GroupOrder;
  // Milliseconds a relay waits for unavailable objects (§9.19.5).
  fillTimeout?: varint;
  // Aborting rejects a pending fetch or cancels an active one.
  signal?: AbortSignal;
  // Called on GOAWAY on this request with the URI to fetch from, empty for
  // the current one, and the publisher's timeout in milliseconds.
  ongoaway?: (newSessionUri: string, timeout: varint) => void;
}

// Fill parameters of a subscription (§3.4, §9.19.15).
export interface FillOptions {
  // Range to fill, evaluated like a fetch range. Defaults to the
  // subscription's filter.
  filter?: SubscribeFilter;
  // Defaults to the subscription's priority.
  priority?: number;
  // Defaults to GroupOrder.Ascending.
  groupOrder?: GroupOrder;
  // Milliseconds a relay waits for unavailable objects (§9.19.5).
  fillTimeout?: varint;
}

export interface Fetch extends AsyncIterable<FetchRecord> {
  readonly trackNamespace: TrackNamespace;
  readonly trackName: Uint8Array;
  // Milliseconds after which the publisher ends the fetch, 0 if never.
  readonly expires: varint;
  // Largest Object from FETCH_OK or SUBSCRIBE_OK.
  readonly largestObject?: Location;
  readonly trackProperties: KeyValuePair[];
  // Records of the fetch. Cancelling it cancels the fetch. Iterating the
  // fetch reads from it and cancels the fetch when the loop exits early.
  readonly readable: ReadableStream<FetchRecord>;
  // Resolves when all records were delivered or the fetch was cancelled,
  // rejects if it fails.
  readonly done: Promise<void>;
  // Cancels the fetch, closes readable and resolves once done settles.
  cancel(): Promise<void>;
}

export interface FetchContext {
  logger: Logger;
  remove(f: TrackFetch): void;
}

// Locations covered by a fetch. end is undefined if unknown.
export interface FetchRange {
  start: Location;
  end?: Location;
}

function minLocation(a: Location, b: Location | undefined): Location {
  if (b === undefined) {
    return a;
  }
  const ga = BigInt(a.group);
  const gb = BigInt(b.group);
  if (ga !== gb) {
    return ga < gb ? a : b;
  }
  return BigInt(a.object) <= BigInt(b.object) ? a : b;
}

// Returns the range a filter selects under the rules for a fetch (§9.19.9),
// or null if it is empty.
export function fetchRange(
  filter: SubscribeFilter | undefined,
  largest: Location | undefined,
): FetchRange | null {
  if (largest === undefined) {
    return null;
  }
  const largestGroup = BigInt(largest.group);
  let start: Location;
  let end: Location = largest;
  switch (filter?.type) {
    case undefined:
      start = { group: 0, object: 0 };
      break;
    case "next-object":
      return null;
    case "latest-group":
    case "relative-start": {
      const n = filter.type === "latest-group" ? 1n : BigInt(filter.startGroup);
      const g = largestGroup + 1n - n;
      start = { group: normalize(g < 0n ? 0n : g), object: 0 };
      break;
    }
    case "absolute-start":
      start = { group: filter.startGroup, object: filter.startObject };
      break;
    case "absolute-start-group-end":
      start = { group: filter.startGroup, object: filter.startObject };
      end = minLocation(largest, {
        group: filter.endGroup,
        object: normalize(MAX_VI64),
      });
      break;
    case "absolute-range":
      start = { group: filter.startGroup, object: filter.startObject };
      end = minLocation(largest, {
        group: filter.endGroup,
        object: filter.endObject,
      });
      break;
  }
  if (minLocation(start, largest) !== start) {
    return null;
  }
  return { start, end };
}

function toWireGroupOrder(order: GroupOrder | undefined): WireGroupOrder {
  return order === GroupOrder.Descending
    ? WireGroupOrder.Descending
    : WireGroupOrder.Ascending;
}

function gapStatus(status: EndOfRange): GapStatus {
  switch (status) {
    case EndOfRange.NonExistent:
      return GapStatus.DoesNotExist;
    case EndOfRange.Unknown:
      return GapStatus.Unknown;
    case EndOfRange.TimedOut:
      return GapStatus.TimedOut;
    case EndOfRange.Gone:
      return GapStatus.Gone;
  }
}

type State = "pending" | "active" | "ended";

// A FETCH request (§3.2) or the fill of a subscription (§3.4) and its data
// stream.
export class TrackFetch implements Fetch {
  readonly requestId: varint;
  readonly trackNamespace: TrackNamespace;
  readonly trackName: Uint8Array;
  // Absent for the fill of a subscription.
  readonly request?: RequestStream;
  readonly readable: ReadableStream<FetchRecord>;
  readonly done: Promise<void>;
  // Settles when the range is known or the fetch fails before it.
  readonly ready: Promise<void>;
  readonly groupOrder: WireGroupOrder;
  expires: varint = 0;
  largestObject?: Location;
  trackProperties: KeyValuePair[] = [];
  private state: State = "pending";
  private ctx: FetchContext;
  private range?: FetchRange;
  private controller!: ReadableStreamDefaultController<FetchRecord>;
  private readableOpen = true;
  private waiters: (() => void)[] = [];
  private stream?: StreamReader;
  private resolveReady!: () => void;
  private rejectReady!: (err: unknown) => void;
  private resolveDone!: () => void;
  private rejectDone!: (err: unknown) => void;

  constructor(
    requestId: varint,
    trackNamespace: TrackNamespace,
    trackName: Uint8Array,
    request: RequestStream | undefined,
    groupOrder: GroupOrder | undefined,
    ctx: FetchContext,
  ) {
    this.requestId = requestId;
    this.trackNamespace = trackNamespace;
    this.trackName = trackName;
    this.request = request;
    this.groupOrder = toWireGroupOrder(groupOrder);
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
    this.readable = new ReadableStream<FetchRecord>(
      {
        start: (controller) => {
          this.controller = controller;
        },
        pull: () => this.wake(),
        cancel: () => {
          this.readableOpen = false;
          this.abort();
        },
      },
      new CountQueuingStrategy({ highWaterMark: READABLE_HIGH_WATER_MARK }),
    );
  }

  get ended(): boolean {
    return this.state === "ended";
  }

  async *[Symbol.asyncIterator](): AsyncIterator<FetchRecord> {
    const reader = this.readable.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          return;
        }
        yield value;
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  cancel(): Promise<void> {
    this.abort();
    return this.done.then(
      () => {},
      () => {},
    );
  }

  // Cancels the request and data streams, a pending fetch rejects with reason.
  abort(reason?: unknown) {
    if (this.state === "ended") {
      return;
    }
    if (this.state === "pending") {
      this.rejectReady(reason ?? new MoqError("fetch cancelled"));
    }
    this.request?.cancel(StreamErrorCode.Cancelled);
    this.stream?.cancel(StreamErrorCode.Cancelled).catch(() => {});
    this.end();
  }

  onFetchOk(m: FetchOk, start: Location, end: Location | undefined) {
    this.expires = m.parameters.expires ?? 0;
    this.trackProperties = m.trackProperties;
    this.largestObject = m.parameters.largestObject;
    this.establish({
      start,
      end: this.largestObject ? minLocation(this.largestObject, end) : end,
    });
  }

  // Starts accepting the data stream for range, ends the fetch if range is
  // null because no data stream will open.
  establish(range: FetchRange | null) {
    if (this.state !== "pending") {
      return;
    }
    if (range === null) {
      this.resolveReady();
      this.end();
      return;
    }
    this.state = "active";
    this.range = range;
    this.resolveReady();
  }

  // Ends the fetch with an error.
  fail(err: unknown) {
    if (this.state === "ended") {
      return;
    }
    this.state = "ended";
    this.rejectReady(err);
    this.rejectDone(err);
    this.stream?.cancel(StreamErrorCode.Cancelled).catch(() => {});
    if (this.readableOpen) {
      this.readableOpen = false;
      this.controller.error(err);
    }
    this.wake();
    this.ctx.remove(this);
  }

  // True if a data stream was attached to this fetch.
  get streamOpened(): boolean {
    return this.stream !== undefined;
  }

  // Reads the data stream after its FETCH_HEADER (§11.4). Returns false
  // without reading if the fetch already has a data stream or ended.
  attach(reader: StreamReader): boolean {
    if (this.stream || this.state === "ended") {
      return false;
    }
    this.stream = reader;
    return true;
  }

  // Delivers the records of the attached data stream once the range is known.
  async receive(reader: StreamReader) {
    try {
      await this.ready;
    } catch {
      await reader.cancel(StreamErrorCode.Cancelled).catch(() => {});
      return;
    }
    if (this.state !== "active") {
      await reader.cancel(StreamErrorCode.Cancelled).catch(() => {});
      return;
    }
    const range = this.range!;
    const gaps = new FetchGapTracker(
      this.groupOrder,
      range.start,
      range.end,
      GapStatus.DoesNotExist,
    );
    let prior: FetchPrior | undefined;
    try {
      for (;;) {
        if (await reader.atEof()) {
          for (const gap of gaps.finish()) {
            if (!(await this.push(gap))) {
              return;
            }
          }
          this.end();
          return;
        }
        let entry: FetchEntry;
        try {
          entry = await reader.read((r) =>
            readFetchEntry(r, prior, this.groupOrder),
          );
        } catch (e) {
          if (e instanceof TruncatedError) {
            throw new WireError(
              SessionErrorCode.TruncatedObject,
              "fetch stream ended inside an object",
              { cause: e },
            );
          }
          throw e;
        }
        const records = this.records(entry, prior, gaps);
        prior = nextFetchPrior(prior, entry);
        for (const rec of records) {
          if (!(await this.push(rec))) {
            await reader.cancel(StreamErrorCode.Cancelled).catch(() => {});
            return;
          }
        }
      }
    } catch (err) {
      if (err instanceof WireError) {
        await reader.cancel(StreamErrorCode.Cancelled).catch(() => {});
        throw err;
      }
      this.ctx.logger.debug(
        `fetch stream of request ${this.requestId} was reset`,
        err,
      );
      this.fail(
        new MoqError(`fetch stream of request ${this.requestId} was reset`, {
          cause: err,
        }),
      );
    }
  }

  private records(
    entry: FetchEntry,
    prior: FetchPrior | undefined,
    gaps: FetchGapTracker,
  ): FetchRecord[] {
    switch (entry.type) {
      case "object": {
        const location = { group: entry.groupId, object: entry.objectId };
        const o: FetchedObject = {
          type: "object",
          groupId: entry.groupId,
          objectId: entry.objectId,
          status: ObjectStatus.Normal,
          publisherPriority: entry.publisherPriority,
          properties: entry.properties,
          payload: entry.payload,
        };
        if (entry.subgroupId !== undefined) {
          o.subgroupId = entry.subgroupId;
        }
        return [...gaps.object(location), o];
      }
      case "end-of-range":
        return gaps.endOfRange(
          { group: entry.groupId, object: entry.objectId },
          gapStatus(entry.status),
        );
      case "end-of-group":
      case "end-of-track": {
        const location = { group: prior!.groupId, object: prior!.objectId };
        if (entry.type === "end-of-group") {
          gaps.endOfGroup(BigInt(prior!.groupId));
        } else {
          gaps.endOfTrack();
        }
        return [{ type: entry.type, location }];
      }
    }
  }

  // Delivers a record, waiting while the readable is full. Returns false if
  // the fetch no longer accepts records.
  private async push(rec: FetchRecord): Promise<boolean> {
    while (this.accepting && (this.controller.desiredSize ?? 0) <= 0) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    if (!this.accepting) {
      return false;
    }
    this.controller.enqueue(rec);
    return true;
  }

  private get accepting(): boolean {
    return this.state !== "ended" && this.readableOpen;
  }

  private end() {
    if (this.state === "ended") {
      return;
    }
    this.state = "ended";
    if (this.readableOpen) {
      this.readableOpen = false;
      this.controller.close();
    }
    this.wake();
    this.resolveDone();
    this.ctx.remove(this);
  }

  private wake() {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) {
      w();
    }
  }
}
