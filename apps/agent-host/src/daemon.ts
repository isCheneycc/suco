// Standalone loopback service. Its supervisor supplies a secret on fd 3 and owns the process via signals.
import { isMermaidWorker } from "./mermaid/bootstrap.ts";

if (isMermaidWorker()) {
  await import("./mermaid/worker.ts");
} else {
  const [{ closeSync, readSync }, { resolve }, { parseArgs }, { HostBootstrap }, { fatal, runHost }] =
    await Promise.all([
      import("node:fs"),
      import("node:path"),
      import("node:util"),
      import("@suco/protocol"),
      import("./entry.ts"),
    ]);

  const readSecret = (): string => {
    // 64 hex characters and an optional newline. Never include the value in a validation error.
    const bytes = Buffer.alloc(67);
    let length = 0;
    try {
      while (length < bytes.length) {
        const n = readSync(3, bytes, length, bytes.length - length, null);
        if (!n) break;
        length += n;
      }
      closeSync(3);
    } catch {
      throw new Error("daemon requires a bootstrap secret on file descriptor 3");
    }
    const secret = bytes.toString("utf8", 0, length).replace(/\r?\n$/, "");
    if (!HostBootstrap.shape.secret.safeParse(secret).success) throw new Error("invalid daemon bootstrap secret");
    return secret;
  };

  const main = async () => {
    const options = { "data-dir": { type: "string" }, port: { type: "string" } } as const;
    let values;
    try {
      ({ values } = parseArgs({ options }));
    } catch {
      throw new Error("usage: daemon --data-dir DIR [--port PORT] (secret on fd 3)");
    }
    if (!values["data-dir"]) throw new Error("--data-dir is required");
    const portBase = values.port === undefined ? undefined : Number(values.port);
    if (!HostBootstrap.shape.portBase.safeParse(portBase).success) throw new Error("invalid --port");
    await runHost("daemon", { secret: readSecret(), dataDir: resolve(values["data-dir"]), portBase });
  };

  main().catch(fatal);
}
