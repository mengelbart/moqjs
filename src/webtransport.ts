// Typed subset of the WebTransport API used by a session. The lib.dom
// declarations leave stream chunk types open, these narrow them to bytes.

export type ReceiveStream = ReadableStream<Uint8Array>;
export type SendStream = WritableStream<Uint8Array>;

export interface BidirectionalStream {
  readonly readable: ReceiveStream;
  readonly writable: SendStream;
}

export interface Transport {
  readonly ready: Promise<unknown>;
  readonly closed: Promise<WebTransportCloseInfo>;
  readonly incomingUnidirectionalStreams: ReadableStream<ReceiveStream>;
  readonly datagrams: { readonly readable: ReadableStream<Uint8Array> };
  createBidirectionalStream(): Promise<BidirectionalStream>;
  close(closeInfo?: WebTransportCloseInfo): void;
}
