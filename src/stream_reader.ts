import { Reader, TruncatedError } from "./wire/buffer";
import { streamError } from "./webtransport";

// Buffered reader that holds one reader for the lifetime of a byte stream.
export class StreamReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = new Uint8Array(0);
  private start = 0;
  private end = 0;
  private done = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  get buffered(): number {
    return this.end - this.start;
  }

  // Reads one chunk into the buffer, returns false at the end of the stream.
  private async fill(): Promise<boolean> {
    if (this.done) {
      return false;
    }
    const { value, done } = await this.reader.read();
    if (done) {
      this.done = true;
      return false;
    }
    this.append(value);
    return true;
  }

  private append(chunk: Uint8Array) {
    if (this.start === this.end) {
      this.start = this.end = 0;
    }
    const size = this.buffered + chunk.byteLength;
    if (this.end + chunk.byteLength > this.buf.byteLength) {
      if (size <= this.buf.byteLength) {
        this.buf.copyWithin(0, this.start, this.end);
      } else {
        const next = new Uint8Array(Math.max(size, this.buf.byteLength * 2));
        next.set(this.buf.subarray(this.start, this.end));
        this.buf = next;
      }
      this.end = this.buffered;
      this.start = 0;
    }
    this.buf.set(chunk, this.end);
    this.end += chunk.byteLength;
  }

  // Ensures at least n bytes are buffered, throws TruncatedError on EOF.
  async need(n: number): Promise<void> {
    while (this.buffered < n) {
      if (!(await this.fill())) {
        throw new TruncatedError(n);
      }
    }
  }

  // True only if the stream ended cleanly with no buffered bytes left.
  async atEof(): Promise<boolean> {
    while (this.buffered === 0) {
      if (!(await this.fill())) {
        return true;
      }
    }
    return false;
  }

  // Runs a synchronous parser on the buffered bytes and consumes what it read.
  // The parser is retried with more data while it throws TruncatedError.
  async read<T>(parse: (r: Reader) => T): Promise<T> {
    for (;;) {
      const r = new Reader(this.buf.subarray(this.start, this.end));
      try {
        const v = parse(r);
        this.start += r.offset;
        return v;
      } catch (e) {
        if (!(e instanceof TruncatedError)) {
          throw e;
        }
        await this.need(Math.max(e.needed, this.buffered + 1));
      }
    }
  }

  // Reads and drops everything until the end of the stream.
  async discardToEnd(): Promise<void> {
    do {
      this.start = this.end;
    } while (await this.fill());
  }

  async cancel(code?: number): Promise<void> {
    this.done = true;
    this.start = this.end;
    await this.reader.cancel(streamError(code));
  }
}
