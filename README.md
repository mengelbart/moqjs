# moq-js

TypeScript client for Media over QUIC Transport (MoQT) over WebTransport.

- Targets [draft-ietf-moq-transport-23](https://datatracker.ietf.org/doc/html/draft-ietf-moq-transport-23).
  Session setup, the control streams, GOAWAY, SUBSCRIBE, FETCH and
  TRACK_STATUS on request streams, subgroup streams, object datagrams, fetch
  streams and subscription fill streams follow draft-23.
- Subscriber and publisher: the library subscribes to tracks and receives
  objects, and publishes tracks with `SUBSCRIBE`, `PUBLISH` and
  `PUBLISH_NAMESPACE`.
- Requests the server initiates other than `SUBSCRIBE` and `PUBLISH` (for
  example `PUBLISH_NAMESPACE`) are rejected with `REQUEST_ERROR`
  `NOT_SUPPORTED`.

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
  RequestErrorCode,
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
  const sub = await session.subscribe(["live", "channel"], "video", {
    priority: 0,
    groupOrder: GroupOrder.Ascending,
    filter: { type: "latest-group" },
  });
  console.log("track alias", sub.trackAlias, "largest", sub.largestObject);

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
  // The readable ends after PUBLISH_DONE or unsubscribe().
  console.log("subscription done", await sub.done);
} catch (err) {
  if (err instanceof SubscribeError) {
    console.error("subscribe rejected", err.code, err.reason);
    if (err.code === RequestErrorCode.Redirect) {
      console.log("retry at", err.redirect);
    }
  }
}

session.close();
await session.closed;
```

### API overview

- `Session.connect(url, options?)` connects and exchanges SETUP messages.
  Options: `serverCertificateHashes`, `logger`, `signal`, `ongoaway`,
  `implementation` (the `MOQT_IMPLEMENTATION` setup option, default `moqjs`,
  empty to omit it) and `grease` (adds random greased setup options, off by
  default).
- `session.peerSetup` holds the `SetupOptions` the server sent, such as its
  `implementation` and `maxControlMessageSize`.
- `ongoaway(newSessionUri, timeout)` is called on GOAWAY. Without it the
  session closes. `subscribe` and `trackStatus` reject after a GOAWAY.
- `session.subscribe(trackNamespace, trackName, options?)` opens a request
  stream, sends `SUBSCRIBE`, resolves with a `Subscription` after
  `SUBSCRIBE_OK` and rejects with a `SubscribeError` on `REQUEST_ERROR`. The
  namespace is a tuple of fields, fields and name are strings (encoded as
  UTF-8) or bytes. Options, all optional:
  - `priority`: subscriber priority 0 to 255, the publisher uses 128 if unset.
  - `groupOrder`: `GroupOrder.Ascending` or `Descending`, default
    `GroupOrder.Publisher`.
  - `filter`: `next-object`, `latest-group`, `relative-start` (`startGroup`),
    `absolute-start` (`startGroup`, `startObject`), `absolute-start-group-end`
    (adds `endGroup`) or `absolute-range` (adds `endGroup`, `endObject`).
    Without a filter the publisher sends all objects.
  - `paused`: starts the subscription paused.
  - `fill`: requests past objects on a fill fetch stream. Options, all
    optional: `filter` (defaults to the subscription's filter), `priority`,
    `groupOrder` and `fillTimeout`. The fill fetch is exposed as
    `Subscription.fill` and is cancelled on unsubscribe.
  - `signal`: aborting rejects a pending subscribe or unsubscribes.
  - `ongoaway(newSessionUri, timeout)`: called on `GOAWAY` on the request
    stream.
- `SubscribeError` carries `code` (see `RequestErrorCode`), `retryInterval`,
  `reason`, `redirect` for `REDIRECT` and `unsupportedProperties` for
  `UNSUPPORTED_EXTENSION`.
- `Subscription` exposes `trackAlias`, `expires`, `largestObject` and
  `trackProperties` from `SUBSCRIBE_OK`. `largestObject` is updated by
  `PUBLISH_STATE_NOTIFY`.
- `Subscription.update(options?)` sends `REQUEST_UPDATE` on the request stream
  and resolves on `REQUEST_OK`, which updates `expires` and `largestObject`
  if present. Options, omitted ones stay unchanged: `paused` pauses or
  resumes delivery, `priority` sets the subscriber priority, `filter`
  replaces the filter and `null` removes it. An update without options asks
  the publisher to extend `expires`. Updates wait while the server's
  `MAX_REQUEST_UPDATES` are outstanding. On `REQUEST_ERROR` all outstanding
  updates reject with a `RequestUpdateError` carrying `code`,
  `retryInterval` and `reason`, and the publisher ends the subscription.
- `Subscription.readable` is a `ReadableStream<MoqObject>`. Each object has
  `groupId`, `subgroupId` (absent for datagrams), `objectId`, `status`
  (`normal`, `end-of-group` or `end-of-track`), `publisherPriority`,
  `properties` and `payload`. Cancelling the readable unsubscribes.
- Data streams whose Track Alias is not known yet wait up to 1 second for
  `SUBSCRIBE_OK`, datagrams with an unknown alias are dropped. Datagrams are
  also dropped while the readable is full.
- `Subscription.unsubscribe()` cancels the request stream (`RESET_STREAM` and
  `STOP_SENDING`), closes the readable and resolves once the subscription has
  ended.
- `Subscription.done` resolves with the `statusCode` (see `PublishDoneCode`),
  `streamCount` and `reason` of `PUBLISH_DONE`, or with only a `reason` if
  `unsubscribe()` was called before `PUBLISH_DONE`. After `PUBLISH_DONE` it
  waits up to 5 seconds for late data streams. It rejects if the publisher resets the request stream or the
  session ends first.
- `session.fetch(trackNamespace, trackName, options?)` sends `FETCH` on a new
  request stream, resolves with a `Fetch` after `FETCH_OK` and rejects with a
  `FetchError` (same fields as `SubscribeError`) on `REQUEST_ERROR`. Options,
  all optional:
  - `start`: first location of the range, defaults to `{ group: 0, object: 0 }`.
  - `end`: last location (`{ group, object? }`), the whole group if `object`
    is unset, defaults to the largest object.
  - `priority`: subscriber priority 0 to 255, the publisher uses 128 if unset.
  - `groupOrder`: `GroupOrder.Ascending` or `Descending`, default
    `GroupOrder.Ascending`.
  - `fillTimeout`: milliseconds a relay waits for unavailable objects.
  - `signal`: aborting rejects a pending fetch or cancels an active one.
  - `ongoaway(newSessionUri, timeout)`: called on `GOAWAY` on the request
    stream.
- `Fetch` exposes `trackNamespace`, `trackName`, `expires`, `largestObject`
  and `trackProperties`. It is a `ReadableStream` of records (`Fetch.readable`)
  and an async iterable of the same records, in stream order. A record is an
  object, a gap (`GapStatus.DoesNotExist`, `Unknown`, `TimedOut` or `Gone`)
  or an `end-of-group` or `end-of-track` marker. Cancelling the readable or
  leaving iteration early cancels the fetch, `Fetch.cancel()` does the same
  and resolves once `Fetch.done` settles.
- `session.trackStatus(trackNamespace, trackName, options?)` sends
  `TRACK_STATUS` on a new request stream and resolves with a `TrackStatus`
  holding `largestObject` (absent if the track has no objects), `expires` and
  `trackProperties` from the `REQUEST_OK`. It rejects with a `TrackStatusError`,
  which has the fields of `SubscribeError`, on `REQUEST_ERROR`. Options:
  `includeProperties` (the `INCLUDE_PROPERTIES` parameter, default true) and
  `signal`, which rejects a pending request and cancels its stream.
- `session.close(code?, reason?)` closes the session, `code` defaults to
  `SessionErrorCode.NoError`. `session.closed` resolves with the close `code`
  and `reason` when either side closes the session, and rejects with a
  `SessionClosedError` if it fails locally (for example on a protocol
  violation by the peer) or the transport is lost. Open subscriptions and
  fetches fail with a `SessionClosedError` in both cases.
- Protocol violations by the peer are `ProtocolError`s. A `WireError` is a
  `ProtocolError` that carries the `SessionErrorCode` the session closes
  with.
- Aborting the `signal` passed to `connect` closes the session, aborting the
  `signal` passed to `subscribe` unsubscribes, aborting the `signal` passed to
  `fetch` cancels the fetch.
- Logging is disabled unless a `logger` with `debug`, `info`, `warn` and
  `error` methods is passed. Strings received from the peer are escaped and
  truncated before they are logged.

### Publishing

```ts
const track = session.createTrack(["live", "channel"], "video", {
  publisherPriority: 64,
  subgroupDeliveryTimeout: 2000,
});
const ns = await session.publishNamespace(["live", "channel"]);
// Optionally push the track to the relay instead of waiting for SUBSCRIBE.
const publication = await track.publish();

const group = track.openSubgroup(0, { endOfGroup: true });
group.write({ objectId: 0, payload: keyframe });
group.write({ objectId: 1, payload: delta });
group.close();
track.sendDatagram({ groupId: 1, objectId: 0, payload: audio });

await track.close(); // PUBLISH_DONE to established subscribers
ns.withdraw();
```

- `session.createTrack(trackNamespace, trackName, options?)` creates a track.
  `SUBSCRIBE` requests for it are answered with `SUBSCRIBE_OK`, others with
  `REQUEST_ERROR` `DOES_NOT_EXIST` unless the `onsubscribe(trackNamespace,
trackName)` handler returns a track created with `createTrack`. Options set
  Track Properties: `publisherPriority`, `groupOrder`,
  `objectDeliveryTimeout`, `subgroupDeliveryTimeout` (milliseconds) and
  further `properties`.
- `track.openSubgroup(groupId, options?)` returns a `SubgroupWriter`. Each
  Established subscription receives the subgroup on its own stream, opened
  with the first object it accepts. Options: `subgroupId` (default 0),
  `publisherPriority`, `endOfGroup` and `objectProperties` (default true).
  `write(object)` queues an object with increasing `objectId`, `close()` ends
  the streams with FIN and `abort()` resets them.
- `track.sendDatagram(object)` sends an object as a datagram to every
  matching subscription.
- Subscriptions honor the `LOCATION_FILTER`, `PAUSED`, subscriber priority,
  group order and delivery timeout parameters of `SUBSCRIBE` and
  `REQUEST_UPDATE`. Streams use the WebTransport `sendOrder` to schedule by
  subscriber priority, publisher priority, group order and Subgroup ID.
  Objects that exceed the object delivery timeout before they are handed to
  the transport reset their stream with `DELIVERY_TIMEOUT`, as do streams not
  closed within the subgroup delivery timeout. `FILL_PARAMETERS` and range
  filters are rejected.
- `track.publish(options?)` sends `PUBLISH` and resolves with a
  `Publication` after `PUBLISH_OK`. Objects are sent from the next object on.
  `publication.stop(statusCode?, reason?)` sends `PUBLISH_DONE`.
- `track.close(statusCode?, reason?)` closes data streams and ends established
  subscriptions with `PUBLISH_DONE` (default `TRACK_ENDED`). It cancels pending
  publications, and their `publish()` promises reject.
- `session.publishNamespace(prefix, options?)` sends `PUBLISH_NAMESPACE` and
  resolves with a `PublishedNamespace` after `REQUEST_OK`. `withdraw()`
  cancels the request, `done` rejects if the subscriber cancels it.
- `PUBLISH` and `PUBLISH_NAMESPACE` reject with a `PublishError` on
  `REQUEST_ERROR`.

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
