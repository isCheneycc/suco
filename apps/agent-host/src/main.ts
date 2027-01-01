// The desktop owns this process. stdin EOF, even during startup, means the desktop is gone.
import { isMermaidWorker } from "./mermaid/bootstrap.ts";

if (isMermaidWorker()) {
  await import("./mermaid/worker.ts");
} else {
  const { LAUNCH_MISMATCH_EXIT_CODE, MAINTENANCE_COMPACT_FLAG } = await import("@suco/protocol");
  if (process.argv.includes(MAINTENANCE_COMPACT_FLAG)) {
    const { runMaintenanceCompact } = await import("./maintenanceEntry.ts");
    await runMaintenanceCompact();
  } else {
    const [{ LaunchMismatch, readBootstrap }, { fatal, runHost }] = await Promise.all([
      import("./bootstrap.ts"),
      import("./entry.ts"),
    ]);

    readBootstrap(process.stdin)
      .then((bootstrap) => runHost("hosted", bootstrap))
      .catch((error: unknown) => {
        if (error instanceof LaunchMismatch) {
          console.error(error.message);
          process.exit(LAUNCH_MISMATCH_EXIT_CODE);
        }
        fatal(error);
      });
  }
}
