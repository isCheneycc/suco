// How this client starts its Agent Host.
// capabilities.process.execute only takes bare command names or absolute paths fixed at build time, and an app
// bundle can be moved, so a packaged app starts its embedded node through the granted `/usr/bin/env`, which execs
// it in place. In development the Host runs from source with the `node` on PATH (Node strips the types).

export interface HostCommand {
  mode: "dev" | "packaged";
  /** What NSH launches; granted verbatim in nsh.json. */
  executable: string;
  args: string[];
  /** Where the Host keeps state.sqlite and host.log. */
  dataDir: string;
}

const APP_MARKER = ".app/Contents/";
const CLIENT_MARKER = "/apps/client/";

export function resolveHostCommand(): HostCommand {
  const here = decodeURIComponent(new URL(import.meta.url).pathname);
  const app = here.indexOf(APP_MARKER);
  if (app >= 0) {
    const contents = here.slice(0, app + APP_MARKER.length);
    const dataDir = process.dataDir;
    if (!dataDir) throw new Error("the app has no data directory");
    return {
      mode: "packaged",
      executable: "/usr/bin/env",
      args: [`${contents}Resources/host/node`, `${contents}Resources/host/host.mjs`],
      dataDir: `${dataDir}/host-v3`,
    };
  }
  const client = here.lastIndexOf(CLIENT_MARKER);
  if (client < 0) throw new Error(`cannot tell where the Host is from ${here}`);
  const root = here.slice(0, client + 1);
  return {
    mode: "dev",
    executable: "node",
    args: [`${root}apps/agent-host/src/main.ts`],
    dataDir: `${root}.suco-dev-v3`,
  };
}
