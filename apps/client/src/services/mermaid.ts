// Runtime Host/NSH wiring for Mermaid diagram rendering: connects `createMermaidRenderStore` to the single Host
// WebSocket (`mermaid.render` RPC), `Blob` URLs, `MemoryGovernor`, `deviceCache`, and live auth/environment state.
import { batch, effect, signal, untracked } from "nsh";
import { connection } from "./host.ts";
import { deviceCache } from "../stores/host.ts";
import { registerManagedCache } from "../stores/memoryGovernor.ts";
import {
  createMermaidRenderStore,
  type MermaidDiagramPayload,
  type MermaidDisplayLease,
  type MermaidPeekOutcome,
  type MermaidRenderOutcome,
  type MermaidTheme,
} from "../stores/mermaidCache.ts";
import { type MermaidAuthSnapshot, resolveMermaidAuthTransition } from "../stores/mermaidRender.ts";

export type { MermaidDiagramPayload, MermaidDisplayLease, MermaidPeekOutcome, MermaidRenderOutcome, MermaidTheme };

export interface MermaidRuntimeAuthState {
  readonly canRequest: boolean;
  readonly envKey: string | null;
}

const invalidationVersion = signal(0);
const readyGeneration = signal(0);
const runtimeAuthState = signal<MermaidRuntimeAuthState>({ canRequest: false, envKey: null });

let activeEnvKey: string | null = null;
let forbiddenIdentity: object | null = null;
let lastCanRequest = false;

const store = createMermaidRenderStore({
  render: (params) => connection.request("mermaid.render", params),
  urlFactory: {
    create(svg) {
      return URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    },
    revoke(url) {
      URL.revokeObjectURL(url);
    },
  },
  onInvalidate() {
    invalidationVersion.set(untracked(invalidationVersion) + 1);
  },
  onForbidden() {
    const current = untracked(() => connection.resourceSession());
    if (current) forbiddenIdentity = current.identity;
    activeEnvKey = null;
    lastCanRequest = false;
    runtimeAuthState.set({ canRequest: false, envKey: null });
  },
});

function handleFullClear(): void {
  batch(() => {
    activeEnvKey = null;
    forbiddenIdentity = null;
    lastCanRequest = false;
    runtimeAuthState.set({ canRequest: false, envKey: null });
    store.clear();
  });
}

function readAuthSnapshot(): { identity: object | null; snapshot: MermaidAuthSnapshot } {
  const status = connection.status();
  const session = connection.resourceSession();
  const isForbidden = session !== null && session.identity === forbiddenIdentity;
  const hasReadScope = session !== null && !isForbidden && session.scopes.includes("read");
  return {
    identity: session?.identity ?? null,
    snapshot: {
      phase: status.phase,
      environmentId: session?.environmentId ?? null,
      hasReadScope,
    },
  };
}

// Own the connection watcher at app scope. A message row can unmount on any scroll.
export function initMermaidRendering(): void {
  effect(() => {
    const { identity, snapshot } = readAuthSnapshot();
    if (forbiddenIdentity !== null && identity !== forbiddenIdentity) {
      forbiddenIdentity = null;
    }
    const transition = resolveMermaidAuthTransition(activeEnvKey, snapshot);
    activeEnvKey = transition.activeEnvKey;
    batch(() => {
      const prev = untracked(runtimeAuthState);
      if (prev.canRequest !== transition.canRequest || prev.envKey !== transition.activeEnvKey) {
        runtimeAuthState.set({ canRequest: transition.canRequest, envKey: transition.activeEnvKey });
      }
      if (transition.action === "clear") {
        store.clear();
      }
      if (transition.canRequest && !lastCanRequest) {
        readyGeneration.set(untracked(readyGeneration) + 1);
      }
      lastCanRequest = transition.canRequest;
    });
  });
}

registerManagedCache({
  name: "session.mermaid",
  estimatedBytes: () => store.estimatedBytes(),
  onReset(liveThreadIds) {
    // Reconnect snapshots preserve cached SVGs for the same environment; full orchestration clear wipes everything.
    if (liveThreadIds === undefined) handleFullClear();
  },
  onClear: handleFullClear,
  trim: (level) => store.trim(level),
});

/** Monotonic counter bumped on environment change, permission revocation, `deviceCache.clear()`, or RPC `forbidden`. */
export function mermaidInvalidationVersion(): number {
  return invalidationVersion();
}

/** Monotonic counter bumped whenever an authorized connection becomes ready (initial connect or reconnect). */
export function mermaidReadyGeneration(): number {
  return readyGeneration();
}

/** Reactive authorized environment & request eligibility for Mermaid RPCs. */
export function mermaidAuthState(): MermaidRuntimeAuthState {
  return runtimeAuthState();
}

export function peekMermaidDiagram(envKey: string, source: string, theme: MermaidTheme): MermaidPeekOutcome {
  return store.peek(envKey, source, theme);
}

export function requestMermaidDiagram(
  envKey: string,
  source: string,
  theme: MermaidTheme,
): Promise<MermaidRenderOutcome> {
  const { identity, snapshot } = untracked(readAuthSnapshot);
  if (
    snapshot.phase !== "ready" ||
    !snapshot.hasReadScope ||
    !snapshot.environmentId ||
    snapshot.environmentId !== envKey ||
    identity === null
  ) {
    return Promise.resolve({ status: "stale" });
  }
  const validDevice = deviceCache.capture();
  const capturedIdentity = identity;
  const capturedEnvKey = envKey;
  return store.render(capturedEnvKey, source, theme, () => {
    if (!validDevice()) return false;
    if (activeEnvKey !== capturedEnvKey) return false;
    if (forbiddenIdentity === capturedIdentity) return false;
    const current = untracked(() => connection.resourceSession());
    if (
      current !== null &&
      (current.identity !== capturedIdentity ||
        current.environmentId !== capturedEnvKey ||
        !current.scopes.includes("read"))
    ) {
      return false;
    }
    return true;
  });
}

export function acquireMermaidDisplayLease(
  envKey: string,
  source: string,
  theme: MermaidTheme,
  payload: MermaidDiagramPayload,
  expectedEpoch: number,
): MermaidDisplayLease | null {
  return store.acquireLease(envKey, source, theme, payload, expectedEpoch);
}

export function markMermaidDecodeFailed(
  envKey: string,
  source: string,
  theme: MermaidTheme,
  expectedEpoch: number,
): void {
  store.markDecodeFailed(envKey, source, theme, expectedEpoch);
}
