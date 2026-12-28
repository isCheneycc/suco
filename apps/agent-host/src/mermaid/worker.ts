import { parentPort } from "node:worker_threads";
import { RpcMethods, type RpcParams, type RpcResult } from "@suco/protocol";
import { isMermaidWorker } from "./bootstrap.ts";
import { renderMermaid } from "./engine.ts";

export interface MermaidWorkerRequest {
  readonly id: number;
  readonly params: RpcParams<"mermaid.render">;
}

export interface MermaidWorkerResponse {
  readonly id: number;
  readonly result: RpcResult<"mermaid.render">;
}

// Loaded only in the worker, either directly from source or via a bundled Host entry.
// The parent dispatches one job at a time and replaces the worker on failure.
if (isMermaidWorker() && parentPort) {
  const port = parentPort;
  port.on("message", async ({ id, params }: MermaidWorkerRequest) => {
    const parsed = RpcMethods["mermaid.render"].params.safeParse(params);
    const result = parsed.success ? await renderMermaid(parsed.data) : ({ ok: false, reason: "invalid" } as const);
    port.postMessage({ id, result } satisfies MermaidWorkerResponse, []);
  });
}
