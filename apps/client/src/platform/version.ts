// The app's version: the installed app's (an updated app is the version it was updated to), else nsh.json `version`
// (development runs; keep this the same as nsh.json).
import { shellInfo } from "nsh/updater";

const NSH_JSON_VERSION = "0.1.0";

function installedVersion(): string | null {
  try {
    return shellInfo().version ?? null;
  } catch {
    return null;
  }
}

export const APP_VERSION = installedVersion() ?? NSH_JSON_VERSION;
