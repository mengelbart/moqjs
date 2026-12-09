import { streamError } from "./webtransport";
import type { SendStream } from "./webtransport";
import { Writer } from "./wire/buffer";
import { writeSubgroupHeader, writeSubgroupObject } from "./wire/objects";
import type { SubgroupHeader, WireObject } from "./wire/objects";
import { StreamErrorCode } from "./wire/request";
import type { varint } from "./wire/vi64";

const PRIORITY_SHIFT = 2 ** 36;
const GROUP_BITS = 31n;
const GROUP_SHIFT = 2 ** 5;
const MAX_SUBGROUP_KEY = 31;
const SEND_ORDER_OFFSET = 2 ** 52;

// WebTransport send order of a subgroup stream (§5.1.2). Larger values are
// sent first, all values are below the default 0 of control and request
// streams. Group IDs are compared modulo 2^31, Subgroup IDs above 31 tie.
export function subgroupSendOrder(
  subscriberPriority: number,
  publisherPriority: number,
  descending: boolean,
  groupId: varint,
  subgroupId: varint,
): number {
  const group = Number(BigInt.asUintN(Number(GROUP_BITS), BigInt(groupId)));
  const groupKey = descending ? group : 2 ** Number(GROUP_BITS) - 1 - group;
  const subgroupKey =
    MAX_SUBGROUP_KEY - Math.min(Number(subgroupId), MAX_SUBGROUP_KEY);
  const priority = (255 - subscriberPriority) * 256 + (255 - publisherPriority);
  return (
    priority * PRIORITY_SHIFT +
    groupKey * GROUP_SHIFT +
    subgroupKey -
    SEND_ORDER_OFFSET
  );
}

export interface SubgroupSenderOptions {
  header: SubgroupHeader;
  sendOrder: number;
  // Delivery timeouts in milliseconds, 0 for none (§5.2).
  objectTimeout: number;
  subgroupTimeout: number;
  openStream(sendOrder: number): Promise<SendStream>;
  // Called when the stream ends early other than by reset(): on STOP_SENDING,
  // a delivery timeout or a failure to open it.
  onAbandoned(): void;
}

interface QueuedObject {
  object: WireObject;
  // Date.now() when the application provided the object.
  time: number;
}

// Sends the objects of one subgroup for one subscription on its own
// unidirectional stream (§11.3). Objects are handed to the transport one at
// a time, so expired objects are dropped before they are buffered.
export class SubgroupSender {
  // Resolves once the stream was closed with FIN or reset.
  readonly settled: Promise<void>;
  private options: SubgroupSenderOptions;
  private queue: QueuedObject[] = [];
  private finished = false;
  private resetCode?: number;
  private committed = false;
  private stream?: SendStream;
  private writer?: WritableStreamDefaultWriter<Uint8Array>;
  private wake?: () => void;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(options: SubgroupSenderOptions) {
    this.options = options;
    this.settled = this.run().catch(() =>
      this.reset(StreamErrorCode.InternalError),
    );
  }

  get sendOrder(): number {
    return this.options.sendOrder;
  }

  set sendOrder(v: number) {
    this.options.sendOrder = v;
    const s = this.stream as { sendOrder?: number | null } | undefined;
    if (s && "sendOrder" in s) {
      s.sendOrder = v;
    }
  }

  push(object: WireObject, time: number) {
    if (this.finished || this.resetCode !== undefined) {
      return;
    }
    this.queue.push({ object, time });
    this.notify();
  }

  // Closes the stream with FIN after the queued objects and starts the
  // subgroup delivery timeout.
  finish() {
    if (this.finished || this.resetCode !== undefined) {
      return;
    }
    this.finished = true;
    const timeout = this.options.subgroupTimeout;
    if (timeout > 0) {
      this.timer = setTimeout(() => {
        if (!this.committed) {
          this.abandon(StreamErrorCode.DeliveryTimeout);
        }
      }, timeout);
    }
    this.notify();
  }

  // Resets the stream unless it was already closed.
  reset(code: number) {
    if (this.committed || this.resetCode !== undefined) {
      return;
    }
    this.resetCode = code;
    this.queue = [];
    clearTimeout(this.timer);
    const reason = streamError(code);
    if (this.writer) {
      this.writer.abort(reason).catch(() => {});
    } else if (this.stream) {
      this.stream.abort(reason).catch(() => {});
    }
    this.notify();
  }

  private abandon(code: number) {
    if (this.resetCode !== undefined || this.committed) {
      return;
    }
    this.reset(code);
    this.options.onAbandoned();
  }

  private notify() {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  private async run() {
    try {
      this.stream = await this.options.openStream(this.options.sendOrder);
    } catch {
      this.resetCode ??= StreamErrorCode.InternalError;
      this.options.onAbandoned();
      return;
    }
    if (this.resetCode !== undefined) {
      await this.stream.abort(streamError(this.resetCode)).catch(() => {});
      return;
    }
    const writer = this.stream.getWriter();
    this.writer = writer;
    writer.closed.catch(() => {
      if (this.resetCode === undefined && !this.committed) {
        this.resetCode = StreamErrorCode.Cancelled;
        this.queue = [];
        clearTimeout(this.timer);
        this.notify();
        this.options.onAbandoned();
      }
    });
    let prevObjectId: varint | undefined;
    for (;;) {
      while (
        this.queue.length === 0 &&
        !this.finished &&
        this.resetCode === undefined
      ) {
        await new Promise<void>((resolve) => (this.wake = resolve));
      }
      if (this.resetCode !== undefined) {
        return;
      }
      const next = this.queue.shift();
      if (!next) {
        try {
          await writer.close();
          this.committed = true;
        } catch {
          // reset or STOP_SENDING
        }
        clearTimeout(this.timer);
        return;
      }
      try {
        await writer.ready;
      } catch {
        return;
      }
      if (this.resetCode !== undefined) {
        return;
      }
      const timeout = this.options.objectTimeout;
      if (timeout > 0 && Date.now() - next.time > timeout) {
        this.abandon(StreamErrorCode.DeliveryTimeout);
        return;
      }
      const w = new Writer();
      if (prevObjectId === undefined) {
        writeSubgroupHeader(w, this.options.header);
      }
      writeSubgroupObject(
        w,
        next.object,
        this.options.header.hasProperties,
        prevObjectId,
      );
      prevObjectId = next.object.objectId;
      writer.write(w.finish().slice()).catch(() => {});
    }
  }
}
