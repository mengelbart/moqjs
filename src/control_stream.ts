import { BufferWriter } from "./buffer";
import { ProtocolError } from "./errors";
import { decodeControlMessage, encodeControlMessage } from "./control_messages";
import type { ControlMessage } from "./control_messages";
import { CURRENT_SUPPORTED_DRAFT, MessageType } from "./message_type";
import { StreamReader } from "./stream_reader";

export class ControlStream {
  private reader: StreamReader;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  onmessage?: (m: ControlMessage) => void;
  // Called once when the read loop ends because of an error.
  onerror?: (e: unknown) => void;
  // Called once when the read loop ends because the peer closed the stream.
  onclose?: () => void;

  constructor(r: ReadableStream<Uint8Array>, w: WritableStream<Uint8Array>) {
    this.reader = new StreamReader(r);
    this.writer = w.getWriter();
  }

  async handshake() {
    await this.send({
      type: MessageType.ClientSetup,
      versions: [CURRENT_SUPPORTED_DRAFT],
      parameters: [{ type: 0, value: new Uint8Array([0x2]) }],
    });

    const m = await this.read();
    if (!m) {
      throw new ProtocolError("control stream closed");
    }
    if (m.type != MessageType.ServerSetup) {
      throw new ProtocolError("invalid first message on control stream");
    }
    if (BigInt(m.selectedVersion) !== BigInt(CURRENT_SUPPORTED_DRAFT)) {
      throw new ProtocolError(
        `server selected unsupported version 0x${m.selectedVersion.toString(16)}, expected 0x${CURRENT_SUPPORTED_DRAFT.toString(16)}`,
      );
    }
  }

  // Returns null when the peer closes the stream at a message boundary.
  async read(): Promise<ControlMessage | null> {
    if (await this.reader.atEof()) {
      return null;
    }
    return this.reader.read(decodeControlMessage);
  }

  // Resolves when the peer closes the stream and rejects on read or handler
  // errors. onclose or onerror is called before the promise settles.
  async runReadLoop(): Promise<void> {
    try {
      for (;;) {
        const m = await this.read();
        if (!m) {
          break;
        }
        this.onmessage?.(m);
      }
    } catch (e) {
      this.onerror?.(e);
      throw e;
    }
    this.onclose?.();
  }

  async send(m: ControlMessage) {
    const w = new BufferWriter();
    encodeControlMessage(w, m);
    await this.writer.write(w.finish());
  }
}
