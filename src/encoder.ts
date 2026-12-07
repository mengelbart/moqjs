import { encodeVarint } from "./varint";
import type { varint } from "./varint";
import type { MessageEncoder } from "./messages";

// Sink that encodes messages onto a byte stream. Holds one writer for the
// lifetime of the underlying stream.
export class Encoder {
  writer: WritableStreamDefaultWriter<Uint8Array>;

  constructor(stream: WritableStream<Uint8Array>) {
    this.writer = stream.getWriter();
  }

  async write(
    chunk: MessageEncoder,
    _: WritableStreamDefaultController,
  ): Promise<void> {
    await chunk.encode(this);
  }

  async close(): Promise<void> {
    await this.writer.close();
  }

  async abort(reason: unknown): Promise<void> {
    await this.writer.abort(reason);
  }

  async writeVarint(i: varint): Promise<void> {
    await this.writer.write(encodeVarint(i));
  }

  async writeBytes(data: Uint8Array): Promise<void> {
    await this.writer.write(data);
  }

  async writeString(s: string): Promise<void> {
    const data = new TextEncoder().encode(s);
    await this.writeVarint(data.byteLength);
    await this.writeBytes(data);
  }
}
