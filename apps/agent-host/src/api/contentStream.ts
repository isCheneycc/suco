import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";

// Start listening before the first byte. Bound each write even when the reader stops draining.
export function guardedStream(
  response: ServerResponse,
  bytes: Buffer,
  valid: () => boolean,
  ttl: number,
  subscribe?: (stop: () => void) => () => void,
) {
  const stream = Readable.from(chunks(), { objectMode: false });
  function stop() {
    stream.destroy();
    response.destroy();
  }
  function* chunks() {
    for (let offset = 0; offset < bytes.length; offset += 65536) {
      if (!valid()) {
        stop();
        return;
      }
      yield bytes.subarray(offset, offset + 65536);
    }
  }
  const off = subscribe?.(stop);
  const timer = setTimeout(stop, Math.max(0, ttl));
  timer.unref();
  response.once("close", () => {
    clearTimeout(timer);
    off?.();
    stream.destroy();
  });
  return stream;
}
