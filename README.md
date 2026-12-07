# moq-js

TypeScript client for Media over QUIC Transport (MoQT) over WebTransport.

- Targets [draft-ietf-moq-transport-23](https://datatracker.ietf.org/doc/html/draft-ietf-moq-transport-23).
  The migration from draft-05 is in progress: session setup, the control
  streams and GOAWAY follow draft-23. SUBSCRIBE and object delivery are not
  implemented yet, `session.subscribe()` rejects until they are. The
  subscription API below describes the draft-05 behavior.
- Subscriber only: the library subscribes to tracks and receives objects. It
  does not announce or publish tracks.
- Objects are received on unidirectional streams (`OBJECT_STREAM`,
  `STREAM_HEADER_TRACK`, `STREAM_HEADER_GROUP`) and as `OBJECT_DATAGRAM`s.

## Requirements

A runtime with the [WebTransport API](https://developer.mozilla.org/docs/Web/API/WebTransport),
for example a recent Chromium based browser or Firefox. WebTransport is only
available in secure contexts (HTTPS or `localhost`).

The client offers `moqt-23` through the `protocols` option of the
`WebTransport` constructor (`WT-Available-Protocols`). If the server selects a
different protocol, `connect` fails. If the runtime does not support the
option or the server selects none, the session logs a warning and continues
with draft-23 SETUP.

## Install

```sh
npm install @mengelbart/moqjs
```

## Usage

```ts
import {
  GroupOrder,
  ObjectStatus,
  Session,
  SubscribeError,
} from "@mengelbart/moqjs";

const session = await Session.connect("https://relay.example.com/moq", {
  logger: console,
  ongoaway: (newSessionUri, timeout) => {
    // Connect to newSessionUri (empty means the current URI) within timeout
    // milliseconds (0 means none given) and resubscribe.
  },
});

try {
  const sub = await session.subscribe("live/channel", "video", {
    priority: 0,
    groupOrder: GroupOrder.Ascending,
    filter: { type: "latest-group" },
  });

  const reader = sub.readable.getReader();
  for (;;) {
    const { done, value: object } = await reader.read();
    if (done) {
      break;
    }
    if (object.status === ObjectStatus.Normal) {
      console.log(object.groupId, object.objectId, object.payload.byteLength);
    }
  }
  // The readable ends after SUBSCRIBE_DONE or unsubscribe().
  console.log("subscription done", await sub.done);
} catch (err) {
  if (err instanceof SubscribeError) {
    console.error("subscribe rejected", err.code, err.reason);
  }
}

session.close();
await session.closed;
```

### API overview

- `Session.connect(url, options?)` connects and exchanges SETUP messages.
  Options: `serverCertificateHashes`, `logger`, `signal`, `ongoaway` and
  `implementation` (the `MOQT_IMPLEMENTATION` setup option, default `moqjs`,
  empty to omit it).
- `session.peerSetup` holds the setup options the server sent, such as its
  `implementation` and `maxControlMessageSize`.
- `ongoaway(newSessionUri, timeout)` is called on GOAWAY. Without it the
  session closes. `subscribe` rejects after a GOAWAY.
- `session.subscribe(trackNamespace, trackName, options?)` resolves with a
  `Subscription` after `SUBSCRIBE_OK` and rejects with a `SubscribeError` on
  `SUBSCRIBE_ERROR`. Options: `priority` (default `0`), `groupOrder` (default
  `GroupOrder.Ascending`), `filter` (default `{ type: "latest-group" }`, also
  `latest-object`, `absolute-start` and `absolute-range` with start and end
  group and object) and `signal`.
- `Subscription.readable` is a `ReadableStream<MoqObject>`. Each object has
  `groupId`, `objectId`, `status`, `publisherPriority` and `payload`.
  Cancelling the readable unsubscribes.
- `Subscription.unsubscribe()` sends `UNSUBSCRIBE`, closes the readable and
  resolves once the subscription has ended.
- `Subscription.done` resolves with the status code and reason of
  `SUBSCRIBE_DONE` and rejects with a `SessionClosedError` if the session ends
  first.
- `session.close(code?, reason?)` closes the session. `session.closed`
  resolves when the session closes cleanly and rejects with a
  `SessionClosedError` if it fails.
- Aborting the `signal` passed to `connect` closes the session, aborting the
  `signal` passed to `subscribe` unsubscribes.
- Logging is disabled unless a `logger` with `debug`, `info`, `warn` and
  `error` methods is passed. Strings received from the peer are escaped and
  truncated before they are logged.

### Local development with self-signed certificates

Browsers accept a self-signed server certificate without a trusted CA if its
SHA-256 hash is passed in `serverCertificateHashes`, as a base64 string or as
raw bytes:

```ts
const session = await Session.connect("https://localhost:8080/moq", {
  serverCertificateHashes: ["<base64 encoded SHA-256 of the DER certificate>"],
});
```

The certificate must use an ECDSA key (for example P-256) and be valid for at
most 14 days. The hash can be computed with:

```sh
openssl x509 -in cert.pem -outform der | openssl dgst -sha256 -binary | base64
```

## Development

```sh
npm ci
npm test              # run the tests with vitest
npm run typecheck     # type check with tsc
npm run lint          # lint with eslint
npm run format        # format with prettier
npm run format:check  # check formatting
npm run build         # build ESM, CJS and type declarations to dist/
```
