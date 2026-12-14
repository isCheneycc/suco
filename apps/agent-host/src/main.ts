// The desktop owns this process. stdin EOF, even during startup, means the desktop is gone.
import { LAUNCH_MISMATCH_EXIT_CODE } from "@suco/protocol";
import { LaunchMismatch, readBootstrap } from "./bootstrap.ts";
import { fatal, runHost } from "./entry.ts";

readBootstrap(process.stdin)
  .then((bootstrap) => runHost("hosted", bootstrap))
  .catch((error: unknown) => {
    if (error instanceof LaunchMismatch) {
      console.error(error.message);
      process.exit(LAUNCH_MISMATCH_EXIT_CODE);
    }
    fatal(error);
  });
