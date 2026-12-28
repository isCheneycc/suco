import { homedir } from "node:os";
import { type MessageSkillMention, type ProviderId, validateMessageSkillMentions } from "@suco/protocol";
import type { SkillCatalog } from "./catalog.ts";
import type { InputPart, SkillDescriptor, SkillDiscovery, SkillDiscoveryContext } from "./contract.ts";
import { redactSkillPaths } from "./identity.ts";

type Selection = Pick<MessageSkillMention, "name" | "source" | "identity">;

/** Pinned selections require an exact match. Only legacy selections may rely on provider precedence. */
export function matchSkillDescriptor<H>(
  query: Selection,
  descriptors: readonly SkillDescriptor<H>[],
): SkillDescriptor<H> | undefined {
  const candidates = descriptors.filter((d) => d.kind === "skill" && d.name === query.name);
  if (query.identity) return candidates.find((d) => d.identity === query.identity);
  const eligible = query.source ? candidates.filter((d) => d.source === query.source) : candidates;
  if (eligible.length < 2) return eligible[0];
  const [first, second] = eligible.toSorted((a, b) => (a.precedence ?? Infinity) - (b.precedence ?? Infinity));
  return (first!.precedence ?? Infinity) < (second!.precedence ?? Infinity) ? first : undefined;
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

/**
 * Only split around confirmed selections. The untouched slices include any unresolved mentions,
 * punctuation and whitespace. Validation and delivery authorization are outside the discovery catch.
 */
export async function resolveMentionsWithDiscovery<H>(
  discovery: SkillDiscovery<H> | undefined,
  ctx: SkillDiscoveryContext,
  text: string,
  mentions: readonly MessageSkillMention[] | undefined,
): Promise<InputPart<H>[]> {
  if (!mentions?.length) return splitInputParts(text, []);
  const invalid = validateMessageSkillMentions(text, mentions, { allowLegacySyntax: true });
  if (invalid !== null) throw new Error(invalid);
  if (!discovery) return splitInputParts(text, []);

  let listing;
  try {
    listing = await discovery.discover({ ...ctx, fresh: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[skills] ${discovery.provider} discovery failed: ${redactSkillPaths(message, [ctx.cwd, ctx.home ?? homedir()])}`,
    );
    return splitInputParts(text, []);
  }
  if (listing.error) {
    console.warn(
      `[skills] ${discovery.provider} incomplete discovery: ${redactSkillPaths(listing.error, [ctx.cwd, ctx.home ?? homedir()])}`,
    );
  }
  const confirmed = mentions.flatMap((mention) => {
    const descriptor = matchSkillDescriptor(mention, listing.skills);
    return descriptor ? [{ mention, descriptor }] : [];
  });
  return splitInputParts(text, confirmed);
}

/** Execution uses fresh provider evidence, never a cached or in-flight menu preview. */
export class SkillResolver {
  readonly #catalog: SkillCatalog;

  constructor(catalog: SkillCatalog) {
    this.#catalog = catalog;
  }

  resolveMentions<H = unknown>(
    provider: ProviderId,
    ctx: SkillDiscoveryContext,
    text: string,
    mentions: readonly MessageSkillMention[] | undefined,
  ): Promise<InputPart<H>[]> {
    return resolveMentionsWithDiscovery(this.#catalog.discovery<H>(provider), ctx, text, mentions);
  }
}
