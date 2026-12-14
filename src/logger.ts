export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

const noop = () => {};

export const noopLogger: Logger = {
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
};

export const MAX_LOGGED_STRING_LENGTH = 256;

// C0 and C1 controls, DEL, line and paragraph separators and bidi controls.
const UNSAFE_CHARS =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

// Escapes unsafe characters and truncates an untrusted string for logging.
export function sanitize(
  s: string,
  maxLength = MAX_LOGGED_STRING_LENGTH,
): string {
  const truncated = s.length > maxLength;
  const escaped = (truncated ? s.slice(0, maxLength) : s).replace(
    UNSAFE_CHARS,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return truncated ? `${escaped}...(${s.length} chars)` : escaped;
}

export function formatUrlOrigin(url: string | URL): string {
  try {
    const { origin } = new URL(url);
    if (origin !== "null") {
      return sanitize(origin);
    }
  } catch {
    // The URL may be relative or malformed.
  }
  return "(origin unavailable)";
}

export function formatGoAwayUri(uri: string): string {
  return uri === "" ? "(current URI)" : formatUrlOrigin(uri);
}
