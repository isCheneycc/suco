import {
  type MessageSkillMention,
  type NativeCommand,
  type ProviderId,
  validateMessageSkillMentions,
} from "@suco/protocol";
import { defaultMergeOverlay, type SkillCatalog } from "./catalog.ts";
import {
  type InputPart,
  type SkillDescriptor,
  type SkillDiscovery,
  type SkillDiscoveryContext,
  toNativeCommand,
} from "./contract.ts";
import { hashNativeSkillIdentity, isIdentityDowngrade, parseSkillIdentityTier } from "./identity.ts";

export type SkillResolutionFailureReason = "missing" | "ambiguous" | "invalid_span";
export type SkillResolutionFailureKind = "skill_unavailable" | "skill_check_failed";

/** Typed resolution failure carrying whether the skill is confirmed unavailable vs failed to verify. */
export class SkillResolutionError extends Error {
  readonly failureKind: SkillResolutionFailureKind;

  constructor(message: string, failureKind: SkillResolutionFailureKind, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SkillResolutionError";
    this.failureKind = failureKind;
  }
}

export interface SkillResolutionIssue {
  index: number;
  name: string;
  reason: SkillResolutionFailureReason;
  message: string;
  /**
   * True when the mention pinned a specific identity that was absent from the catalog (even though other
   * same-name candidates exist). Under incomplete discovery, this cannot be confirmed absent vs read failure.
   */
  pinnedIdentityMissing?: boolean;
}

export type ResolveTurnSkillsResult<H = unknown> =
  | {
      ok: true;
      parts: InputPart<H>[];
      resolved: Array<{ mention: MessageSkillMention; descriptor: SkillDescriptor<H> }>;
    }
  | {
      ok: false;
      failureKind: SkillResolutionFailureKind;
      issues: SkillResolutionIssue[];
      error: string;
      discoveryError?: string | null;
    };

export interface DraftSkillQuery {
  name: string;
  identity?: string;
  source?: string | null;
}

export interface DraftSkillResolutionItem {
  status: "resolved" | "missing" | "ambiguous";
  command?: NativeCommand;
}

export interface ResolveDraftResult {
  results: DraftSkillResolutionItem[];
  error: string | null;
}

const SCOPE_PRIORITY: Readonly<Record<string, number>> = {
  repo: 1,
  project: 1,
  user: 2,
  global: 2,
  system: 4,
};

function sourceRank(source: string | null): number {
  if (!source) return 5;
  if (Object.hasOwn(SCOPE_PRIORITY, source)) return SCOPE_PRIORITY[source]!;
  if (source.startsWith("plugin:")) return 3;
  return 3;
}

/**
 * Resolves a single skill reference against a provider's live catalog descriptors.
 * Enforces three-tier identity protection:
 * 1. Exact `(name, identity)` match always wins (enables cross-provider auto-resolution for shared `file:` skills
 *    and disambiguates same-name project vs plugin/user skills).
 * 2. Never silently downgrades a `file:` identity to a weaker `native:`/`session:` identity or substitutes a
 *    different `file:` identity.
 * 3. When no `identity` was supplied (e.g. legacy mention), falls back to name + optional source with deterministic
 *    scope precedence (`repo/project > user > plugin > system`) if unambiguous.
 */
export function matchSkillDescriptor<H>(
  query: DraftSkillQuery,
  descriptors: readonly SkillDescriptor<H>[],
):
  | { status: "resolved"; descriptor: SkillDescriptor<H> }
  | { status: "missing" }
  | { status: "ambiguous"; pinnedIdentityMissing?: boolean } {
  const candidates = descriptors.filter((d) => d.kind === "skill" && d.name === query.name);
  if (candidates.length === 0) return { status: "missing" };

  if (query.identity) {
    const exact = candidates.find((c) => c.identity === query.identity);
    if (exact) return { status: "resolved", descriptor: exact };

    // Prevent silent substitution when caller pinned a `file:` identity and target has a different file or weak tier.
    const expectedTier = parseSkillIdentityTier(query.identity);
    if (expectedTier === "file") {
      return { status: "ambiguous", pinnedIdentityMissing: true };
    }
    // For non-file identities (native/session), reject downgrade; if target has a single matching-tier or stronger
    // candidate with matching source (when specified), reject cross-provider identity mismatch as ambiguous.
    const nonDowngraded = candidates.filter((c) => !isIdentityDowngrade(query.identity, c.identity));
    if (nonDowngraded.length === 0) return { status: "ambiguous", pinnedIdentityMissing: true };
    if (query.source) {
      const sameSource = nonDowngraded.filter((c) => c.source === query.source);
      if (sameSource.length === 1) return { status: "resolved", descriptor: sameSource[0]! };
    }
    return { status: "ambiguous", pinnedIdentityMissing: true };
  }

  // No identity supplied (e.g. legacy mention or pure name query): prefer exact source when supplied.
  if (query.source) {
    const sameSource = candidates.filter((c) => c.source === query.source);
    if (sameSource.length === 1) return { status: "resolved", descriptor: sameSource[0]! };
  }
  if (candidates.length === 1) return { status: "resolved", descriptor: candidates[0]! };

  // Multiple same-name candidates without identity: resolve by deterministic precedence if a unique winner exists.
  const sorted = [...candidates].toSorted((a, b) => sourceRank(a.source) - sourceRank(b.source));
  if (sourceRank(sorted[0]!.source) < sourceRank(sorted[1]!.source)) {
    return { status: "resolved", descriptor: sorted[0]! };
  }
  return { status: "ambiguous" };
}

/** Splits `text` into ordered `InputPart<H>[]` given validated, ordered, non-overlapping resolved mentions. */
export function splitInputParts<H>(
  text: string,
  resolved: readonly { mention: MessageSkillMention; descriptor: SkillDescriptor<H> }[],
): InputPart<H>[] {
  if (resolved.length === 0) {
    return text.length > 0 ? [{ kind: "text", text }] : [];
  }
  const parts: InputPart<H>[] = [];
  let cursor = 0;
  for (const item of resolved) {
    if (item.mention.start > cursor) {
      parts.push({ kind: "text", text: text.slice(cursor, item.mention.start) });
    }
    parts.push({ kind: "skill", mention: item.mention, descriptor: item.descriptor });
    cursor = item.mention.end;
  }
  if (cursor < text.length) {
    parts.push({ kind: "text", text: text.slice(cursor) });
  }
  return parts;
}

export function resolveDraftAgainstCommands(
  provider: ProviderId,
  commands: readonly NativeCommand[],
  mentions: readonly DraftSkillQuery[],
  error: string | null = null,
): ResolveDraftResult {
  const descriptors: SkillDescriptor<null>[] = commands
    .filter((c) => c.kind === "skill")
    .map((c) => ({
      name: c.name,
      description: c.description,
      kind: "skill",
      source: c.source ?? null,
      argumentHint: c.argumentHint,
      identity: c.identity ?? hashNativeSkillIdentity(provider, c.source ?? null, c.name),
      handle: null,
    }));
  const results: DraftSkillResolutionItem[] = mentions.map((query) => {
    const matched = matchSkillDescriptor(query, descriptors);
    if (matched.status === "resolved") {
      return { status: "resolved", command: toNativeCommand(matched.descriptor) };
    }
    return { status: matched.status };
  });
  return { results, error };
}

/** Resolves explicit skill mentions directly against a list of `SkillDescriptor`s (shared core). */
export function resolveMentionsAgainstSkills<H = unknown>(
  skills: readonly SkillDescriptor<H>[],
  text: string,
  mentions: readonly MessageSkillMention[] | undefined,
  options: { allowLegacySyntax?: boolean; discoveryError?: string | null } = {},
): ResolveTurnSkillsResult<H> {
  if (!mentions || mentions.length === 0) {
    return {
      ok: true,
      parts: text.length > 0 ? [{ kind: "text", text }] : [],
      resolved: [],
    };
  }

  const spanError = validateMessageSkillMentions(text, mentions, {
    allowLegacySyntax: options.allowLegacySyntax ?? true,
  });
  if (spanError !== null) {
    return {
      ok: false,
      failureKind: "skill_unavailable",
      issues: [{ index: 0, name: mentions[0]!.name, reason: "invalid_span", message: spanError }],
      error: spanError,
    };
  }

  const resolved: Array<{ mention: MessageSkillMention; descriptor: SkillDescriptor<H> }> = [];
  const issues: SkillResolutionIssue[] = [];

  for (let i = 0; i < mentions.length; i++) {
    const mention = mentions[i]!;
    const matched = matchSkillDescriptor(
      { name: mention.name, identity: mention.identity, source: mention.source },
      skills,
    );
    if (matched.status === "resolved") {
      resolved.push({ mention, descriptor: matched.descriptor });
    } else if (matched.status === "missing") {
      issues.push({
        index: i,
        name: mention.name,
        reason: "missing",
        message: `Skill "${mention.name}" is unavailable or disabled in the active workspace`,
      });
    } else {
      issues.push({
        index: i,
        name: mention.name,
        reason: "ambiguous",
        message: `Skill "${mention.name}" source does not match the active workspace; re-select it before sending`,
        ...(matched.pinnedIdentityMissing ? { pinnedIdentityMissing: true } : {}),
      });
    }
  }

  if (issues.length > 0) {
    const discoveryDiag = options.discoveryError?.trim() || null;
    // When discovery reported partial/incomplete errors and every unresolved mention was either absent or a pinned
    // identity not found in the partial catalog (never confirmed malformed or unpinned ambiguity), classify as
    // `skill_check_failed` while still refusing to substitute a same-name other file. Unrelated warnings never
    // block already-resolved skills.
    const isCheckFailure =
      discoveryDiag !== null &&
      issues.every((issue) => issue.reason === "missing" || issue.pinnedIdentityMissing === true);
    return {
      ok: false,
      failureKind: isCheckFailure ? "skill_check_failed" : "skill_unavailable",
      issues,
      error: isCheckFailure ? `${issues[0]!.message} (${discoveryDiag})` : issues[0]!.message,
      ...(discoveryDiag !== null ? { discoveryError: discoveryDiag } : {}),
    };
  }

  return {
    ok: true,
    parts: splitInputParts(text, resolved),
    resolved,
  };
}

/**
 * Stateless fallback resolution directly against a `SkillDiscovery` without allocating a duplicate `SkillCatalog`
 * or invalidation subscription (used only when an adapter session is called standalone without pre-resolved `parts`).
 */
export async function resolveMentionsWithDiscovery<H = unknown>(
  discovery: SkillDiscovery<H>,
  ctx: SkillDiscoveryContext,
  text: string,
  mentions: readonly MessageSkillMention[] | undefined,
  options: { allowLegacySyntax?: boolean } = {},
): Promise<ResolveTurnSkillsResult<H>> {
  if (!mentions || mentions.length === 0) {
    return {
      ok: true,
      parts: text.length > 0 ? [{ kind: "text", text }] : [],
      resolved: [],
    };
  }
  const baseline = await discovery.discoverWorkspace(ctx);
  let skills = baseline.skills;
  if (discovery.readSessionOverlay) {
    const overlay = ctx.nativeThreadId ? discovery.readSessionOverlay(ctx.cwd, ctx.nativeThreadId) : null;
    if (overlay !== null) {
      skills = discovery.mergeSessionOverlay
        ? discovery.mergeSessionOverlay(skills, overlay)
        : defaultMergeOverlay(skills, overlay);
    } else if (ctx.requireSessionOverlay) {
      throw new Error(`live session command catalog is unavailable for ${discovery.provider}`);
    }
  }
  return resolveMentionsAgainstSkills(skills, text, mentions, { ...options, discoveryError: baseline.error });
}

/**
 * Host central skill resolution service: validates explicit selections against `SkillCatalog`,
 * builds `InputPart<H>[]` for provider compilers, and serves `skills.resolveDraft` batch queries.
 */
export class SkillResolver {
  readonly #catalog: SkillCatalog;

  constructor(catalog: SkillCatalog) {
    this.#catalog = catalog;
  }

  get catalog(): SkillCatalog {
    return this.#catalog;
  }

  async resolveMentions<H = unknown>(
    provider: ProviderId,
    ctx: SkillDiscoveryContext,
    text: string,
    mentions: readonly MessageSkillMention[] | undefined,
    options: { allowLegacySyntax?: boolean } = {},
  ): Promise<ResolveTurnSkillsResult<H>> {
    if (!mentions || mentions.length === 0) {
      return {
        ok: true,
        parts: text.length > 0 ? [{ kind: "text", text }] : [],
        resolved: [],
      };
    }

    const spanError = validateMessageSkillMentions(text, mentions, {
      allowLegacySyntax: options.allowLegacySyntax ?? true,
    });
    if (spanError !== null) {
      return {
        ok: false,
        failureKind: "skill_unavailable",
        issues: [{ index: 0, name: mentions[0]!.name, reason: "invalid_span", message: spanError }],
        error: spanError,
      };
    }

    const { skills, error: discoveryError } = await this.#catalog.list<H>(provider, ctx);
    return resolveMentionsAgainstSkills(skills, text, mentions, { ...options, discoveryError });
  }

  async resolveDraft(
    provider: ProviderId,
    ctx: SkillDiscoveryContext,
    mentions: readonly DraftSkillQuery[],
  ): Promise<ResolveDraftResult> {
    const { skills, error } = await this.#catalog.list(provider, ctx);
    const results: DraftSkillResolutionItem[] = mentions.map((query) => {
      const matched = matchSkillDescriptor(query, skills);
      if (matched.status === "resolved") {
        return { status: "resolved", command: toNativeCommand(matched.descriptor) };
      }
      return { status: matched.status };
    });
    return { results, error };
  }
}
