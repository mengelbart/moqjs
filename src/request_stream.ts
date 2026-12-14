import { abortable, abortReason } from "./abort";
import type { SessionClosedError } from "./errors";
import { StreamReader } from "./stream_reader";
import { streamError } from "./webtransport";
import type { BidirectionalStream, Transport } from "./webtransport";
import {
  DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  readControlMessageFrame,
} from "./wire/framing";
import type { ControlMessageFrame } from "./wire/framing";
import { StreamErrorCode } from "./wire/request";

// A bidirectional request stream carrying framed control messages (§6.4.2).
export class RequestStream {
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private reader: StreamReader;
  private maxSize: number;
  private closed = false;

  static async open(
    conn: Transport,
    closeError: () => SessionClosedError | undefined,
    signal?: AbortSignal,
  ): Promise<RequestStream> {
    let stream: BidirectionalStream;
    try {
      stream = await abortable(
        conn.createBidirectionalStream(),
        signal,
        (late) => {
          const reason = streamError(StreamErrorCode.Cancelled);
          late.writable.abort(reason).catch(() => {});
          late.readable.cancel(reason).catch(() => {});
        },
      );
    } catch (err) {
      throw closeError() ?? err;
    }
    return new RequestStream(stream);
  }

  constructor(
    stream: BidirectionalStream,
    maxSize = DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  ) {
    this.writer = stream.writable.getWriter();
    this.reader = new StreamReader(stream.readable);
    this.maxSize = maxSize;
  }

  // Check again after awaiting open, before handing the stream to a request.
  checkOpen(closeError?: SessionClosedError, signal?: AbortSignal): void {
    if (closeError) {
      this.cancel(StreamErrorCode.SessionClosed);
      throw closeError;
    }
    if (signal?.aborted) {
      this.cancel(StreamErrorCode.Cancelled);
      throw abortReason(signal);
    }
  }

  // True once the stream was cancelled locally.
  get cancelled(): boolean {
    return this.closed;
  }

  // Rejects when the peer sends STOP_SENDING or the stream fails.
  get writeClosed(): Promise<undefined> {
    return this.writer.closed;
  }

  write(bytes: Uint8Array): Promise<void> {
    return this.writer.write(bytes);
  }

  // Returns null when the peer sends FIN at a message boundary. Throws
  // TruncatedError on a FIN inside a message.
  async read(): Promise<ControlMessageFrame | null> {
    if (await this.reader.atEof()) {
      return null;
    }
    return this.reader.read((r) => readControlMessageFrame(r, this.maxSize));
  }

  // Sends FIN.
  async finish(): Promise<void> {
    await this.writer.close().catch(() => {});
  }

  // Reads and drops the rest of the peer's messages.
  async discard(): Promise<void> {
    await this.reader.discardToEnd().catch(() => {});
  }

  // Cancels the request with RESET_STREAM and STOP_SENDING (§6.4.2.3).
  cancel(code: number) {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.writer.abort(streamError(code)).catch(() => {});
    this.reader.cancel(code).catch(() => {});
  }
}
