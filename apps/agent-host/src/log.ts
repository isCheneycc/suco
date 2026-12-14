import { appendFileSync } from "node:fs";

export type Log = (...parts: unknown[]) => void;

const format = (part: unknown) => (part instanceof Error ? (part.stack ?? part.message) : String(part));

/**
 * Host logger: stderr (the client forwards it while alive) plus, once known, `${dataDir}/host.log`, which still
 * records how the Host ended after the client is gone. stdout is reserved for the ready line.
 */
export function createLog(): { log: Log; setFile: (path: string) => void } {
  let file: string | undefined;
  const log: Log = (...parts) => {
    const line = `[host ${process.pid}] ${parts.map(format).join(" ")}\n`;
    process.stderr.write(line);
    if (file) {
      try {
        appendFileSync(file, `${new Date().toISOString()} ${line}`);
      } catch {
        // A full disk or a removed data dir must not take the Host down; stderr still has the line.
      }
    }
  };
  return { log, setFile: (path) => (file = path) };
}
