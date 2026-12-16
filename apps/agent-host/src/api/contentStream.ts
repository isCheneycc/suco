import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";

// Start listening before the first byte. Bound each write even when the reader stops draining.
export function guardedStream(
  response: ServerResponse,
  bytes: Buffer | { length: number; read: (start: number, length: number) => Buffer },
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
      yield Buffer.isBuffer(bytes)
        ? bytes.subarray(offset, offset + 65536)
        : bytes.read(offset, Math.min(65536, bytes.length - offset));
    }
  }
  stream.on("error", stop);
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

// A single range (including open-ended and suffix requests). A multipart request
// cannot amplify the amount read or bypass the same per-chunk authorization.
export function byteRange(header: string | undefined, size: number) {
  if (header === undefined) return { start: 0, length: size };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const first = Number(match[1]),
    last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null;
  const start = match[1] ? first : Math.max(0, size - last);
  const end = match[1] && match[2] ? Math.min(size - 1, last) : size - 1;
  return start <= end ? { start, length: end - start + 1 } : null;
}
