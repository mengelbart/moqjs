import { BufferWriter } from "./buffer";
import { FilterType } from "./control_messages";
import type { ControlMessage } from "./control_messages";
import { CURRENT_SUPPORTED_DRAFT, MessageType } from "./message_type";

// Deterministic PRNG (mulberry32) returning values in [0, 1).
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Splits data into chunks of 1 byte.
export function byteChunks(data: Uint8Array): Uint8Array[] {
  return Array.from(data, (_, i) => data.slice(i, i + 1));
}

// Splits data at random positions, empty chunks included.
export function randomChunks(
  data: Uint8Array,
  rand: () => number,
): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let i = 0;
  while (i < data.byteLength) {
    const n = Math.floor(rand() * 8);
    chunks.push(data.slice(i, i + n));
    i += n;
  }
  return chunks;
}

// Returns a stream that delivers the given chunks and then closes.
export function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const c = chunks[i++];
      if (c === undefined) {
        controller.close();
      } else {
        controller.enqueue(c);
      }
    },
  });
}

export function encode(f: (w: BufferWriter) => void): Uint8Array {
  const w = new BufferWriter();
  f(w);
  return w.finish().slice();
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

export const params = [
  { type: 0, value: new Uint8Array([0x2]) },
  { type: 2n ** 62n - 1n, value: new Uint8Array(300).fill(7) },
];

// Every control message a client accepts, with optional fields covered.
export const controlMessages: ControlMessage[] = [
  {
    type: MessageType.Subscribe,
    subscribeId: 1,
    trackAlias: 2,
    trackNamespace: "ns",
    trackName: "track",
    subscriberPriority: 3,
    groupOrder: 1,
    filterType: FilterType.LatestGroup,
    startGroup: undefined,
    startObject: undefined,
    endGroup: undefined,
    endObject: undefined,
    subscribeParameters: [],
  },
  {
    type: MessageType.Subscribe,
    subscribeId: 2n ** 60n,
    trackAlias: 70000,
    trackNamespace: "näme/späce",
    trackName: "",
    subscriberPriority: 255,
    groupOrder: 2,
    filterType: FilterType.AbsoluteStart,
    startGroup: 10,
    startObject: 20,
    endGroup: undefined,
    endObject: undefined,
    subscribeParameters: params,
  },
  {
    type: MessageType.Subscribe,
    subscribeId: 3,
    trackAlias: 4,
    trackNamespace: "a",
    trackName: "b",
    subscriberPriority: 0,
    groupOrder: 0,
    filterType: FilterType.AbsoluteRange,
    startGroup: 1,
    startObject: 2,
    endGroup: 3,
    endObject: 4,
    subscribeParameters: [],
  },
  {
    type: MessageType.SubscribeUpdate,
    subscribeId: 5,
    startGroup: 1,
    startObject: 2,
    endGroup: 16384,
    endObject: 2 ** 30,
    subscriberPriority: 9,
    subscribeParameters: params,
  },
  {
    type: MessageType.SubscribeOk,
    subscribeId: 1,
    expires: 0,
    groupOrder: 1,
    contentExists: false,
    finalGroup: undefined,
    finalObject: undefined,
  },
  {
    type: MessageType.SubscribeOk,
    subscribeId: 1,
    expires: 1000,
    groupOrder: 2,
    contentExists: true,
    finalGroup: 12,
    finalObject: 34,
  },
  {
    type: MessageType.SubscribeError,
    subscribeId: 1,
    errorCode: 404,
    reasonPhrase: "not found",
    trackAlias: 1,
  },
  { type: MessageType.Unsubscribe, subscribeId: 77 },
  {
    type: MessageType.SubscribeDone,
    subscribeId: 1,
    statusCode: 0,
    reasonPhrase: "",
    contentExists: false,
    finalGroup: undefined,
    finalObject: undefined,
  },
  {
    type: MessageType.SubscribeDone,
    subscribeId: 1,
    statusCode: 3,
    reasonPhrase: "done",
    contentExists: true,
    finalGroup: 5,
    finalObject: 6,
  },
  { type: MessageType.Announce, trackNamespace: "ns", parameters: params },
  { type: MessageType.AnnounceOk, trackNamespace: "ns" },
  {
    type: MessageType.AnnounceError,
    trackNamespace: "ns",
    errorCode: 1,
    reasonPhrase: "nope",
  },
  { type: MessageType.Unannounce, trackNamespace: "ns" },
  { type: MessageType.AnnounceCancel, trackNamespace: "ns" },
  { type: MessageType.GoAway, newSessionURI: "https://example.com/moq" },
  {
    type: MessageType.ServerSetup,
    selectedVersion: CURRENT_SUPPORTED_DRAFT,
    parameters: params,
  },
];
