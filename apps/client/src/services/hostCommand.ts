// How this client starts its Agent Host.
// capabilities.process.execute only takes bare command names or absolute paths fixed at build time, and an app
// bundle can be moved, so a packaged app starts its embedded node through the granted `/usr/bin/env`, which execs
// it in place. In development the Host runs from source with the `node` on PATH (Node strips the types).
import { homedir } from "os";

export type AppEnvironment = "production" | "verify" | "dev";

export interface HostCommand {
  mode: "dev" | "packaged";
  /** Product runtime environment derived from mode and bundle/app-id identity (never conflating verify with production). */
  environment: AppEnvironment;
  /** What NSH launches; granted verbatim in nsh.json. */
  executable: string;
  args: string[];
  /** Where the Host keeps state.sqlite, resources/, worktrees/, scratch/ and host.log. */
  dataDir: string;
}

const APP_MARKER = ".app/Contents/";
const VERIFY_APP_MARKER = "Suco Verify.app/Contents/";
const VERIFY_APP_ID = "dev.suco.app.verify";
const CLIENT_MARKER = "/apps/client/";

function isVerifyApp(here: string, appDataDir: string | null): boolean {
  if (here.includes(VERIFY_APP_MARKER)) return true;
  if (!appDataDir) return false;
  const trimmed = appDataDir.replace(/\/+$/, "");
  return trimmed.endsWith(`/${VERIFY_APP_ID}`) || trimmed === VERIFY_APP_ID;
}

export function resolveAppEnvironment(mode: HostCommand["mode"], isVerify: boolean): AppEnvironment {
  if (mode === "dev") return "dev";
  return isVerify ? "verify" : "production";
}

export function resolveHostCommandFrom(
  moduleUrl: string,
  homeDir: string | null,
  appDataDir: string | null,
): HostCommand {
  const here = decodeURIComponent(new URL(moduleUrl).pathname);
  const app = here.indexOf(APP_MARKER);
  if (app >= 0) {
    const contents = here.slice(0, app + APP_MARKER.length);
    const home = homeDir?.replace(/\/+$/, "") ?? "";
    if (!home) throw new Error("the app has no home directory");
    const verify = isVerifyApp(here, appDataDir);
    const folder = verify ? ".suco-verify" : ".suco";
    return {
      mode: "packaged",
      environment: resolveAppEnvironment("packaged", verify),
      executable: "/usr/bin/env",
      args: [`${contents}Resources/host/node`, `${contents}Resources/host/host.mjs`],
      dataDir: `${home}/${folder}`,
    };
  }
  const client = here.lastIndexOf(CLIENT_MARKER);
  if (client < 0) throw new Error(`cannot tell where the Host is from ${here}`);
  const root = here.slice(0, client + 1);
  return {
    mode: "dev",
    environment: resolveAppEnvironment("dev", false),
    executable: "node",
    args: [`${root}apps/agent-host/src/main.ts`],
    dataDir: `${root}.suco-dev`,
  };
}

export function resolveHostCommand(): HostCommand {
  const appDataDir = "dataDir" in process && typeof process.dataDir === "string" ? process.dataDir : null;
  return resolveHostCommandFrom(import.meta.url, homedir(), appDataDir);
}
