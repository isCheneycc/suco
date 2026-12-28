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
  /** Adapter-defined priority for legacy unpinned selections. Equal priorities remain ambiguous. */
  precedence?: number;
}

export interface SkillTarget {
  /** A null cwd is a global preview. A scratch path does not imply a project or an existing directory. */
  cwd: string | null;
  scratch?: boolean;
  nativeThreadId?: string;
  runtimeInstanceId?: string;
  home?: string;
}

export interface SkillDiscoveryContext extends SkillTarget {
  fresh?: boolean;
}

export interface SkillDiscoveryResult<H = unknown> {
  skills: SkillDescriptor<H>[];
  error: string | null;
  /** The menu may gain more commands once the session is ready. */
  pendingSession?: boolean;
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
  discover(ctx: SkillDiscoveryContext): Promise<SkillDiscoveryResult<H>>;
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
