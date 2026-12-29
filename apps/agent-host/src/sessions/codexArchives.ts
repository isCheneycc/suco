import { isCodexLockError, RearchiveRefusedError } from "../harnesses/codex/archive.ts";
import { CodexAdapter } from "../harnesses/codex/adapter.ts";
import type { ProviderRegistry } from "../harnesses/registry.ts";
import type { ArchiveIntent, CodexArchives } from "../orchestration/codexArchives.ts";
import { EffectDeferred, EffectPermanentError, type EffectHandler } from "../orchestration/effects.ts";
import { isProviderUnavailableAdmissionError } from "./providerAdmission.ts";

export function codexArchiveHandler(
  archives: CodexArchives,
  providers: ProviderRegistry,
  release: (threadId: string, nativeThreadId: string) => Promise<void>,
  now: () => number = Date.now,
): EffectHandler {
  const adapter = providers.adapter("codex");
  const releaseOwners = async (nativeThreadId: string) => {
    for (const tid of archives.owners(nativeThreadId)) await release(tid, nativeThreadId);
  };
  if (adapter instanceof CodexAdapter) {
    adapter.archiveOwnership = archives;
    adapter.releaseIdleNative = releaseOwners;
  }
  function wait(reason: string): never {
    throw new EffectDeferred(reason, { availableAt: now() + 30_000, maxWaitMs: Infinity });
  }
  return async (payload, { effectId }) => {
    const intent = payload as ArchiveIntent;
    const id = intent.nativeThreadId;
    const hasActiveSession =
      adapter instanceof CodexAdapter ? (nativeId: string) => adapter.hasActiveSession(nativeId) : undefined;
    function checkCurrent(expectedIdentity?: number) {
      const check = archives.check(effectId, intent, { hasActiveSession });
      if (check === "obsolete") return false;
      if (check === "busy") wait("Codex conversation still in use");
      if (providers.snapshot("codex")?.status.state !== "ready") wait("Codex not ready");
      try {
        providers.assertAdmission("codex", expectedIdentity);
      } catch (error) {
        if (isProviderUnavailableAdmissionError(error)) wait("Codex not ready");
        throw error;
      }
      return true;
    }
    if (!checkCurrent()) return;
    if (!(adapter instanceof CodexAdapter)) wait("Codex archive support unavailable");
    let settled = false;
    let obsolete = false;
    try {
      await providers.withOperation("codex", async () => {
        const expectedIdentity = providers.identityEpoch("codex");
        const current = () => checkCurrent(expectedIdentity);
        if (!current()) {
          obsolete = true;
          return;
        }
        settled = await adapter.syncArchive(
          id,
          intent.reason !== "restore",
          current,
          () => (intent.reason === "rearchive" ? releaseOwners(id) : release(intent.threadId, id)),
          intent.reason === "rearchive"
            ? {
                claimOwnership: intent.hadOwnership,
                expectedFingerprint: intent.fingerprint ?? null,
                requireFingerprint: true,
              }
            : undefined,
        );
      });
    } catch (error) {
      if (error instanceof RearchiveRefusedError) {
        throw new EffectPermanentError(error.message, { cause: error });
      }
      if (isProviderUnavailableAdmissionError(error)) wait(error.message);
      if (providers.snapshot("codex")?.status.state !== "ready") wait("Codex not ready");
      if (error instanceof Error && isCodexLockError(error)) wait(error.message);
      throw error;
    }
    if (obsolete) return;
    if (!settled) wait("Codex has unfinished work");
    if (intent.reason !== "rearchive") archives.forgetDetached(id);
  };
}
