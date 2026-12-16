// What the composer sent, as its document (tags and all), so ↑ brings a message back the way it was written:
// the message text alone cannot say where a tag began (a title may hold `「」` or a mention, the user
// may type the same marker). Kept in memory for the latest messages that had tags, not on disk: a deleted
// conversation's words must not stay behind. Without it (after a restart) ↑ shows the text as the user saw it,
// without tags; sent unchanged, it still goes as it went the first time (the composer sends the message's own text
// and references).

import type { MessageSkillMention } from "@suco/protocol";

/** Messages remembered at most: ↑ goes back through the loaded part of a conversation, not its whole history. */
export const SENT_DOCS_MAX = 200;

export interface SentDoc {
  /** The message's id (`thread.sendMessage`'s `messageId`, the id of its item). */
  id: string;
  /** The editor's JSON. */
  doc: unknown;
  /** What was sent from it: the text, referenced conversations, and selected skills. */
  text: string;
  references: readonly string[];
  skills?: readonly MessageSkillMention[];
}

function sameSkills(
  a: readonly MessageSkillMention[] | undefined,
  b: readonly MessageSkillMention[] | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.start !== y.start ||
      x.end !== y.end ||
      x.name !== y.name ||
      x.invocation.kind !== y.invocation.kind ||
      (x.invocation.source ?? null) !== (y.invocation.source ?? null) ||
      (x.invocation.kind === "skillFile" &&
        y.invocation.kind === "skillFile" &&
        x.invocation.path !== y.invocation.path)
    ) {
      return false;
    }
  }
  return true;
}

/** `list` with `entry` remembered (as the newest), the oldest dropped past `max`. */
export function rememberDoc(list: readonly SentDoc[], entry: SentDoc, max = SENT_DOCS_MAX): SentDoc[] {
  return [...list.filter((d) => d.id !== entry.id), entry].slice(-max);
}

/**
 * The document message `id` was sent as, if remembered and the message still is what was sent: a queued message
 * edited before it went (its text, or the references/skills the edit dropped) is not, so `null`.
 */
export function recalledDoc(
  list: readonly SentDoc[],
  id: string,
  text: string,
  references: readonly string[],
  skills?: readonly MessageSkillMention[],
): unknown {
  const found = list.find((d) => d.id === id);
  const same =
    found !== undefined &&
    found.text === text &&
    found.references.length === references.length &&
    found.references.every((r) => references.includes(r)) &&
    sameSkills(found.skills, skills);
  return same ? found.doc : null;
}

let docs: SentDoc[] = [];
export function clearSentDocs() {
  docs = [];
}

export function rememberSentDoc(
  id: string,
  doc: unknown,
  text: string,
  references: readonly string[],
  skills?: readonly MessageSkillMention[],
): void {
  docs = rememberDoc(docs, {
    id,
    doc,
    text,
    references: [...references],
    ...(skills !== undefined ? { skills: [...skills] } : {}),
  });
}

export function sentDoc(
  id: string,
  text: string,
  references: readonly string[],
  skills?: readonly MessageSkillMention[],
): unknown {
  return recalledDoc(docs, id, text, references, skills);
}
