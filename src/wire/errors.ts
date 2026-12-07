import { ProtocolError } from "../errors";

// Session termination error codes (draft-ietf-moq-transport-23 §16.12.1).
export const SessionErrorCode = {
  NoError: 0x0,
  InternalError: 0x1,
  Unauthorized: 0x2,
  ProtocolViolation: 0x3,
  InvalidRequestId: 0x4,
  DuplicateTrackAlias: 0x5,
  MalformedKeyValue: 0x6,
  InvalidPath: 0x8,
  MalformedPath: 0x9,
  GoawayTimeout: 0x10,
  ControlMessageTimeout: 0x11,
  DataStreamTimeout: 0x12,
  AuthTokenCacheOverflow: 0x13,
  DuplicateAuthTokenAlias: 0x14,
  MalformedAuthToken: 0x16,
  UnknownAuthTokenAlias: 0x17,
  ExpiredAuthToken: 0x18,
  InvalidAuthority: 0x19,
  MalformedAuthority: 0x1a,
  TooManyRequestUpdates: 0x1b,
  InvalidStreamHeader: 0x200,
  MalformedObject: 0x201,
  InvalidObjectStatus: 0x202,
  TruncatedObject: 0x203,
  MalformedMessage: 0x300,
  InvalidField: 0x301,
  InvalidTrackNamespace: 0x302,
  UnexpectedMessage: 0x303,
  RoleViolation: 0x304,
  InvalidParameter: 0x305,
  ClosedControlStream: 0x306,
  DeltaEncodingOverflow: 0x400,
  FieldLengthExceeded: 0x401,
} as const;

export type SessionErrorCode =
  (typeof SessionErrorCode)[keyof typeof SessionErrorCode];

// The peer sent bytes that require closing the session with code.
export class WireError extends ProtocolError {
  readonly code: SessionErrorCode;

  constructor(code: SessionErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WireError";
    this.code = code;
  }
}
