// Grok Build skill/command discovery (via `grok inspect --json` + ACP overlay) and native input compiler.
import { realpath } from "node:fs/promises";
import type { NativeCommand, RuleFile } from "@suco/protocol";
import { readRegular } from "../../resources/files.ts";
import {
  type CompiledTurnInput,
  type NativeInputCompiler,
  type SkillDescriptor,
  type SkillDiscovery,
  type SkillDiscoveryContext,
  type SkillDiscoveryResult,
  type SkillInvalidationScope,
} from "../../skills/contract.ts";
import { hashNativeSkillIdentity, skillFileIdentity } from "../../skills/identity.ts";
import {
  numberedImages,
  renderHandoff,
  type TurnAttachment,
  withFileAttachments,
  withHandoff,
  withSidePreface,
} from "../contract.ts";
import { normalizeTrustFolderPath } from "../workspaceTrustPath.ts";
import type { GrokPromptContentBlock } from "./protocol.ts";

export interface BuildGrokPromptOptions {
  /** Suco MCP / collaboration instructions attached once per session (never contains the bearer token). */
  sucoInstructions?: string | null;
  /** Random per-session MCP server name registered for Suco in this Grok session. */
  sucoServerName?: string | null;
  /** Side-chat preface attached once before the first side-chat message via `withSidePreface`. */
  sidePreface?: string | null;
  /** Injectable image reader for tests (defaults to `readRegular`). */
  readImage?: (path: string, expected?: TurnAttachment["expected"]) => Uint8Array;
}

export interface GrokInspectSkill {
  name: string;
  description: string;
  source: {
    type: string;
    path?: string | null;
    plugin?: string | null;
  };
  userInvocable: boolean;
  collidesWith?: string | null;
  invocableAs?: string | null;
}

export interface GrokInspectInstruction {
  path: string;
  scope: string;
  fileType?: string | null;
}

export interface GrokInspectResult {
  cwd: string | null;
  projectRoot: string | null;
  projectTrusted: boolean;
  projectInstructions: GrokInspectInstruction[];
  skills: GrokInspectSkill[];
}

export type GrokSkillHandle =
  | { kind: "skill"; slashCommand: string; path: string | null }
  | { kind: "command"; slashCommand: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** Parses and validates `grok --no-auto-update inspect --json` stdout without trimming legal path characters. */
export function parseGrokInspectJson(rawText: string): GrokInspectResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error("grok inspect --json returned invalid JSON", { cause: error });
  }
  if (!isObj(parsed)) {
    throw new Error("grok inspect --json returned a non-object payload");
  }
  if (typeof parsed.projectTrusted !== "boolean") {
    throw new Error("grok inspect --json is missing boolean projectTrusted");
  }
  if (parsed.projectRoot !== null && parsed.projectRoot !== undefined && typeof parsed.projectRoot !== "string") {
    throw new Error("grok inspect --json returned an invalid projectRoot");
  }
  if (parsed.cwd !== null && parsed.cwd !== undefined && typeof parsed.cwd !== "string") {
    throw new Error("grok inspect --json returned an invalid cwd");
  }
  if (!Array.isArray(parsed.skills)) {
    throw new Error("grok inspect --json is missing skills array");
  }
  if (!Array.isArray(parsed.projectInstructions)) {
    throw new Error("grok inspect --json is missing projectInstructions array");
  }

  const skills: GrokInspectSkill[] = [];
  for (const entry of parsed.skills) {
    if (!isObj(entry)) continue;
    const name = str(entry.name)?.trim();
    if (!name) continue;
    const rawSource = isObj(entry.source) ? entry.source : {};
    const sourceType = str(rawSource.type)?.trim() || "grok";
    const sourcePath = typeof rawSource.path === "string" && rawSource.path.length > 0 ? rawSource.path : null;
    const plugin = str(rawSource.plugin)?.trim() ?? str(rawSource.name)?.trim() ?? null;
    const invocableAs = str(entry.invocableAs)?.trim() || null;
    const collidesWith = str(entry.collidesWith)?.trim() || null;
    skills.push({
      name,
      description: str(entry.description) ?? "",
      source: { type: sourceType, path: sourcePath, ...(plugin ? { plugin } : {}) },
      userInvocable: entry.userInvocable !== false,
      ...(collidesWith ? { collidesWith } : {}),
      ...(invocableAs ? { invocableAs } : {}),
    });
  }

  const projectInstructions: GrokInspectInstruction[] = [];
  for (const entry of parsed.projectInstructions) {
    if (!isObj(entry)) continue;
    const path = typeof entry.path === "string" && entry.path.length > 0 ? entry.path : null;
    if (!path) continue;
    const scope = str(entry.scope)?.trim() || "project";
    const fileType = str(entry.fileType)?.trim() || null;
    projectInstructions.push({ path, scope, ...(fileType ? { fileType } : {}) });
  }

  return {
    cwd: typeof parsed.cwd === "string" && parsed.cwd.length > 0 ? normalizeTrustFolderPath(parsed.cwd) : null,
    projectRoot:
      typeof parsed.projectRoot === "string" && parsed.projectRoot.length > 0
        ? normalizeTrustFolderPath(parsed.projectRoot)
        : null,
    projectTrusted: parsed.projectTrusted,
    projectInstructions,
    skills,
  };
}

/** Maps `grok inspect --json`'s `projectInstructions` to Suco `RuleFile[]`, canonicalizing on-disk path casing. */
export async function grokRuleFilesFromInspect(inspect: GrokInspectResult, cwd: string | null): Promise<RuleFile[]> {
  const seen = new Set<string>();
  const files: RuleFile[] = [];
  for (const item of inspect.projectInstructions) {
    const lowerScope = item.scope.toLowerCase();
    const scope: "project" | "user" = lowerScope === "global" || lowerScope === "user" ? "user" : "project";
    if (cwd === null && scope === "project") continue;
    const canonicalPath = await realpath(item.path).catch(() => item.path);
    const key = `${scope}\0${canonicalPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    files.push({ path: canonicalPath, scope, providers: ["grok"] });
  }
  return files;
}

const PROJECT_SOURCE_TYPES = new Set(["project", "local", "repo", "workspace"]);

function sourceLabelOf(source: GrokInspectSkill["source"]): string {
  const type = source.type.toLowerCase();
  if (PROJECT_SOURCE_TYPES.has(type)) return "project";
  if (type === "user") return "user";
  if (type === "bundled" || type === "builtin") return "bundled";
  if (type === "plugin") return source.plugin || "plugin";
  return source.type;
}

function sourcePrecedence(sourceType: string): number {
  const type = sourceType.toLowerCase();
  if (PROJECT_SOURCE_TYPES.has(type)) return 1;
  if (type === "user") return 2;
  if (type === "bundled" || type === "builtin") return 4;
  return 3;
}

function stripBundledPrefix(name: string): string | null {
  if (name.startsWith("bundled:")) return name.slice("bundled:".length);
  if (name.startsWith("builtin:")) return name.slice("builtin:".length);
  return null;
}

/** Converts `grok inspect --json` skills into ordered `SkillDescriptor<GrokSkillHandle>[]`. */
export async function grokInspectSkillsToDescriptors(
  inspectSkills: readonly GrokInspectSkill[],
  options: { globalOnly: boolean },
): Promise<SkillDescriptor<GrokSkillHandle>[]> {
  const candidates: Array<{ skill: GrokInspectSkill; source: string; precedence: number; index: number }> = [];
  for (let i = 0; i < inspectSkills.length; i++) {
    const skill = inspectSkills[i]!;
    if (skill.userInvocable === false) continue;
    const rawType = skill.source.type.toLowerCase();
    if (options.globalOnly && PROJECT_SOURCE_TYPES.has(rawType)) continue;
    candidates.push({
      skill,
      source: sourceLabelOf(skill.source),
      precedence: sourcePrecedence(rawType),
      index: i,
    });
  }

  candidates.sort((a, b) => a.precedence - b.precedence || a.index - b.index);

  const seen = new Set<string>();
  const descriptors: SkillDescriptor<GrokSkillHandle>[] = [];
  for (const { skill, source, precedence } of candidates) {
    const path = skill.source.path ?? null;
    const identity = path ? await skillFileIdentity(path) : hashNativeSkillIdentity("grok", source, skill.name);
    const dedupKey = `${skill.name}\0${identity}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const slashCommand = skill.invocableAs?.trim() || skill.name;
    descriptors.push({
      name: skill.name,
      description: skill.description,
      argumentHint: null,
      kind: "skill",
      source,
      identity,
      precedence,
      handle: { kind: "skill", slashCommand, path },
    });
  }
  return descriptors;
}

function pushIndex(map: Map<string, number[]>, key: string, idx: number): void {
  const list = map.get(key);
  if (list) list.push(idx);
  else map.set(key, [idx]);
}

/**
 * Merges ACP `availableCommands` (from active session `available_commands_update` or cached
 * `initialize._meta.availableCommands`) onto passive `grok inspect --json` skills:
 * - Commands matching an inspect skill by exact `slashCommand`, by `bundled:`/`builtin:` prefix mapping, or by
 *   direct non-aliased `name` (`handle.slashCommand === name`) enrich that skill without duplicating it.
 * - When an inspect skill has an explicit collision alias (`invocableAs` differing from `name`, e.g. `imagine` ->
 *   `bundled:imagine`), an unprefixed native command `/imagine` is preserved as `kind: "command"` rather than
 *   swallowed by the aliased skill.
 */
export function mergeGrokOverlay(
  baseline: readonly SkillDescriptor<GrokSkillHandle>[],
  overlay: readonly NativeCommand[],
): SkillDescriptor<GrokSkillHandle>[] {
  const skills = baseline.map((item) => ({ ...item }));
  const bySlash = new Map<string, number[]>();
  const byDirectName = new Map<string, number[]>();
  const bundledByName = new Map<string, number[]>();

  for (let i = 0; i < skills.length; i++) {
    const item = skills[i]!;
    pushIndex(bySlash, item.handle.slashCommand, i);
    // Only register direct unprefixed name matching when the skill does not carry a separate collision alias.
    if (item.handle.slashCommand === item.name) {
      pushIndex(byDirectName, item.name, i);
    }
    if (item.source === "bundled" || item.source === "builtin" || stripBundledPrefix(item.handle.slashCommand)) {
      pushIndex(bundledByName, item.name, i);
    }
  }

  const commands: SkillDescriptor<GrokSkillHandle>[] = [];
  const seenCommands = new Set<string>();

  for (const cmd of overlay) {
    const stripped = stripBundledPrefix(cmd.name);
    const matchedIndices =
      bySlash.get(cmd.name) ??
      (stripped !== null ? (bundledByName.get(stripped) ?? byDirectName.get(stripped)) : undefined) ??
      byDirectName.get(cmd.name);

    if (matchedIndices && matchedIndices.length > 0) {
      for (const idx of matchedIndices) {
        const current = skills[idx]!;
        skills[idx] = {
          ...current,
          description: current.description || cmd.description,
          argumentHint: current.argumentHint ?? cmd.argumentHint,
        };
      }
      continue;
    }

    if (seenCommands.has(cmd.name)) continue;
    seenCommands.add(cmd.name);
    const source = cmd.source ?? "grok";
    commands.push({
      name: cmd.name,
      description: cmd.description,
      argumentHint: cmd.argumentHint,
      kind: "command",
      source,
      identity: cmd.identity ?? hashNativeSkillIdentity("grok", source, cmd.name),
      handle: { kind: "command", slashCommand: cmd.name },
    });
  }

  return [...skills, ...commands];
}

export interface GrokSessionCommandsSnapshot {
  commands: readonly NativeCommand[] | null;
  /** True only once the active session has pushed `available_commands_update`. */
  confirmed: boolean;
}

export interface GrokSkillDiscoveryOptions {
  runInspect: (cwd: string | null, options: { fresh?: boolean; home?: string }) => Promise<GrokInspectResult>;
  readSessionCommands: (cwd: string | null, nativeThreadId: string) => GrokSessionCommandsSnapshot | null;
  readInitCommands?: () => readonly NativeCommand[] | null;
  home?: string;
}

export class GrokSkillDiscovery implements SkillDiscovery<GrokSkillHandle> {
  readonly provider = "grok" as const;
  readonly #runInspect: GrokSkillDiscoveryOptions["runInspect"];
  readonly #readSessionCommands: GrokSkillDiscoveryOptions["readSessionCommands"];
  readonly #readInitCommands: GrokSkillDiscoveryOptions["readInitCommands"];
  readonly #home: string | undefined;
  readonly #listeners = new Set<(scope: SkillInvalidationScope) => void>();

  constructor(options: GrokSkillDiscoveryOptions) {
    this.#runInspect = options.runInspect;
    this.#readSessionCommands = options.readSessionCommands;
    this.#readInitCommands = options.readInitCommands;
    this.#home = options.home;
  }

  notifyInvalidated(scope: SkillInvalidationScope = {}): void {
    for (const listener of this.#listeners) listener(scope);
  }

  onInvalidate(listener: (scope: SkillInvalidationScope) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async discover(ctx: SkillDiscoveryContext): Promise<SkillDiscoveryResult<GrokSkillHandle>> {
    const globalOnly = ctx.cwd === null || Boolean(ctx.scratch);
    const inspectCwd = globalOnly ? null : ctx.cwd;
    const inspect = await this.#runInspect(inspectCwd, {
      fresh: ctx.fresh,
      home: ctx.home ?? this.#home,
    });
    const baseline = await grokInspectSkillsToDescriptors(inspect.skills, { globalOnly });

    // In scratch/global mode, never merge session `available_commands_update` (which does not tag whether
    // a command came from a project skill or collides with a global alias). Only merge process-global
    // `initialize._meta.availableCommands`.
    const sessionSnap =
      !globalOnly && ctx.nativeThreadId ? this.#readSessionCommands(ctx.cwd, ctx.nativeThreadId) : null;
    const initCommands = this.#readInitCommands?.() ?? null;
    const overlay = globalOnly ? initCommands : (sessionSnap?.commands ?? initCommands);
    const hasConfirmedOverlay = globalOnly ? initCommands !== null : sessionSnap?.confirmed === true;

    const merged = overlay ? mergeGrokOverlay(baseline, overlay) : baseline;
    return {
      skills: merged,
      error: null,
      ...(!hasConfirmedOverlay ? { pendingSession: true } : {}),
    };
  }
}

/**
 * Grok Build native input compiler (single source of truth shared by `GrokSession` and `buildGrokPromptBlocks`):
 * - All-leading skills followed by end-of-input or whitespace: compiled in-place as `/<slashCommand>` chain in
 *   block 0 (supporting collision aliases like `imagine` -> `/bundled:imagine`), with Suco context trailing.
 * - Mid-sentence skills (or non-whitespace immediately following a leading skill) when user text does not start
 *   with `/`: block 0 carries deduplicated `/<slashCommand>` chain, block 1 carries the user sentence, and Suco
 *   context trails.
 * - No resolved skills: leading `/` stays in block 0 with trailing Suco context; plain text places `sucoNote`
 *   before user text + `conflictReminder` + `sidePreface` + `handoff` + file attachments.
 */
export class GrokInputCompiler implements NativeInputCompiler<GrokSkillHandle, GrokPromptContentBlock[]> {
  readonly provider = "grok" as const;

  compile(input: CompiledTurnInput<GrokSkillHandle>, options: BuildGrokPromptOptions = {}): GrokPromptContentBlock[] {
    const { userText, parts, envelope } = input;
    const readImage = options.readImage ?? readRegular;
    const skillParts = parts.filter((p): p is Extract<(typeof parts)[number], { kind: "skill" }> => p.kind === "skill");

    const sucoNote = options.sucoInstructions?.trim()
      ? options.sucoServerName
        ? `${options.sucoInstructions.trim()}\n\nNote: Suco's MCP server is registered in this session as "${options.sucoServerName}".`
        : options.sucoInstructions.trim()
      : null;

    const sidePrefaces: string[] = [];
    if (envelope.sidePreface) {
      for (const p of envelope.sidePreface) {
        if (p?.trim()) sidePrefaces.push(p);
      }
    }
    if (options.sidePreface?.trim() && !sidePrefaces.includes(options.sidePreface)) {
      sidePrefaces.push(options.sidePreface);
    }

    const blocks: GrokPromptContentBlock[] = [];
    const appendTrailingContextAndFiles = () => {
      const contextParts: string[] = [];
      if (sucoNote) contextParts.push(sucoNote);
      for (const p of sidePrefaces) contextParts.push(p);
      if (envelope.conflictReminder) contextParts.push(envelope.conflictReminder);
      if (envelope.handoff) contextParts.push(renderHandoff(envelope.handoff));
      if (contextParts.length > 0) {
        blocks.push({
          type: "text",
          text: `=== Suco context (applies to the request above) ===\n${contextParts.join("\n\n")}`,
        });
      }
      const filesText = withFileAttachments("", envelope.attachments);
      if (filesText) blocks.push({ type: "text", text: filesText });
    };

    const slashOf = (part: Extract<(typeof parts)[number], { kind: "skill" }>): string =>
      part.descriptor.handle.slashCommand || part.descriptor.name;

    const isAllLeadingSkills = (): boolean => {
      if (skillParts.length === 0) return false;
      if (parts.length === 0 || parts[0]?.kind !== "skill") return false;
      const lastSkillIdx = parts.findLastIndex((p) => p.kind === "skill");
      for (let i = 0; i <= lastSkillIdx; i++) {
        const part = parts[i]!;
        if (i > 0 && part.kind === "skill" && parts[i - 1]!.kind === "skill") return false;
        if (part.kind === "text" && !/^[ \t]+$/.test(part.text)) return false;
      }
      let trailingText = "";
      for (let i = lastSkillIdx + 1; i < parts.length; i++) {
        const part = parts[i]!;
        if (part.kind === "text") trailingText += part.text;
      }
      if (trailingText.length > 0 && !/^\s/.test(trailingText)) return false;
      return true;
    };

    if (skillParts.length === 0) {
      if (userText.startsWith("/")) {
        blocks.push({ type: "text", text: userText });
        appendTrailingContextAndFiles();
      } else {
        if (sucoNote) {
          blocks.push({ type: "text", text: `=== Suco context ===\n${sucoNote}` });
        }
        let text = userText;
        if (envelope.conflictReminder) {
          text = text ? `${envelope.conflictReminder}\n\n${text}` : envelope.conflictReminder;
        }
        if (sidePrefaces.length > 0) {
          text = withSidePreface(text, sidePrefaces);
        }
        text = withHandoff(text, envelope.handoff);
        text = withFileAttachments(text, envelope.attachments);
        if (text) blocks.push({ type: "text", text });
      }
    } else if (isAllLeadingSkills()) {
      const rendered = parts.map((p) => (p.kind === "text" ? p.text : `/${slashOf(p)}`)).join("");
      blocks.push({ type: "text", text: rendered });
      appendTrailingContextAndFiles();
    } else {
      const renderedSentence = parts.map((p) => (p.kind === "text" ? p.text : `$${p.descriptor.name}`)).join("");
      if (!userText.startsWith("/")) {
        const seen = new Set<string>();
        const slashChain: string[] = [];
        for (const s of skillParts) {
          const slash = slashOf(s);
          if (seen.has(slash)) continue;
          seen.add(slash);
          slashChain.push(`/${slash}`);
        }
        blocks.push({ type: "text", text: slashChain.join(" ") });
        if (renderedSentence) blocks.push({ type: "text", text: renderedSentence });
        appendTrailingContextAndFiles();
      } else {
        blocks.push({ type: "text", text: renderedSentence });
        appendTrailingContextAndFiles();
      }
    }

    for (const { label, image } of numberedImages(envelope.attachments)) {
      const bytes = readImage(image.path, image.expected);
      const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
      blocks.push({ type: "text", text: label });
      blocks.push({ type: "image", data, mimeType: image.mime });
    }

    return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
  }
}
