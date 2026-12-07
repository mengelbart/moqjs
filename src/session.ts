import { ControlStream } from "./control_stream";
import { ControlStreamDecoder, ObjectStreamDecoder } from "./decoder";
import { Encoder } from "./encoder";
import {
  FilterType,
  MessageType,
  SubscribeEncoder,
  UnsubscribeEncoder,
} from "./messages";
import { Subscription } from "./subscription";
import type { Message, ObjectMsg } from "./messages";

// Time to wait for SUBSCRIBE_DONE after UNSUBSCRIBE before closing locally
const UNSUBSCRIBE_TIMEOUT_MS = 5000;

function base64ToArrayBuffer(base64: string) {
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes.buffer;
}

export class Session {
  conn: WebTransport;
  controlStream: ControlStream;
  subscriptions: Map<number, Subscription>;
  nextSubscribeId: number = 0;
  // Resolves when the session ends cleanly, rejects on a fatal error
  closed: Promise<void>;
  onerror?: (err: unknown) => void;
  // Called on GOAWAY, the session is closed instead if unset
  ongoaway?: (newSessionURI: string) => void;
  private resolveClosed!: () => void;
  private rejectClosed!: (err: unknown) => void;
  private isClosed = false;

  constructor(conn: WebTransport, cs: ControlStream) {
    this.subscriptions = new Map<number, Subscription>();
    this.closed = new Promise((resolve, reject) => {
      this.resolveClosed = resolve;
      this.rejectClosed = reject;
    });
    this.closed.catch(() => {});

    this.conn = conn;
    this.controlStream = cs;
    cs.onmessage = this.handle.bind(this);

    this.controlStream
      .runReadLoop()
      .then(() => this.close())
      .catch((err) => this.fail(err));
    this.readIncomingUnidirectionalStreams(this.conn).catch((err) =>
      this.fail(err),
    );
  }

  static async connect(url: string, serverCertificateHash?: string) {
    console.log("connecting WebTransport");
    let conn: WebTransport;
    try {
      if (serverCertificateHash !== undefined) {
        const certHashes = [
          {
            algorithm: "sha-256",
            value: base64ToArrayBuffer(serverCertificateHash),
          },
        ];
        console.log("hashes", certHashes);
        console.log("url", url);
        conn = new WebTransport(url, { serverCertificateHashes: certHashes });
      } else {
        console.log("connecting without serverCertificateHashes");
        conn = new WebTransport(url);
      }
    } catch (error) {
      throw new Error(`failed to connect MoQ session: ${String(error)}`, {
        cause: error,
      });
    }
    await conn.ready;
    console.log("WebTransport connection ready");

    const cs = await conn.createBidirectionalStream();
    const decoderStream = new ReadableStream<Message>(
      new ControlStreamDecoder(cs.readable as ReadableStream<Uint8Array>),
    );
    const encoderStream = new WritableStream(
      new Encoder(cs.writable as WritableStream<Uint8Array>),
    );
    const controlStream = new ControlStream(decoderStream, encoderStream);
    await controlStream.handshake();
    console.log("handshake done");
    return new Session(conn, controlStream);
  }

  close() {
    if (this.isClosed) {
      return;
    }
    this.shutdown();
    this.resolveClosed();
  }

  private fail(err: unknown) {
    if (this.isClosed) {
      return;
    }
    this.onerror?.(err);
    this.shutdown();
    this.rejectClosed(err);
  }

  private shutdown() {
    this.isClosed = true;
    for (const s of this.subscriptions.values()) {
      s.close();
    }
    this.subscriptions.clear();
    try {
      this.conn.close();
    } catch {
      // connection already closed
    }
  }

  async readIncomingUnidirectionalStreams(conn: WebTransport) {
    console.log("reading incoming streams");
    const uds = conn.incomingUnidirectionalStreams;
    const reader = uds.getReader() as ReadableStreamDefaultReader<
      ReadableStream<Uint8Array>
    >;
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      this.readIncomingUniStream(value).catch((err) => {
        console.debug("object stream ended with error", err);
      });
    }
  }

  async readIncomingUniStream(stream: ReadableStream<Uint8Array>) {
    const messageStream = new ReadableStream<ObjectMsg>(
      new ObjectStreamDecoder(stream),
    );
    const reader = messageStream.getReader();
    const cancel = async () => {
      await reader.cancel().catch(() => {});
      await stream.cancel().catch(() => {});
    };
    let sub: Subscription | undefined;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        if (!sub) {
          sub = this.subscriptions.get(Number(value.subscribeId));
          if (!sub) {
            console.debug(
              `dropping stream for unknown subscribeId: ${value.subscribeId}`,
            );
            await cancel();
            return;
          }
          sub.streamStarted();
        }
        if (sub.unsubscribed || sub.closed) {
          await cancel();
          return;
        }
        await sub.write(value);
      }
    } finally {
      sub?.streamFinished();
    }
  }

  handle(m: Message) {
    switch (m.type) {
      case MessageType.SubscribeOk:
        this.subscriptions.get(Number(m.subscribeId))?.subscribeOk();
        break;
      case MessageType.SubscribeError: {
        const id = Number(m.subscribeId);
        this.subscriptions
          .get(id)
          ?.subscribeError(`subscribe error ${m.errorCode}: ${m.reasonPhrase}`);
        this.subscriptions.delete(id);
        break;
      }
      case MessageType.SubscribeDone: {
        const id = Number(m.subscribeId);
        this.subscriptions.get(id)?.close();
        this.subscriptions.delete(id);
        break;
      }
      case MessageType.GoAway:
        if (this.ongoaway) {
          this.ongoaway(m.newSessionURI);
        } else {
          this.close();
        }
        break;
    }
  }

  async subscribe(
    namespace: string,
    track: string,
  ): Promise<{ subscribeId: number; readableStream: ReadableStream }> {
    const subId = this.nextSubscribeId++;
    const s = new Subscription(subId);
    this.subscriptions.set(subId, s);
    await this.controlStream.send(
      new SubscribeEncoder({
        type: MessageType.Subscribe,
        subscribeId: subId,
        trackAlias: subId,
        trackNamespace: namespace,
        trackName: track,
        subscriberPriority: 0,
        groupOrder: 1,
        filterType: FilterType.LatestGroup,
        subscribeParameters: [],
      }),
    );
    const readableStream = await s.getReadableStream();
    return {
      subscribeId: subId,
      readableStream,
    };
  }

  async unsubscribe(subscribeId: number) {
    const s = this.subscriptions.get(subscribeId);
    if (s) {
      s.unsubscribed = true;
      setTimeout(() => {
        if (this.subscriptions.get(subscribeId) === s) {
          this.subscriptions.delete(subscribeId);
        }
        s.close();
      }, UNSUBSCRIBE_TIMEOUT_MS);
    }
    await this.controlStream.send(
      new UnsubscribeEncoder({
        type: MessageType.Unsubscribe,
        subscribeId: subscribeId,
      }),
    );
  }
}
