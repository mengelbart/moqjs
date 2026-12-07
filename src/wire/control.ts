import { Reader, Writer } from "./buffer";
import { SessionErrorCode, WireError } from "./errors";
import { encodeControlMessage, parseBody } from "./framing";
import { readKeyValuePairs, writeKeyValuePairs } from "./key_value";
import type { KeyValuePair } from "./key_value";
import type { varint } from "./vi64";

// WebTransport protocol identifier for draft-ietf-moq-transport-23 (§6.2).
export const MOQT_PROTOCOL = "moqt-23";

// Control message types used on the control stream (§9).
export const ControlMessageType = {
  GoAway: 0x10,
  Setup: 0x2f00,
} as const;

// Setup Option types (§16.4).
export const SetupOptionType = {
  Path: 0x01,
  AuthorizationToken: 0x03,
  MaxAuthTokenCacheSize: 0x04,
  Authority: 0x05,
  MaxFilterRanges: 0x06,
  MoqtImplementation: 0x07,
  MaxRequestUpdates: 0x08,
  MaxControlMessageSize: 0x09,
} as const;

export const MIN_MAX_CONTROL_MESSAGE_SIZE = 0xffff;
export const MAX_NEW_SESSION_URI_LENGTH = 8192;

// Setup Options a client sends or understands. Unknown options are ignored.
export interface SetupOptions {
  maxAuthTokenCacheSize?: varint;
  maxFilterRanges?: varint;
  implementation?: string;
  maxRequestUpdates?: varint;
  maxControlMessageSize?: varint;
}

function vi64Bytes(v: varint): Uint8Array {
  const w = new Writer(9);
  w.writeVi64(v);
  return w.finish().slice();
}

// Decodes a byte value that holds exactly one vi64.
function readVi64Value(value: Uint8Array, what: string): varint {
  const r = new Reader(value);
  try {
    const v = r.readVi64();
    if (r.remaining === 0) {
      return v;
    }
  } catch {
    // reported below
  }
  throw new WireError(
    SessionErrorCode.MalformedKeyValue,
    `malformed ${what} value`,
  );
}

function expectVi64(kv: KeyValuePair, what: string): varint {
  if (kv.value instanceof Uint8Array) {
    return readVi64Value(kv.value, what);
  }
  return kv.value;
}

// Encodes a SETUP message (§9.1) with the given options.
export function encodeSetup(options: SetupOptions): Uint8Array {
  const pairs: KeyValuePair[] = [];
  if (options.maxAuthTokenCacheSize !== undefined) {
    pairs.push({
      type: SetupOptionType.MaxAuthTokenCacheSize,
      value: options.maxAuthTokenCacheSize,
    });
  }
  if (options.maxFilterRanges !== undefined) {
    pairs.push({
      type: SetupOptionType.MaxFilterRanges,
      value: options.maxFilterRanges,
    });
  }
  if (options.implementation !== undefined) {
    pairs.push({
      type: SetupOptionType.MoqtImplementation,
      value: new TextEncoder().encode(options.implementation),
    });
  }
  if (options.maxRequestUpdates !== undefined) {
    pairs.push({
      type: SetupOptionType.MaxRequestUpdates,
      value: options.maxRequestUpdates,
    });
  }
  if (options.maxControlMessageSize !== undefined) {
    pairs.push({
      type: SetupOptionType.MaxControlMessageSize,
      value: vi64Bytes(options.maxControlMessageSize),
    });
  }
  return encodeControlMessage(ControlMessageType.Setup, (w) =>
    writeKeyValuePairs(w, pairs),
  );
}

// Parses the body of a SETUP message received by a client over WebTransport.
export function parseServerSetup(body: Uint8Array): SetupOptions {
  const pairs = parseBody(body, readKeyValuePairs);
  const options: SetupOptions = {};
  const seen = new Set<varint>();
  for (const kv of pairs) {
    switch (kv.type) {
      case SetupOptionType.Path:
        throw new WireError(
          SessionErrorCode.InvalidPath,
          "server sent PATH setup option",
        );
      case SetupOptionType.Authority:
        throw new WireError(
          SessionErrorCode.InvalidAuthority,
          "server sent AUTHORITY setup option",
        );
      case SetupOptionType.MaxAuthTokenCacheSize:
      case SetupOptionType.MaxFilterRanges:
      case SetupOptionType.MoqtImplementation:
      case SetupOptionType.MaxRequestUpdates:
      case SetupOptionType.MaxControlMessageSize:
        if (seen.has(kv.type)) {
          throw new WireError(
            SessionErrorCode.ProtocolViolation,
            `duplicate setup option ${kv.type}`,
          );
        }
        seen.add(kv.type);
        break;
      default:
        continue;
    }
    switch (kv.type) {
      case SetupOptionType.MaxAuthTokenCacheSize:
        options.maxAuthTokenCacheSize = expectVi64(
          kv,
          "MAX_AUTH_TOKEN_CACHE_SIZE",
        );
        break;
      case SetupOptionType.MaxFilterRanges:
        options.maxFilterRanges = expectVi64(kv, "MAX_FILTER_RANGES");
        break;
      case SetupOptionType.MoqtImplementation:
        options.implementation = new TextDecoder().decode(
          kv.value as Uint8Array,
        );
        break;
      case SetupOptionType.MaxRequestUpdates:
        options.maxRequestUpdates = expectVi64(kv, "MAX_REQUEST_UPDATES");
        break;
      case SetupOptionType.MaxControlMessageSize: {
        const size = expectVi64(kv, "MAX_CONTROL_MESSAGE_SIZE");
        if (size < MIN_MAX_CONTROL_MESSAGE_SIZE) {
          throw new WireError(
            SessionErrorCode.ProtocolViolation,
            `MAX_CONTROL_MESSAGE_SIZE ${size} is below ${MIN_MAX_CONTROL_MESSAGE_SIZE}`,
          );
        }
        options.maxControlMessageSize = size;
        break;
      }
    }
  }
  return options;
}

// GOAWAY (§9.2). timeout is in milliseconds, 0 means none given.
export interface GoAway {
  newSessionUri: string;
  timeout: varint;
}

export function encodeGoAway(m: GoAway): Uint8Array {
  return encodeControlMessage(ControlMessageType.GoAway, (w) => {
    const uri = new TextEncoder().encode(m.newSessionUri);
    if (uri.byteLength > MAX_NEW_SESSION_URI_LENGTH) {
      throw new Error(`new session URI length ${uri.byteLength} too large`);
    }
    w.writeLengthPrefixedBytes(uri);
    w.writeVi64(m.timeout);
  });
}

export function parseGoAway(body: Uint8Array): GoAway {
  return parseBody(body, (r) => {
    const uri = r.readLengthPrefixedBytes(
      MAX_NEW_SESSION_URI_LENGTH,
      "new session URI",
    );
    return {
      newSessionUri: new TextDecoder().decode(uri),
      timeout: r.readVi64(),
    };
  });
}
