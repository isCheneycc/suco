// Client-oriented protocol entrypoint: omits Host-only command and RPC parameter schemas at runtime
// while preserving full TypeScript types and lazy validation for Host -> client frames, RPC results,
// and orchestration events.
export * from "./assets.ts";
export * from "./auth.ts";
export * from "./changes.ts";
export * from "./contentBlocks.ts";
export * from "./conversation.ts";
export * from "./effort.ts";
export * from "./host.ts";
export * from "./ids.ts";
export * from "./live.ts";
export * from "./orchestrationCore.ts";
export * from "./permissions.ts";
export * from "./providers.ts";
export * from "./rpcClient.ts";
export * from "./runtime.ts";
export * from "./resources.ts";
export * from "./settings.ts";
export * from "./speed.ts";
export * from "./stash.ts";
export * from "./tasks.ts";
export * from "./text.ts";
export * from "./titleModel.ts";

// Pure TypeScript types from Host-only modules (zero runtime import under verbatimModuleSyntax).
export type {
  CheckoutIdentity,
  ClientCommand,
  Command,
  CommandEnvelope,
  CommandRejectionCode,
  CommandType,
  InternalCommand,
  QueueRestoreEntry,
} from "./orchestration.ts";
export type { ClientMessage, RpcParams } from "./rpc.ts";
