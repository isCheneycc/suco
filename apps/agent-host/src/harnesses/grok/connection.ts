import type { PermissionMode } from "@suco/protocol";
import type { Log } from "../../log.ts";
import { type GroupRef, mergeGroups, type ProcessSupervisor } from "../../processes/supervisor.ts";
import { AcpJsonRpcClient, type AcpTransport } from "../acp/jsonRpcClient.ts";
import { grokAgentArgs } from "./permissions.ts";

export interface GrokProcessOptions {
  processes: ProcessSupervisor;
  log: Log;
  executable: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export interface GrokConnectionOptions extends GrokProcessOptions {
  clientVersion: string;
  permissionMode: PermissionMode | null;
  /** The temporary, per-session MCP grant. Do not retain it in provider diagnostics. */
  sucoToken?: string;
  transportFactory?: () => AcpTransport;
  /** Called when closing the client fails after a handshake error, letting callers retain it for reclamation. */
  onCloseFailure?: (client: AcpJsonRpcClient, error: unknown) => void;
}

// Both headless and ACP commands can start a local runtime in a separate process group.
export function startGrokProcess(options: GrokProcessOptions, args: string[], label: string): AcpTransport {
  const { processes } = options;
  const managed = processes.spawn({
    command: options.executable,
    args,
    label,
    env: options.env,
    cwd: options.cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const { stdin, stdout, stderr } = managed.child;
  // Provider diagnostics can include HTTP credentials. Drain without retaining or logging them.
  stderr!.resume();
  let groups: GroupRef[] = [];
  let stopping: Promise<boolean> | null = null;
  let snapshot: Promise<void> | null = null;
  async function prepareClose() {
    // A command can be in flight when the CLI dies. Await its snapshot and take a fresh
    // one before cancel, keeping earlier groups after the leader is no longer enumerable.
    if (snapshot) await snapshot.catch(() => {});
    snapshot ??= processes
      .treeGroups(managed)
      .then((current) => {
        groups = mergeGroups(current, groups);
      })
      .finally(() => {
        snapshot = null;
      });
    await snapshot;
  }
  async function stop(): Promise<boolean> {
    // Merge any new descendants with the snapshot taken before session/close or session/cancel.
    try {
      await prepareClose();
      if (!groups.length && (managed.child.exitCode !== null || managed.child.signalCode !== null)) {
        options.log("grok: CLI exited before process groups could be identified; detached descendants are unknown");
      }
      stdin!.end();
      groups = await processes.stopGroups(groups, 1000);
      return groups.length === 0;
    } finally {
      await processes.stop(managed, 1000);
    }
  }
  function kill() {
    stopping ??= stop().finally(() => {
      stopping = null;
    });
    return stopping;
  }
  return {
    stdin: stdin!,
    stdout: stdout!,
    exited: managed.exited,
    prepareClose,
    kill,
    async close() {
      if (!(await kill())) throw new Error("Grok tool processes are still running");
    },
  };
}

export interface GrokHandshake {
  protocolVersion: number;
  agentCapabilities?: {
    mcpCapabilities?: { http?: boolean };
    sessionCapabilities?: { resume?: object; close?: object };
  };
  _meta?: { modelState?: unknown; availableCommands?: unknown };
}

/** One private process per session or catalog probe. No project is opened during discovery. */
export async function connectGrok(options: GrokConnectionOptions) {
  const transport =
    options.transportFactory?.() ??
    startGrokProcess(options, grokAgentArgs(options.permissionMode), "grok agent stdio");
  const token = options.sucoToken;
  const client = new AcpJsonRpcClient(
    transport,
    options.log,
    "grok agent stdio",
    token ? (text) => text.replaceAll(token, "[REDACTED]") : undefined,
  );
  try {
    const handshake = await client.request<GrokHandshake>(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "Suco", version: options.clientVersion },
      },
      20_000,
    );
    if (handshake?.protocolVersion !== 1) throw new Error("Unsupported Grok ACP version");
    return { client, handshake };
  } catch (error) {
    try {
      await client.close();
    } catch (closeErr) {
      if (options.onCloseFailure) {
        options.onCloseFailure(client, closeErr);
      } else {
        throw closeErr;
      }
    }
    throw error;
  }
}
