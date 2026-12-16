import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  type HostBootstrap,
  type HostMode,
  type HostReady,
  LAUNCH_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOLS,
} from "@suco/protocol";
import { AntigravityAdapter } from "./harnesses/antigravity/adapter.ts";
import { CodexAdapter } from "./harnesses/codex/adapter.ts";
import { completeUserEnvironment, loginShellPath } from "./harnesses/environment.ts";
import { startHost } from "./host.ts";
import { createLog } from "./log.ts";
import { reapTemporaryRuns } from "./temp.ts";
import {
  detectProductEnvironment,
  formatHostStartupSummary,
  PRODUCT_BUILD,
  PRODUCT_VERSION,
  SCHEMA_VERSION,
} from "./version.ts";

const { log, setFile } = createLog();

/** Process policy only. Both entry points run the same locked execution core. */
export async function runHost(mode: HostMode, bootstrap: Omit<HostBootstrap, "launchProtocolVersion">) {
  completeUserEnvironment();
  mkdirSync(bootstrap.dataDir, { recursive: true });
  setFile(join(bootstrap.dataDir, "host.log"));
  reapTemporaryRuns(log);

  let cachedShellPath: Promise<string> | null = null;
  let hostProcesses: Parameters<NonNullable<Parameters<typeof startHost>[0]["adapters"]>>[0] | null = null;
  const shellPath = () => {
    if (!hostProcesses) throw new Error("ProcessSupervisor not initialized");
    return (cachedShellPath ??= loginShellPath(hostProcesses));
  };

  const host = await startHost({
    mode,
    secret: bootstrap.secret,
    databasePath: join(bootstrap.dataDir, "state.sqlite"),
    portBase: bootstrap.portBase,
    log,
    titles: true,
    autoCheckProviderUpdates: true,
    shellPath,
    adapters: (processes) => {
      hostProcesses = processes;
      // Tests that spawn the real entry point must not reach the user's CLIs (AGENTS.md).
      if (process.env.SUCO_DISABLE_PROVIDERS === "1") return [];
      // ClaudeAdapter stays frozen in harnesses/claude/ and is not registered by default.
      return [
        new CodexAdapter({ processes, log, path: shellPath, clientVersion: PRODUCT_VERSION }),
        new AntigravityAdapter({ processes, log, path: shellPath, clientVersion: PRODUCT_VERSION }),
      ];
    },
  });

  const ready: HostReady = {
    type: "ready",
    launchProtocolVersion: LAUNCH_PROTOCOL_VERSION,
    ...SUPPORTED_PROTOCOLS,
    environmentId: host.environmentId,
    hostInstanceId: host.hostInstanceId,
    mode,
    port: host.port,
    pid: process.pid,
    node: process.version,
  };
  process.stdout.write(`${JSON.stringify(ready)}\n`);
  log(
    formatHostStartupSummary({
      version: PRODUCT_VERSION,
      build: PRODUCT_BUILD,
      productEnv: detectProductEnvironment(bootstrap.dataDir),
      hostMode: mode,
      protocolVersion: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      nodeVersion: process.version,
      arch: process.arch,
    }),
  );
  log(`listening on 127.0.0.1:${host.port}, data in ${bootstrap.dataDir}`);

  // State is committed transactionally, so this is a courtesy: NSH SIGKILLs the Host on app quit anyway.
  const shutdown = (reason: string) => {
    log(`${reason}: shutting down`);
    host.close().then(
      () => process.exit(0),
      (error: unknown) => {
        log("shutdown failed", error);
        process.exit(1);
      },
    );
  };
  // stdin EOF is the only signal the Host gets when the client is SIGKILLed or crashes.
  if (mode === "hosted") {
    const gone = () => shutdown("stdin closed: client gone");
    if (process.stdin.readableEnded) return gone();
    process.stdin.once("end", gone);
    process.stdin.resume();
  }

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

export function fatal(error: unknown): never {
  log("fatal", error);
  process.exit(1);
}
