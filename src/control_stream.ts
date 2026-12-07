import {
  CURRENT_SUPPORTED_DRAFT,
  ClientSetupEncoder,
  MessageType,
  ParameterEncoder,
} from "./messages";
import type { Message, MessageEncoder } from "./messages";

export class ControlStream {
  reader: ReadableStream<Message>;
  writer: WritableStreamDefaultWriter<MessageEncoder>;
  onmessage?: (m: Message) => void;
  // Called once when the read loop ends because of an error.
  onerror?: (e: unknown) => void;
  // Called once when the read loop ends because the peer closed the stream.
  onclose?: () => void;

  constructor(r: ReadableStream<Message>, w: WritableStream<MessageEncoder>) {
    this.reader = r;
    this.writer = w.getWriter();
  }

  async handshake() {
    await this.send(
      new ClientSetupEncoder({
        type: MessageType.ClientSetup,
        versions: [CURRENT_SUPPORTED_DRAFT],
        parameters: [
          new ParameterEncoder({ type: 0, value: new Uint8Array([0x2]) }),
        ],
      }),
    );

    const reader = this.reader.getReader();
    try {
      const { value, done } = await reader.read();
      if (done) {
        throw new Error("control stream closed");
      }
      if (value.type != MessageType.ServerSetup) {
        throw new Error("invalid first message on control stream");
      }
      if (BigInt(value.selectedVersion) !== BigInt(CURRENT_SUPPORTED_DRAFT)) {
        throw new Error(
          `server selected unsupported version 0x${value.selectedVersion.toString(16)}, expected 0x${CURRENT_SUPPORTED_DRAFT.toString(16)}`,
        );
      }
    } finally {
      reader.releaseLock();
    }
  }

  // Resolves when the peer closes the stream and rejects on read or handler
  // errors. onclose or onerror is called before the promise settles.
  async runReadLoop(): Promise<void> {
    const reader = this.reader.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        this.onmessage?.(value);
      }
    } catch (e) {
      reader.releaseLock();
      this.onerror?.(e);
      throw e;
    }
    reader.releaseLock();
    this.onclose?.();
  }

  async send(m: MessageEncoder) {
    await this.writer.write(m);
  }
}
