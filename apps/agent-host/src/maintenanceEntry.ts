import { join } from "node:path";
import type { Readable } from "node:stream";
import { LAUNCH_MISMATCH_EXIT_CODE, MaintenanceCompactRequest, type MaintenanceCompactResult } from "@suco/protocol";
import { LaunchMismatch, parseLaunchJsonLine } from "./bootstrap.ts";
import { createLog } from "./log.ts";
import { compactDatabaseExclusive } from "./storage/compact.ts";

const MAX_REQUEST_LINE_BYTES = 64 * 1024;

/** Reads one JSON maintenance request line from stdin with a 64 KiB UTF-8 byte cap. */
export function readMaintenanceRequest(input: Readable): Promise<MaintenanceCompactRequest> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bufferedBytes = 0;
    let done = false;

    const finish = (error: Error | null, value?: MaintenanceCompactRequest) => {
      if (done) return;
      done = true;
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("error", onError);
      input.pause();
      if (error) reject(error);
      else resolve(value!);
    };

    const parseAndFinish = (totalBytes: number) => {
      try {
        const line = Buffer.concat(chunks, totalBytes).toString("utf8");
        finish(null, parseLaunchJsonLine(line, MaintenanceCompactRequest, "maintenance request"));
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    };

    const onData = (chunk: string | Buffer) => {
      if (done) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      const newline = buf.indexOf(0x0a);
      if (newline < 0) {
        bufferedBytes += buf.length;
        if (bufferedBytes > MAX_REQUEST_LINE_BYTES) {
          finish(new Error("maintenance request line too long"));
          return;
        }
        chunks.push(buf);
        return;
      }
      const head = buf.subarray(0, newline);
      const lineBytes = bufferedBytes + head.length;
      if (lineBytes > MAX_REQUEST_LINE_BYTES) {
        finish(new Error("maintenance request line too long"));
        return;
      }
      chunks.push(head);
      parseAndFinish(lineBytes);
    };

    const onEnd = () => {
      if (done) return;
      if (bufferedBytes === 0) {
        finish(new Error("stdin closed before the maintenance request line"));
        return;
      }
      parseAndFinish(bufferedBytes);
    };

    const onError = (error: Error) => finish(error);

    input.on("data", onData);
    input.on("end", onEnd);
    input.on("error", onError);
  });
}

function writeResultAndExit(result: MaintenanceCompactResult, exitCode: number): Promise<never> {
  return new Promise(() => {
    const line = `${JSON.stringify(result)}\n`;
    process.stdout.once("error", () => {});
    process.stdout.write(line, () => {
      process.exit(exitCode);
    });
  });
}

/**
 * One-shot exclusive database compaction entrypoint (`--maintenance=compact-db`).
 * Reads one `MaintenanceCompactRequest` JSON line from stdin, writes logs strictly to stderr + `host.log`,
 * writes one `MaintenanceCompactResult` JSON line to stdout, and exits with 0 for structured outcomes,
 * `LAUNCH_MISMATCH_EXIT_CODE` on launch protocol mismatch, or 1 on unexpected errors.
 */
export async function runMaintenanceCompact(): Promise<void> {
  const { log, setFile } = createLog();
  try {
    const req = await readMaintenanceRequest(process.stdin);
    setFile(join(req.dataDir, "host.log"));
    log("maintenance compact-db starting");
    const result = compactDatabaseExclusive(join(req.dataDir, "state.sqlite"), req.expectedEnvironmentId, { log });
    if (result.ok) {
      log(
        `maintenance compact-db finished: before=${result.beforeBytes} after=${result.afterBytes} reclaimed=${result.reclaimedBytes} autoVacuum=${result.autoVacuum} prunedEvents=${result.prunedEvents} prunedOutbox=${result.prunedOutbox} prunedReceipts=${result.prunedReceipts} ftsRebuildScheduled=${String(result.ftsRebuildScheduled)}`,
      );
    } else {
      log(`maintenance compact-db refused: code=${result.code} message=${result.message}`);
    }
    await writeResultAndExit(result, 0);
  } catch (error: unknown) {
    if (error instanceof LaunchMismatch) {
      console.error(error.message);
      process.exit(LAUNCH_MISMATCH_EXIT_CODE);
    }
    log("maintenance compact-db failed", error);
    const failed: MaintenanceCompactResult = {
      ok: false,
      code: "failed",
      message: error instanceof Error ? error.message : String(error),
    };
    await writeResultAndExit(failed, 1);
  }
}
