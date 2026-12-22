// The plugins each thread's sessions loaded (`LiveSession.plugins`), kept apart from the sessions: a closed session
// leaves the live sessions, while what it loaded still tells the rules tab what the thread's project brings.
import type { LiveSession, Plugin, ProviderId } from "@suco/protocol/client";

export type SessionPlugins = ReadonlyMap<string, NonNullable<LiveSession["plugins"]>>;

/** `kept` with what `sessions` report; a session that reports none keeps what its thread had. */
export function withSessionPlugins(kept: SessionPlugins, sessions: readonly LiveSession[]): SessionPlugins {
  const next = new Map(kept);
  for (const session of sessions) if (session.plugins) next.set(session.threadId, session.plugins);
  return next;
}

/**
 * The plugins to show for a thread on `provider`: those its last session of that provider loaded, else the
 * provider's own list (`reported`, Claude's from the user's settings alone); `null` when neither is known.
 */
export function pluginsFor(
  kept: SessionPlugins,
  threadId: string,
  provider: ProviderId,
  reported: readonly Plugin[] | null,
): readonly Plugin[] | null {
  const session = kept.get(threadId);
  return session?.provider === provider ? session.list : reported;
}
