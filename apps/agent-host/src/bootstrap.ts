import { HostBootstrap } from "@suco/protocol";
import type { Readable } from "node:stream";

export class LaunchMismatch extends Error {}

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
      let json: unknown;
      try {
        json = JSON.parse(buffered.slice(0, newline));
      } catch {
        return finish(new Error("bootstrap line is not JSON"));
      }
      const parsed = HostBootstrap.safeParse(json);
      // The zod message would echo the input (the secret) back into logs; report only the failing fields.
      if (!parsed.success) {
        if (parsed.error.issues.some((issue) => issue.path[0] === "launchProtocolVersion")) {
          return finish(new LaunchMismatch("invalid bootstrap: launchProtocolVersion"));
        }
        return finish(new Error(`invalid bootstrap: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`));
      }
      finish(null, parsed.data);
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
