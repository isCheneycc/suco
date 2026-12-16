// Pure draft skill resolution & repair when switching models, per-turn targets, or workspaces.
// No NSH imports so node:test covers every cross-provider, cross-workspace, and position edge case.
import {
  MESSAGE_SKILLS_MAX,
  type ModelInfo,
  type ModelSelection,
  type NativeCommand,
  type ProviderId,
  type Thread,
} from "@suco/protocol";
import type { ProviderCapabilities, ProviderSkillPosition, ProviderSkillPrefix } from "../../stores/providerMeta.ts";
import { parseSideCommand } from "../../stores/sideChat.ts";
import {
  type ComposerTag,
  type DocNode,
  leadingSkillTagIndices,
  moveSkillTagsToLeading,
  oneTurnModel,
  skillText,
  TAG_NODE,
  tagNode,
  turnOverrideFor,
} from "./composerText.ts";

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

/** Keep the command catalog and the scope of identity-less selections on the same receiving session. */
export function skillSessionTarget(main: SkillSession, routedToSide: boolean, side?: SkillSession) {
  const thread = routedToSide && side ? side : main;
  return {
    threadId: thread.id,
    projectId: thread.projectId,
    workspaceKey: `thread:${thread.id}:${thread.workspaceId ?? ""}:${thread.projectId ?? ""}`,
  };
}

export type SkillDraftIssueKind = "missing" | "ambiguous_source" | "leading_only" | "too_many";

export interface SkillDraftIssue {
  /** 0-based index among skill tags in document order. */
  index: number;
  name: string;
  kind: SkillDraftIssueKind;
}

export interface SkillResolutionTarget {
  provider: ProviderId;
  skillPrefix: ProviderSkillPrefix;
  skillPosition: ProviderSkillPosition;
  /** True when the draft's workspace is the same workspace where the skill tag was selected. */
  sameWorkspace: boolean;
  /** Individual pasted selections can originate outside the containing draft. */
  workspaceKey?: string;
  commandScope?: ProviderCapabilities["commandScope"];
  commands: readonly NativeCommand[];
}

export interface SkillReconcileResult {
  /** Updated document when one or more confirmed skill tags switched syntax; `null` when unchanged. */
  updatedDoc: DocNode | null;
  /** Unresolved or position-constrained skill tags that block sending until fixed or removed. */
  issues: SkillDraftIssue[];
}

function skillTagName(attrs: Record<string, unknown>): string {
  if (typeof attrs.skillName === "string" && attrs.skillName.length > 0) return attrs.skillName;
  if (typeof attrs.label === "string") return attrs.label.replace(/^[$/]/, "");
  return "";
}

function isEligibleSkill(command: NativeCommand, skillPrefix: ProviderSkillPrefix): boolean {
  return command.kind === "skill" || (command.kind === "skillFile" && skillPrefix === "/");
}

function sameAttrs(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = [
    "kind",
    "text",
    "label",
    "detail",
    "skillName",
    "skillKind",
    "skillSource",
    "skillPath",
    "skillIdentity",
    "skillProvider",
  ];
  return keys.every((k) => (a[k] ?? null) === (b[k] ?? null));
}

/**
 * Reconciles every inline `skill` tag in `doc` against the effective turn target's catalog:
 * - Only converts a tag automatically when the target catalog confirms it is the exact same skill
 *   (matching Host-computed `identity`, or same provider + same workspace + same kind/source/path without
 *   contradicting identity).
 * - Flags missing/disabled skills (`"missing"`), same-name skills whose identity/source cannot be confirmed
 *   (`"ambiguous_source"`), and native skills sitting mid-sentence when `skillPosition === "leading"` (`"leading_only"`).
 * - Never silently rewrites ambiguous/missing skills and never rearranges hand-typed text.
 */
export function reconcileDraftSkills(doc: DocNode, target: SkillResolutionTarget): SkillReconcileResult {
  const leadingIndices = leadingSkillTagIndices(doc);
  const eligible = target.commands.filter((c) => isEligibleSkill(c, target.skillPrefix));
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
      const originProvider =
        typeof attrs.skillProvider === "string" && attrs.skillProvider.length > 0
          ? (attrs.skillProvider as ProviderId)
          : null;
      const originKind = attrs.skillKind === "skillFile" ? "skillFile" : "skill";
      const originSource =
        typeof attrs.skillSource === "string" && attrs.skillSource.length > 0 ? attrs.skillSource : null;
      const originPath = typeof attrs.skillPath === "string" && attrs.skillPath.length > 0 ? attrs.skillPath : null;

      const byName = eligible.filter((c) => c.name === name);
      if (byName.length === 0) {
        issues.push({ index: idx, name, kind: "missing" });
        return node;
      }

      // 1. Cross-provider or cross-workspace confirmation via exact Host-computed file identity.
      let matched = identity !== null ? byName.find((c) => c.identity === identity) : undefined;
      // A pasted file always needs affirmative file identity. Identity-less native commands
      // (e.g. ACP) can only travel within their original session, never to/from a disk entry.
      if (!matched && attrs.pastedSkill === true) {
        if (
          identity === null &&
          originKind === "skill" &&
          originProvider === target.provider &&
          target.commandScope !== "project" &&
          target.workspaceKey &&
          attrs.skillWorkspace === target.workspaceKey
        ) {
          matched = byName.find((c) => c.kind === "skill" && c.source === originSource && !c.identity);
        }
      } else if (
        !matched &&
        originProvider === target.provider &&
        target.sameWorkspace &&
        (attrs.skillWorkspace == null || attrs.skillWorkspace === target.workspaceKey)
      ) {
        matched = byName.find(
          (c) =>
            c.kind === originKind &&
            (originSource === null || c.source === originSource) &&
            (originKind !== "skillFile" || (c.kind === "skillFile" && c.path === originPath && identity !== null)) &&
            !(identity !== null && c.identity && c.identity !== identity),
        );
      }

      if (!matched) {
        issues.push({ index: idx, name, kind: "ambiguous_source" });
        return node;
      }

      const nextKind = matched.kind === "skillFile" ? "skillFile" : "skill";
      if (target.skillPosition === "leading" && nextKind === "skill" && !leadingIndices.has(idx)) {
        issues.push({ index: idx, name, kind: "leading_only" });
        return node;
      }

      const nextText = matched.kind === "skillFile" ? `@${matched.path}` : skillText(target.skillPrefix, matched.name);
      const nextAttrs: Record<string, unknown> = {
        ...attrs,
        kind: "skill",
        text: nextText,
        label: matched.name,
        detail: matched.description || String(attrs.detail ?? ""),
        skillName: matched.name,
        skillKind: nextKind,
        skillSource: matched.source,
        skillPath: matched.kind === "skillFile" ? matched.path : null,
        // Never mint a disk-scanned file identity onto an originally identity-less ACP selection (R1-6).
        skillIdentity: identity !== null ? (matched.identity ?? identity) : null,
        skillProvider: target.provider,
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
 * When `skillPosition === "leading"` and the replacement is a native slash skill sitting outside the leading
 * command chain, moves only that replaced skill tag to the leading command zone if lossless.
 */
export function replaceSkillTag(
  doc: DocNode,
  skillIndex: number,
  nextTag: ComposerTag,
  skillPosition: ProviderSkillPosition = "anywhere",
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
  if (!replaced) return null;
  if (skillPosition === "leading" && nextTag.skillKind !== "skillFile") {
    const leading = leadingSkillTagIndices(nextDoc);
    if (!leading.has(skillIndex)) {
      const moved = moveSkillTagsToLeading(nextDoc, new Set([skillIndex]));
      if (moved) return moved;
    }
  }
  return nextDoc;
}
