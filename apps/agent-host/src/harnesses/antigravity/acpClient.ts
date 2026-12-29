// One agy connection serves multiple concurrent Suco sessions, routed by sessionId.
import { join } from "node:path";
import type { Log } from "../../log.ts";
import { processTempRoot } from "../../temp.ts";
import { type GroupRef, type ManagedProcess, mergeGroups, type ProcessSupervisor } from "../../processes/supervisor.ts";
import { AcpJsonRpcClient, type AcpTransport } from "../acp/jsonRpcClient.ts";
export {
  ACP_SERVER_REQUEST_HANDLED,
  AcpRpcError,
  type AcpTransport,
  type AcpRequestHandler,
} from "../acp/jsonRpcClient.ts";

export type AcpTransportFactory = (options: AcpClientOptions) => AcpTransport;

export interface AcpClientOptions {
  executable: string;
  env: NodeJS.ProcessEnv;
  processes: ProcessSupervisor;
  log: Log;
  clientVersion: string;
  logFile?: string;
  /** Optional custom transport factory (tests). */
  transportFactory?: AcpTransportFactory;
}

/** Environment variables from nested agent/IDE hosts that can interfere with `agy acp`. */
const NESTED_ENV_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "T3_ACP_MCP_NODE",
  "T3_ACP_MCP_ENTRYPOINT",
  "T3_ACP_MCP_CALL",
  "ANTIGRAVITY_CLI_PARENT",
  "ELECTRON_RUN_AS_NODE",
] as const;

/** Builds child env with login PATH, strips nested session variables, and disables CLI self-updates. */
export function cleanAntigravityEnv(
  path: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...extraEnv,
    PATH: path,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
  for (const key of NESTED_ENV_VARS) delete env[key];
  return env;
}

/** Builds child env for explicit `agy update` without injecting Suco's auto-update suppression. */
export function cleanAntigravityUpdateEnv(path: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, PATH: path };
  for (const key of NESTED_ENV_VARS) delete env[key];
  return env;
}

function createProcessTransport(options: AcpClientOptions): AcpTransport {
  const logFile = options.logFile ?? join(processTempRoot(), "suco-agy-acp.log");
  const managed: ManagedProcess = options.processes.spawn({
    command: options.executable,
    // In single-process mode overlapping session/new calls can combine workspace customizations.
    args: ["acp", "--process-per-session", "--log-file", logFile, "--disable-telemetry"],
    label: "agy acp",
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let groups: GroupRef[] = [];
  let killing: Promise<boolean> | null = null;
  const doKill = async (): Promise<boolean> => {
    groups = mergeGroups(groups, await options.processes.treeGroups(managed));
    managed.child.stdin?.end();
    groups = await options.processes.stopGroups(groups, 1000);
    return groups.length === 0;
  };
  return {
    stdin: managed.child.stdin!,
    stdout: managed.child.stdout!,
    stderr: managed.child.stderr,
    exited: managed.exited,
    async close() {
      managed.child.stdin?.end();
      await options.processes.stop(managed, 3000);
    },
    kill() {
      killing ??= doKill().finally(() => {
        killing = null;
      });
      return killing;
    },
  };
}

export class AntigravityAcpClient extends AcpJsonRpcClient {
  static async start(options: AcpClientOptions): Promise<AntigravityAcpClient> {
    const transport = options.transportFactory ? options.transportFactory(options) : createProcessTransport(options);
    const client = new AntigravityAcpClient(transport, options.log, "agy acp");
    try {
      await client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} },
        },
        clientInfo: {
          name: "Suco",
          version: options.clientVersion,
        },
      });
    } catch (error) {
      await client.close();
      throw error;
    }
    return client;
  }
}
