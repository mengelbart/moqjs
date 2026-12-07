import type { Message, ObjectMsg } from "./messages";
import type { varint } from "./varint";

export class Subscription {
  id: varint;
  promise: Promise<ReadableStream>;
  resolve!: (
    value: ReadableStream<any> | PromiseLike<ReadableStream<any>>,
  ) => void;
  reject!: (reason?: any) => void;
  subscription: TransformStream<Message, Uint8Array>;
  writer: WritableStreamDefaultWriter<Message>;
  // Set by unsubscribe(), objects received afterwards are discarded
  unsubscribed = false;
  closed = false;
  private closing = false;
  private activeStreams = 0;

  constructor(id: varint) {
    this.id = id;
    this.promise = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    // Avoid an unhandled rejection if nobody awaits the promise
    this.promise.catch(() => {});
    this.subscription = new TransformStream({
      transform: (
        chunk: ObjectMsg,
        controller: TransformStreamDefaultController<Uint8Array>,
      ) => {
        controller.enqueue(chunk.objectPayload);
      },
    });
    this.writer = this.subscription.writable.getWriter();
  }

  subscribeOk() {
    this.resolve(this.subscription.readable);
  }

  subscribeError(reason: string) {
    this.reject(new Error(reason));
    this.closed = true;
    this.writer.abort(reason).catch(() => {});
  }

  getReadableStream(): Promise<ReadableStream> {
    return this.promise;
  }

  streamStarted() {
    this.activeStreams++;
  }

  streamFinished() {
    this.activeStreams--;
    if (this.closing && this.activeStreams <= 0) {
      this.finalize();
    }
  }

  async write(o: ObjectMsg) {
    if (this.closed || this.unsubscribed) {
      return;
    }
    await this.writer.write(o);
  }

  // Closes the readable once all in-flight streams have finished, or
  // immediately if unsubscribed.
  close() {
    this.closing = true;
    if (this.unsubscribed || this.activeStreams <= 0) {
      this.finalize();
    }
  }

  private finalize() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.reject(new Error("subscription closed"));
    this.writer.close().catch(() => {});
  }
}
