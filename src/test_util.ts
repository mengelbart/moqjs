import { BufferWriter } from "./buffer";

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
