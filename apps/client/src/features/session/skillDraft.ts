// Pure draft skill resolution & repair when switching models, per-turn targets, or workspaces.
// No NSH imports so node:test covers every cross-provider and cross-workspace edge case.
import {
  MESSAGE_SKILLS_MAX,
  type ModelInfo,
  type ModelSelection,
  type NativeCommand,
  type ProviderId,
  type RpcResult,
  type Thread,
} from "@suco/protocol/client";
import { parseSideCommand } from "../../stores/sideChat.ts";
import {
  type ComposerTag,
  type DocNode,
  oneTurnModel,
  skillText,
  TAG_NODE,
  tagNode,
  turnOverrideFor,
} from "../../stores/composerText.ts";

export interface EffectiveTurnTargetInput {
  /** Conversation's own model (or resolved home model). */
  own: ModelSelection | null;
  /** Whether the composer is in a main (non-side) thread where `/side` / `/btw` routes to a side chat. */
  inMainThread: boolean;
  /** Existing active side chat's model for this main thread, when one already exists. */
  existingSideModel?: ModelSelection | null;
  /** Explicit `"本轮 → X"` override currently set on the composer. */
  explicitOverride: ModelSelection | null;
  /** Model the unchanged `↑`-recalled message originally went to (when still recalled unchanged). */
  recalledSentTo?: ModelSelection | null;
  /** Whether the composer still shows an unchanged `↑`-recalled message. */
  isRecalledUnchanged: boolean;
  /** Current message text (for `/side` detection and `@model;reply` resolution). */
  text: string;
  /** Explicit model tag texts in the current document (`modelTagTexts(doc)`). */
  modelTags: readonly string[];
  catalogEntry: (provider: ProviderId, model: string) => ModelInfo | undefined;
  supportsUltracode: (provider: ProviderId) => boolean;
}

/**
 * Single source of truth for resolving the effective turn model and one-turn override used by:
 * - Composer `/` & `$` menus
 * - Draft skill reconciliation
 * - Composer `submit()`
 *
 * Ensures unchanged `↑` recall (`recalledSentTo`) and `/side` routing agree across validation and submission.
 */
export function resolveEffectiveTurnTarget(input: EffectiveTurnTargetInput): {
  model: ModelSelection | null;
  override: ModelSelection | null;
  routedToSide: boolean;
} {
  const { own } = input;
  if (!own) return { model: null, override: null, routedToSide: false };

  if (input.inMainThread && parseSideCommand(input.text) !== null) {
    return {
      model: input.existingSideModel ?? own,
      override: null,
      routedToSide: true,
    };
  }

  const set = turnOverrideFor(own, input.explicitOverride);
  const override = input.isRecalledUnchanged
    ? (set ?? turnOverrideFor(own, input.recalledSentTo ?? null))
    : oneTurnModel(own, set, input.text, input.modelTags, input.catalogEntry, input.supportsUltracode).model;

  return {
    model: override ?? own,
    override,
    routedToSide: false,
  };
}

type SkillSession = Pick<Thread, "id" | "workspaceId" | "projectId">;

/** Keep the command catalog and the scope of weak/pasted selections on the same receiving session. */
export function skillSessionTarget(main: SkillSession, routedToSide: boolean, side?: SkillSession) {
  const thread = routedToSide && side ? side : main;
  return {
    threadId: thread.id,
    projectId: thread.projectId,
    workspaceKey: `thread:${thread.id}:${thread.workspaceId ?? ""}:${thread.projectId ?? ""}`,
  };
}

export type SkillDraftIssueKind = "missing" | "ambiguous_source" | "too_many";

export interface SkillDraftIssue {
  /** 0-based index among skill tags in document order. */
  index: number;
  name: string;
  kind: SkillDraftIssueKind;
}

export interface DraftSkillQuery {
  name: string;
  identity?: string;
  source?: string | null;
}

export type DraftResolutionItem = RpcResult<"skills.resolveDraft">["results"][number];

export interface SkillResolutionTarget {
  provider: ProviderId;
  /** True when the draft's workspace is the same workspace where the skill tag was selected. */
  sameWorkspace: boolean;
  /** Individual pasted selections can originate outside the containing draft. */
  workspaceKey?: string;
  /** Optional batch resolution returned by Host `skills.resolveDraft` (index-aligned with skill tags in `doc`). */
  resolutions?: readonly DraftResolutionItem[] | null;
  /** Fallback catalog commands (used when `resolutions` is omitted, e.g. offline/project_required fallback or tests). */
  commands: readonly NativeCommand[];
}

export interface SkillReconcileResult {
  /** Updated document when one or more confirmed skill tags refreshed metadata; `null` when unchanged. */
  updatedDoc: DocNode | null;
  /** Unresolved skill tags that block sending until re-selected or removed. */
  issues: SkillDraftIssue[];
}

function skillTagName(attrs: Record<string, unknown>): string {
  if (typeof attrs.skillName === "string" && attrs.skillName.length > 0) return attrs.skillName;
  if (typeof attrs.label === "string") return attrs.label.replace(/^[$/]/, "");
  return "";
}

function sameAttrs(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = ["kind", "text", "label", "detail", "skillName", "skillSource", "skillIdentity"];
  return keys.every((k) => (a[k] ?? null) === (b[k] ?? null));
}

/** Extracts ordered draft skill queries matching `skills.resolveDraft` RPC params (capped at `MESSAGE_SKILLS_MAX`). */
export function extractDraftSkillQueries(doc: DocNode): DraftSkillQuery[] {
  const queries: DraftSkillQuery[] = [];
  const walk = (node: DocNode) => {
    if (queries.length >= MESSAGE_SKILLS_MAX) return;
    if (node.type === TAG_NODE && node.attrs?.kind === "skill") {
      const attrs = node.attrs;
      const name = skillTagName(attrs);
      const identity =
        typeof attrs.skillIdentity === "string" && attrs.skillIdentity.length > 0 ? attrs.skillIdentity : undefined;
      const source =
        typeof attrs.skillSource === "string" && attrs.skillSource.length > 0 ? attrs.skillSource : undefined;
      queries.push({
        name,
        ...(identity ? { identity } : {}),
        ...(source ? { source } : {}),
      });
      return;
    }
    for (const child of node.content ?? []) walk(child);
  };
  walk(doc);
  return queries;
}

function isPastedWeakCrossWorkspace(
  attrs: Record<string, unknown>,
  identity: string | null,
  workspaceKey: string | undefined,
): boolean {
  if (attrs.pastedSkill !== true) return false;
  if (identity !== null && identity.startsWith("file:")) return false;
  return !workspaceKey || attrs.skillWorkspace !== workspaceKey;
}

function matchLocally(
  attrs: Record<string, unknown>,
  name: string,
  identity: string | null,
  originSource: string | null,
  target: SkillResolutionTarget,
  eligible: readonly NativeCommand[],
): { status: "resolved"; command: NativeCommand } | { status: "missing" | "ambiguous_source" } {
  const byName = eligible.filter((c) => c.name === name);
  if (byName.length === 0) return { status: "missing" };

  if (identity !== null) {
    const exact = byName.find((c) => c.identity === identity);
    if (exact) return { status: "resolved", command: exact };
    // Never silently downgrade or swap a file-backed identity.
    if (identity.startsWith("file:")) return { status: "ambiguous_source" };
    // Weak native/session identity: only allow same-workspace, non-pasted (or same-workspace pasted) exact source match.
    if (
      !isPastedWeakCrossWorkspace(attrs, identity, target.workspaceKey) &&
      target.sameWorkspace &&
      (attrs.skillWorkspace == null || attrs.skillWorkspace === target.workspaceKey)
    ) {
      const sameSource = originSource ? byName.filter((c) => c.source === originSource) : byName;
      if (sameSource.length === 1 && (!sameSource[0]!.identity || !sameSource[0]!.identity.startsWith("file:"))) {
        return { status: "resolved", command: sameSource[0]! };
      }
    }
    return { status: "ambiguous_source" };
  }

  // Identity-less selection (e.g. recalled legacy message or untyped test fixture).
  if (attrs.pastedSkill === true) {
    if (target.workspaceKey && attrs.skillWorkspace === target.workspaceKey) {
      const same = byName.find((c) => (originSource === null || c.source === originSource) && !c.identity);
      if (same) return { status: "resolved", command: same };
    }
    return { status: "ambiguous_source" };
  }

  if (target.sameWorkspace && (attrs.skillWorkspace == null || attrs.skillWorkspace === target.workspaceKey)) {
    const candidates = originSource ? byName.filter((c) => c.source === originSource) : byName;
    if (candidates.length === 1) return { status: "resolved", command: candidates[0]! };
  }
  return { status: "ambiguous_source" };
}

/**
 * Reconciles every inline `skill` tag in `doc` against the effective turn target without changing text syntax
 * (always canonical `$name`) or moving tags:
 * - Prefers Host `skills.resolveDraft` batch results (`target.resolutions`) when available, falling back to
 *   local `target.commands` matching.
 * - Flags missing/disabled skills (`"missing"`), same-name skills whose identity/source cannot be confirmed
 *   (`"ambiguous_source"`), and counts above `MESSAGE_SKILLS_MAX` (`"too_many"`).
 * - Never silently rewrites ambiguous/missing skills and never rearranges hand-typed text.
 */
export function reconcileDraftSkills(doc: DocNode, target: SkillResolutionTarget): SkillReconcileResult {
  const eligible = target.commands.filter((c) => c.kind === "skill");
  const issues: SkillDraftIssue[] = [];
  let changed = false;
  let skillIndex = 0;

  const walk = (node: DocNode): DocNode => {
    if (node.type === TAG_NODE && node.attrs?.kind === "skill") {
      const idx = skillIndex++;
      const attrs = node.attrs;
      const name = skillTagName(attrs);
      if (idx >= MESSAGE_SKILLS_MAX) {
        issues.push({ index: idx, name, kind: "too_many" });
        return node;
      }
      const identity =
        typeof attrs.skillIdentity === "string" && attrs.skillIdentity.length > 0 ? attrs.skillIdentity : null;
      const originSource =
        typeof attrs.skillSource === "string" && attrs.skillSource.length > 0 ? attrs.skillSource : null;

      let matched: NativeCommand | undefined;
      if (target.resolutions && idx < target.resolutions.length) {
        const res = target.resolutions[idx]!;
        if (res.status === "missing") {
          issues.push({ index: idx, name, kind: "missing" });
          return node;
        }
        if (res.status === "ambiguous" || !res.command) {
          issues.push({ index: idx, name, kind: "ambiguous_source" });
          return node;
        }
        // Enforce weak-identity cross-workspace protection uniformly across Host batch resolution and local fallback:
        // only strong `file:` identities can auto-confirm across workspaces/pastes.
        const isStrongFileIdentity = identity !== null && identity.startsWith("file:");
        if (!isStrongFileIdentity) {
          if (
            isPastedWeakCrossWorkspace(attrs, identity, target.workspaceKey) ||
            !target.sameWorkspace ||
            (attrs.skillWorkspace != null && attrs.skillWorkspace !== target.workspaceKey) ||
            (attrs.pastedSkill === true && identity === null && Boolean(res.command.identity))
          ) {
            issues.push({ index: idx, name, kind: "ambiguous_source" });
            return node;
          }
        }
        matched = res.command;
      } else {
        const local = matchLocally(attrs, name, identity, originSource, target, eligible);
        if (local.status !== "resolved") {
          issues.push({ index: idx, name, kind: local.status });
          return node;
        }
        matched = local.command;
      }

      const nextAttrs: Record<string, unknown> = {
        ...attrs,
        kind: "skill",
        text: skillText(matched.name),
        label: matched.name,
        detail: matched.description || String(attrs.detail ?? ""),
        skillName: matched.name,
        skillSource: matched.source,
        // Never forge a file identity onto an originally identity-less selection (R1-6).
        skillIdentity: identity !== null ? (matched.identity ?? identity) : null,
      };
      if (!sameAttrs(attrs, nextAttrs)) {
        changed = true;
        return { ...node, attrs: nextAttrs };
      }
      return node;
    }
    if (!node.content) return node;
    let childrenChanged = false;
    const nextContent = node.content.map((child) => {
      const mapped = walk(child);
      if (mapped !== child) childrenChanged = true;
      return mapped;
    });
    return childrenChanged ? { ...node, content: nextContent } : node;
  };

  const nextDoc = walk(doc);
  return { updatedDoc: changed ? nextDoc : null, issues };
}

/** Removes the skill tags at the specified 0-based skill-tag indices while keeping surrounding text intact. */
export function removeSkillTags(doc: DocNode, indices: ReadonlySet<number>): DocNode {
  if (indices.size === 0) return doc;
  let skillIdx = 0;
  const walk = (node: DocNode): DocNode | null => {
    if (node.type === TAG_NODE && node.attrs?.kind === "skill") {
      const idx = skillIdx++;
      return indices.has(idx) ? null : node;
    }
    if (!node.content) return node;
    const nextContent: DocNode[] = [];
    for (const child of node.content) {
      const mapped = walk(child);
      if (mapped !== null) nextContent.push(mapped);
    }
    return { ...node, content: nextContent };
  };
  return walk(doc) ?? { type: "doc", content: [{ type: "paragraph" }] };
}

/**
 * Replaces the single inline `skill` tag at 0-based `skillIndex` in place with `nextTag`, preserving all other
 * tags and surrounding text. Returns `null` if `skillIndex` is not found in `doc` or if `expectedName` is
 * provided and the tag at `skillIndex` no longer matches that skill name (guarding against async index shifts).
 */
export function replaceSkillTag(
  doc: DocNode,
  skillIndex: number,
  nextTag: ComposerTag,
  expectedName?: string,
): DocNode | null {
  let idx = 0;
  let replaced = false;
  const walk = (node: DocNode): DocNode => {
    if (node.type === TAG_NODE && node.attrs?.kind === "skill") {
      const current = idx++;
      if (current === skillIndex) {
        if (expectedName !== undefined && skillTagName(node.attrs) !== expectedName) {
          return node;
        }
        replaced = true;
        return tagNode(nextTag);
      }
      return node;
    }
    if (!node.content) return node;
    let changed = false;
    const nextContent = node.content.map((child) => {
      const mapped = walk(child);
      if (mapped !== child) changed = true;
      return mapped;
    });
    return changed ? { ...node, content: nextContent } : node;
  };
  const nextDoc = walk(doc);
  return replaced ? nextDoc : null;
}
