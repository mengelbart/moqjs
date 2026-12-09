// Typed subset of the WebTransport API used by a session. The lib.dom
// declarations leave stream chunk types open, these narrow them to bytes.

export type ReceiveStream = ReadableStream<Uint8Array>;
export type SendStream = WritableStream<Uint8Array>;

export interface BidirectionalStream {
  readonly readable: ReceiveStream;
  readonly writable: SendStream;
}

// WebTransportOptions with application protocol negotiation.
export interface TransportOptions extends WebTransportOptions {
  protocols?: string[];
}

export interface Transport {
  readonly ready: Promise<unknown>;
  // Negotiated application protocol, undefined if the browser lacks support.
  readonly protocol?: string;
  readonly closed: Promise<WebTransportCloseInfo>;
  readonly incomingBidirectionalStreams: ReadableStream<BidirectionalStream>;
  readonly incomingUnidirectionalStreams: ReadableStream<ReceiveStream>;
  readonly datagrams: {
    readonly readable: ReadableStream<Uint8Array>;
    readonly writable: SendStream;
  };
  createBidirectionalStream(): Promise<BidirectionalStream>;
  // Streams with a larger sendOrder are sent first, the default is 0.
  createUnidirectionalStream(options?: {
    sendOrder?: number;
  }): Promise<SendStream>;
  close(closeInfo?: WebTransportCloseInfo): void;
}

// Reason for aborting or cancelling a stream with an application error code.
export function streamError(code?: number): unknown {
  return code !== undefined && typeof WebTransportError === "function"
    ? new WebTransportError("stream cancelled", { streamErrorCode: code })
    : code;
}
