import { isMainThread, workerData } from "node:worker_threads";

export const MERMAID_WORKER_ROLE = "suco-mermaid-render-worker";

export interface MermaidWorkerData {
  readonly sucoRole: typeof MERMAID_WORKER_ROLE;
}

export function createMermaidWorkerData(): MermaidWorkerData {
  return { sucoRole: MERMAID_WORKER_ROLE };
}

export function isMermaidWorkerData(value: unknown): value is MermaidWorkerData {
  return (
    typeof value === "object" && value !== null && (value as { sucoRole?: unknown }).sucoRole === MERMAID_WORKER_ROLE
  );
}

/** True only inside a Node worker_threads instance launched for Mermaid rendering. */
export function isMermaidWorker(): boolean {
  return !isMainThread && isMermaidWorkerData(workerData);
}

/**
 * Resolves the Worker script URL across both dev/test TypeScript sources (`src/mermaid/worker.ts`)
 * and self-contained single-file Host bundles (`dist/host.mjs`, `dist/daemon.mjs`).
 */
export function resolveMermaidWorkerUrl(moduleUrl: string = import.meta.url): URL {
  const url = new URL(moduleUrl);
  return url.pathname.endsWith("/mermaid/bootstrap.ts") ? new URL("./worker.ts", url) : url;
}
