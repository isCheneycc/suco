import type { MessageSkillMention, NativeCommand, ProviderId } from "@suco/protocol";
import type { HandoffPackage, TurnAttachment } from "../harnesses/contract.ts";

/**
 * Host-internal skill/command descriptor returned by a provider's `SkillDiscovery<H>`.
 * `handle` is strictly Host-in-memory and MUST NEVER cross RPC, events, or SQLite.
 */
export interface SkillDescriptor<H = unknown> {
  name: string;
  description: string;
  argumentHint: string | null;
  kind: "skill" | "command";
  source: string | null;
  /** Opaque three-tier identity (`file:` / `native:` / `session:`). */
  identity: string;
  /** Provider-private handle (e.g. canonical path, relative external link, disable-model-invocation flag). */
  handle: H;
}

export interface SkillDiscoveryContext {
  /** Workspace root path, or `null` for global/no-project discovery. */
  cwd: string | null;
  /** Active provider-native thread/session id when bound. */
  nativeThreadId?: string;
  /** Override home directory in tests. */
  home?: string;
  /** Bypass short TTL cache and re-probe immediately. */
  fresh?: boolean;
  /**
   * When true and the provider implements `readSessionOverlay`, require a live non-null session overlay at merge
   * time (throwing instead of silently falling back to disk-only baseline if the session closed/exited mid-scan).
   */
  requireSessionOverlay?: boolean;
}

export interface SkillDiscoveryResult<H = unknown> {
  skills: SkillDescriptor<H>[];
  /** User-safe redacted error summary (no absolute host paths). */
  error: string | null;
  /** Optional directory stat fingerprint used by `SkillCatalog` for fast cache invalidation. */
  fingerprint?: string | null;
}

export interface SkillInvalidationScope {
  cwd?: string | null;
  nativeThreadId?: string;
}

/**
 * SPI port (Dependency Inversion): implemented by each Harness adapter (`codex`, `antigravity`, future providers)
 * and consumed exclusively by Host's `SkillCatalog` / `SkillResolver`.
 */
export interface SkillDiscovery<H = unknown> {
  readonly provider: ProviderId;
  /** When true, discovery requires a concrete `cwd` (e.g. Codex `skills/list`). */
  readonly requiresWorkspace?: boolean;
  /** Workspace (or global when `cwd === null`) baseline discovery. */
  discoverWorkspace(ctx: SkillDiscoveryContext): Promise<SkillDiscoveryResult<H>>;
  /**
   * Optional fast filesystem fingerprint for `cwd` so cached snapshots invalidate immediately on disk changes
   * without waiting out TTL.
   */
  fingerprintWorkspace?(ctx: Pick<SkillDiscoveryContext, "cwd" | "home">): Promise<string | null>;
  /**
   * Optional synchronous session-level overlay (e.g. Antigravity ACP `available_commands_update`).
   * Returning `null` means no session overlay is active yet; returning `[]` means active and explicitly empty.
   */
  readSessionOverlay?(cwd: string | null, nativeThreadId: string): readonly SkillDescriptor<H>[] | null;
  /**
   * Optional bounded wait for an open session's initial live overlay (e.g. Antigravity ACP
   * `available_commands_update`) to arrive before queue preparation decides whether a skill is available.
   * Returns `true` once the overlay is ready (including an explicit empty list `[]`), or `false` on timeout/close.
   */
  waitForSessionOverlay?(cwd: string | null, nativeThreadId: string, timeoutMs: number): Promise<boolean>;
  /**
   * Optional merge rule combining workspace baseline descriptors with an active session overlay.
   * Defaults to overlay-first while preserving unshadowed baseline skills with matching names/identities.
   */
  mergeSessionOverlay?(
    baseline: readonly SkillDescriptor<H>[],
    overlay: readonly SkillDescriptor<H>[],
  ): SkillDescriptor<H>[];
  /** Optional invalidation subscription fired when the provider's catalog or session commands change. */
  onInvalidate?(listener: (scope: SkillInvalidationScope) => void): () => void;
}

/** Ordered user input piece produced by `SkillResolver` for a `NativeInputCompiler`. */
export type InputPart<H = unknown> =
  | { kind: "text"; text: string }
  | { kind: "skill"; mention: MessageSkillMention; descriptor: SkillDescriptor<H> };

/** Non-user context envelope separated cleanly from user text and skill parts. */
export interface TurnContextEnvelope {
  handoff?: HandoffPackage | null;
  sidePreface?: readonly string[];
  conflictReminder?: string | null;
  attachments: readonly TurnAttachment[];
}

export interface CompiledTurnInput<H = unknown> {
  /** Raw user message text (canonical `$name` syntax on v38). */
  userText: string;
  /** Ordered text and Host-verified skill parts covering `userText`. */
  parts: readonly InputPart<H>[];
  /** Context envelope kept separate so compilers place handoff/preface/reminders natively without offset math. */
  envelope: TurnContextEnvelope;
}

/**
 * SPI port (Dependency Inversion): translates Host-resolved `CompiledTurnInput<H>` into each provider CLI's
 * native request payload (e.g. Codex `UserInput[]`, Antigravity `AcpPromptContentBlock[]`).
 */
export interface NativeInputCompiler<H = unknown, Payload = unknown> {
  readonly provider: ProviderId;
  compile(input: CompiledTurnInput<H>): Payload;
}

/** Projects a Host-internal `SkillDescriptor` into a wire-safe `NativeCommand` (stripping `handle`). */
export function toNativeCommand(descriptor: SkillDescriptor<unknown>): NativeCommand {
  return {
    name: descriptor.name,
    description: descriptor.description,
    argumentHint: descriptor.argumentHint,
    kind: descriptor.kind,
    source: descriptor.source,
    identity: descriptor.identity,
  };
}
