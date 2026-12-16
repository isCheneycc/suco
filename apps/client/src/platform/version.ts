// Installed app version, build, NSH runtime version, and runtime environment.
// Reads `shellInfo()` and `appInfo()` per field with nsh.json fallback, reusing `resolveHostCommand()` for environment.
import { appInfo } from "nsh";
import { shellInfo } from "nsh/updater";
import { type AppEnvironment, resolveHostCommand } from "../services/hostCommand.ts";
import { resolveInstalledMetadata } from "../stores/version.ts";

function readShellInfo() {
  try {
    return shellInfo();
  } catch {
    return null;
  }
}

function readAppInfo() {
  try {
    return appInfo();
  } catch {
    return null;
  }
}

function readAppEnvironment(app: ReturnType<typeof readAppInfo>): AppEnvironment {
  try {
    return resolveHostCommand().environment;
  } catch {
    return app?.development ? "dev" : "production";
  }
}

const shell = readShellInfo();
const app = readAppInfo();
const resolved = resolveInstalledMetadata({
  shellVersion: shell?.version,
  shellBuild: shell?.build,
  shellNshVersion: shell?.nshVersion,
  appVersion: app?.version,
  appBuild: app?.build,
});

export const APP_VERSION: string = resolved.version;
export const APP_BUILD: number = resolved.build;
export const NSH_RUNTIME_VERSION: string | null = resolved.nshVersion;
export const APP_ENVIRONMENT: AppEnvironment = readAppEnvironment(app);
