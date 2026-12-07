// Splits data into chunks of 1 byte.
export function byteChunks(data: Uint8Array): Uint8Array[] {
  return Array.from(data, (_, i) => data.slice(i, i + 1));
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
