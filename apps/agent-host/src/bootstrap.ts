import { HostBootstrap } from "@suco/protocol";
import type { Readable } from "node:stream";
import type { z } from "zod";

export class LaunchMismatch extends Error {}

/**
 * Parses one stdin launch JSON line against `schema`. Never echoes raw values (such as secrets) into
 * error messages, and maps `launchProtocolVersion` mismatches to `LaunchMismatch`.
 */
export function parseLaunchJsonLine<T>(line: string, schema: z.ZodType<T>, label: string): T {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    throw new Error(`${label} line is not JSON`);
  }
  const parsed = schema.safeParse(json);
  // The zod message would echo the input (e.g. the bootstrap secret) back into logs; report only failing fields.
  if (!parsed.success) {
    if (parsed.error.issues.some((issue) => issue.path[0] === "launchProtocolVersion")) {
      throw new LaunchMismatch(`invalid ${label}: launchProtocolVersion`);
    }
    const fields = parsed.error.issues.map((i) => i.path.join(".") || i.code).join(", ");
    throw new Error(`invalid ${label}: ${fields}`);
  }
  return parsed.data;
}

/**
 * Reads the bootstrap line the client writes to stdin. Uses a plain 'data' listener and keeps stdin open:
 * leaving a `for await` loop would destroy the stream, and the later EOF that tells the Host its client died
 * would never arrive.
 */
export function readBootstrap(input: Readable): Promise<HostBootstrap> {
  return new Promise((resolve, reject) => {
    input.setEncoding("utf8");
    let buffered = "";
    let done = false;
    const onData = (chunk: string) => {
      if (done) return;
      buffered += chunk;
      const newline = buffered.indexOf("\n");
      if (newline < 0) {
        if (buffered.length > 64 * 1024) finish(new Error("bootstrap line too long"));
        return;
      }
      try {
        finish(null, parseLaunchJsonLine(buffered.slice(0, newline), HostBootstrap, "bootstrap"));
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const onEnd = () => finish(new Error("stdin closed before the bootstrap line"));
    const finish = (error: Error | null, value?: HostBootstrap) => {
      if (done) return;
      done = true;
      input.off("data", onData);
      input.off("end", onEnd);
      if (error) reject(error);
      else resolve(value!);
    };
    input.on("data", onData);
    input.on("end", onEnd);
  });
}
