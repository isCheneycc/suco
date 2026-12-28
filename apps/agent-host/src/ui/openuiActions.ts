// Purpose-built Host action declaration verifier for OpenUI fences.
// Encapsulates fence eligibility (shared 4-block budget, closure, v1 format version) and static AST
// `SubmitButton` authorization so orchestration layers (`conversationDecider.ts`) never depend on
// OpenUI AST or `@openuidev/lang-core` SDK details.

import { isSafeUiActionId } from "@suco/protocol";
import { OPENUI_FENCE_LANGUAGE, scanNativeUiCandidateFences } from "@suco/shared";
import { extractAuthorizedOpenUiSubmitActions } from "./openuiAst.ts";

export type OpenUiFenceSubmitValidationResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Verifies that an assistant message's ```` ```openui ```` fence at `blockIndex` is closed, within the shared
 * 4-block native UI budget, of supported format version (v1), within 64 KiB, and strictly declares `actionId`
 * on a unique reachable `SubmitButton`.
 */
export function validateOpenUiFenceSubmitAction(
  assistantText: string,
  blockIndex: number,
  actionId: string,
): OpenUiFenceSubmitValidationResult {
  if (!isSafeUiActionId(actionId)) {
    return { ok: false, reason: "invalid_action_id" };
  }
  if (!Number.isInteger(blockIndex) || blockIndex < 0) {
    return { ok: false, reason: "openui_fence_not_found" };
  }
  const candidates = scanNativeUiCandidateFences(assistantText);
  const match = candidates.find(
    (entry) => entry.kind === OPENUI_FENCE_LANGUAGE && entry.occurrenceIndex === blockIndex,
  );
  if (!match) {
    return { ok: false, reason: "openui_fence_not_found" };
  }
  if (!match.withinBudget) {
    return { ok: false, reason: "openui_fence_over_budget" };
  }
  if (!match.segment.closed) {
    return { ok: false, reason: "openui_fence_unclosed" };
  }
  if (match.openUiVersion?.kind !== "supported") {
    return { ok: false, reason: "openui_fence_unsupported_version" };
  }
  const code = match.segment.body.join("\n");
  const analysis = extractAuthorizedOpenUiSubmitActions(code);
  if (!analysis.ok) {
    return { ok: false, reason: analysis.reason ?? "openui_ast_invalid" };
  }
  if (!analysis.authorizedActionIds.has(actionId)) {
    return { ok: false, reason: "openui_action_not_declared" };
  }
  return { ok: true };
}
