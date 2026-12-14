export function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("aborted", "AbortError");
}

// Keep observing the operation after abort so a late result can be released.
export function abortable<T>(
  pending: Promise<T>,
  signal?: AbortSignal,
  dispose?: (value: T) => void,
): Promise<T> {
  if (!signal) {
    return pending;
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    pending
      .then((value) => {
        if (signal.aborted) {
          onAbort();
          dispose?.(value);
        } else {
          resolve(value);
        }
      }, reject)
      .finally(() => signal.removeEventListener("abort", onAbort))
      .catch(reject);
  });
}
