import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { NativeCommand } from "@suco/protocol";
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
import { hashNativeSkillIdentity } from "../../skills/identity.ts";
import { discoverAntigravityPluginSkillRoots, expandSkillsJson, scanSkillRoot, type ScanRootSpec } from "./scanner.ts";
import { numberedImages, renderHandoff, withFileAttachments, withHandoff, withSidePreface } from "../contract.ts";
import type { AcpPromptContentBlock } from "./protocol.ts";

export type AntigravitySkillHandle =
  | { kind: "native"; disableModelInvocation: boolean; realPath?: string }
  | { kind: "external_link"; relativePath: string; realPath: string }
  | { kind: "command" };

const PROJECT_DOT_DIRS = [".agents", ".agent", "_agents", "_agent"] as const;
const GLOBAL_SKILL_DIRS = [".gemini/config/skills", ".gemini/antigravity-cli/skills", ".gemini/skills"] as const;

async function collectAntigravityRoots(
  cwd: string | null,
  home: string,
): Promise<{
  projectNative: ScanRootSpec[];
  projectJson: ScanRootSpec[];
  globalNative: ScanRootSpec[];
  pluginRoots: ScanRootSpec[];
  globalJson: ScanRootSpec[];
  errors: string[];
}> {
  const workspace = cwd ? await realpath(cwd) : null;
  const errors: string[] = [];

  const projectNative: ScanRootSpec[] = workspace
    ? PROJECT_DOT_DIRS.map((dot) => {
        const root = join(workspace, dot, "skills");
        return { root, workspace, source: "project", allowExternalLinks: true };
      })
    : [];

  const projectJson: ScanRootSpec[] = [];
  if (workspace) {
    for (const dot of [".agents", ".agent"]) {
      const jsonPath = join(workspace, dot, "skills.json");
      const expanded = await expandSkillsJson(jsonPath, { workspace, home, source: "project" });
      projectJson.push(...expanded.roots);
      errors.push(...expanded.errors);
    }
  }

  const globalNative: ScanRootSpec[] = GLOBAL_SKILL_DIRS.map((rel) => {
    const root = join(home, rel);
    return { root, workspace: null, source: "user", allowExternalLinks: false };
  });

  const plugins = await discoverAntigravityPluginSkillRoots(
    join(home, ".gemini/config/plugins"),
    join(home, ".gemini/config/config.json"),
    home,
  );
  errors.push(...plugins.errors);

  const globalJsonExpanded = await expandSkillsJson(join(home, ".gemini/config/skills.json"), {
    workspace: null,
    home,
    source: "user",
  });
  errors.push(...globalJsonExpanded.errors);

  return {
    projectNative,
    projectJson,
    globalNative,
    pluginRoots: plugins.roots,
    globalJson: globalJsonExpanded.roots,
    errors,
  };
}

/**
 * Passive Antigravity workspace + global skill discovery matching Phase 0 empirical precedence:
 * 1. Workspace `.agents/skills`, `.agent/skills`, `_agents/skills`, `_agent/skills` (including external symlinks)
 * 2. Workspace `.agents/skills.json`, `.agent/skills.json`
 * 3. Global `~/.gemini/config/skills`, `~/.gemini/antigravity-cli/skills`, `~/.gemini/skills`
 * 4. Enabled global plugins (`~/.gemini/config/plugins/<plugin>/skills`)
 * 5. Global `~/.gemini/config/skills.json`
 */
export async function discoverAntigravityWorkspaceSkills(
  cwd: string | null,
  home = homedir(),
): Promise<SkillDiscoveryResult<AntigravitySkillHandle>> {
  const { projectNative, projectJson, globalNative, pluginRoots, globalJson, errors } = await collectAntigravityRoots(
    cwd,
    home,
  );

  const nativeSkills = new Map<string, SkillDescriptor<AntigravitySkillHandle>>();
  const externalLinks = new Map<string, SkillDescriptor<AntigravitySkillHandle>>();

  const orderedRoots: ScanRootSpec[] = [
    ...projectNative,
    ...projectJson,
    ...globalNative,
    ...pluginRoots,
    ...globalJson,
  ];

  for (const spec of orderedRoots) {
    const scanned = await scanSkillRoot(spec, { home });
    errors.push(...scanned.errors);
    for (const entry of scanned.entries) {
      if (!entry.userInvocable) continue;
      if (entry.externalRelativePath) {
        if (!externalLinks.has(entry.name)) {
          externalLinks.set(entry.name, {
            name: entry.name,
            description: entry.description,
            argumentHint: entry.argumentHint,
            kind: "skill",
            source: entry.source,
            identity: entry.identity,
            handle: {
              kind: "external_link",
              relativePath: entry.externalRelativePath,
              realPath: entry.realPath,
            },
          });
        }
        continue;
      }
      if (!nativeSkills.has(entry.name)) {
        nativeSkills.set(entry.name, {
          name: entry.name,
          description: entry.description,
          argumentHint: entry.argumentHint,
          kind: "skill",
          source: entry.source,
          identity: entry.identity,
          handle: {
            kind: "native",
            disableModelInvocation: entry.disableModelInvocation,
            realPath: entry.realPath,
          },
        });
      }
    }
  }

  // Project external symlinks override non-project global skills of the same name when cold-discovered,
  // while never shadowing an in-workspace project native skill.
  const combined = new Map<string, SkillDescriptor<AntigravitySkillHandle>>();
  for (const [name, desc] of nativeSkills) combined.set(name, desc);
  for (const [name, link] of externalLinks) {
    if (nativeSkills.get(name)?.source !== "project") {
      combined.set(name, link);
    }
  }

  return {
    skills: [...combined.values()],
    error: errors.length > 0 ? errors.slice(0, 8).join("\n") : null,
  };
}

/**
 * Merges ACP's live `available_commands_update` session overlay on top of passive workspace/global discovery.
 * - ACP lists session commands. agy 1.6.4 can invoke a newly installed skill before advertising it.
 * - Unshadowed external project symlinks remain available with their `external_link` handle and `file:` identity.
 * - When ACP announces a skill whose name matches a native disk-scanned skill in this workspace/user/plugin root,
 *   the merged descriptor retains the disk skill's `file:` identity (enabling seamless cross-provider auto-resolution
 *   with Codex) and `disableModelInvocation` flag; ACP-only commands receive a `native:` identity (never `file:`).
 */
export function mergeAntigravityOverlay(
  baseline: readonly SkillDescriptor<AntigravitySkillHandle>[],
  overlay: readonly SkillDescriptor<AntigravitySkillHandle>[],
): SkillDescriptor<AntigravitySkillHandle>[] {
  const nativeByName = new Map<string, SkillDescriptor<AntigravitySkillHandle>>();
  const linksByName = new Map<string, SkillDescriptor<AntigravitySkillHandle>>();
  for (const item of baseline) {
    if (item.handle.kind === "external_link") {
      if (!linksByName.has(item.name)) linksByName.set(item.name, item);
    } else if (!nativeByName.has(item.name)) {
      nativeByName.set(item.name, item);
    }
  }

  const merged = new Map<string, SkillDescriptor<AntigravitySkillHandle>>();
  for (const cmd of overlay) {
    if (merged.has(cmd.name)) continue;
    const nativeMatch = nativeByName.get(cmd.name);
    if (nativeMatch) {
      merged.set(cmd.name, {
        ...cmd,
        kind: "skill",
        source: nativeMatch.source,
        description: cmd.description || nativeMatch.description,
        argumentHint: cmd.argumentHint ?? nativeMatch.argumentHint,
        identity: nativeMatch.identity,
        handle: nativeMatch.handle,
      });
      continue;
    }
    const linkMatch = linksByName.get(cmd.name);
    // ACP announced a command with the same name as a workspace external symlink (not a native disk skill):
    // treat it as ACP-native without fabricating a file identity from the external symlink.
    merged.set(cmd.name, {
      ...cmd,
      kind: linkMatch ? "skill" : cmd.kind,
      source: linkMatch ? linkMatch.source : cmd.source,
      description: cmd.description || linkMatch?.description || "",
      identity: cmd.identity,
      handle: { kind: "native", disableModelInvocation: false },
    });
  }

  // Never use an older slash-command announcement as a denylist for current disk skills.
  for (const skill of baseline) {
    if (!merged.has(skill.name)) merged.set(skill.name, skill);
  }

  return [...merged.values()];
}

export function acpCommandsToDescriptors(
  commands: readonly NativeCommand[],
): SkillDescriptor<AntigravitySkillHandle>[] {
  return commands.map((cmd) => ({
    name: cmd.name,
    description: cmd.description,
    argumentHint: cmd.argumentHint,
    kind: cmd.kind,
    source: cmd.source,
    identity: cmd.identity ?? hashNativeSkillIdentity("antigravity", cmd.source, cmd.name),
    handle: { kind: cmd.kind === "command" ? "command" : "native", disableModelInvocation: false },
  }));
}

export class AntigravitySkillDiscovery implements SkillDiscovery<AntigravitySkillHandle> {
  readonly provider = "antigravity" as const;
  readonly #home: string | undefined;
  readonly #readSessionCommands: (cwd: string | null, nativeThreadId: string) => readonly NativeCommand[] | null;
  readonly #listeners = new Set<(scope: SkillInvalidationScope) => void>();

  constructor(options: {
    home?: string;
    readSessionCommands: (cwd: string | null, nativeThreadId: string) => readonly NativeCommand[] | null;
  }) {
    this.#home = options.home;
    this.#readSessionCommands = options.readSessionCommands;
  }

  notifyInvalidated(scope: SkillInvalidationScope = {}): void {
    for (const listener of this.#listeners) listener(scope);
  }

  onInvalidate(listener: (scope: SkillInvalidationScope) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async discover(ctx: SkillDiscoveryContext): Promise<SkillDiscoveryResult<AntigravitySkillHandle>> {
    const { cwd, nativeThreadId: id } = ctx;
    const baseline = await discoverAntigravityWorkspaceSkills(ctx.scratch ? null : cwd, ctx.home ?? this.#home);
    // Read after IO without waiting for ACP. An explicit [] differs from no announcement.
    const commands = id ? this.#readSessionCommands(cwd, id) : null;
    // ACP only announces slash commands. A disk match is required to classify one as a skill.
    if (commands === null) return { ...baseline, pendingSession: true };
    return {
      skills: mergeAntigravityOverlay(baseline.skills, acpCommandsToDescriptors(commands)),
      error: baseline.error,
    };
  }
}

/**
 * Antigravity native input compiler (solidified from Phase 0 live `agy acp` probes):
 * - All-leading native skills followed by end-of-input or whitespace: compiled in-place as `/name1 /name2 <rest>` in
 *   block 0; context envelope trails. When a non-whitespace character immediately follows (e.g. `.all` or `，`), falls
 *   back to the multi-block strategy so the slash command name is never mutated.
 * - Mid-sentence native skills (unless user hand-typed a leading `/command`): block 0 carries deduplicated
 *   `/name1 /name2` native trigger chain, block 1 carries the natural user sentence (`external_link` -> `@<relPath>`
 *   with space boundaries where adjacent text is non-whitespace, native skills kept as `$name`), and context blocks trail.
 * - External-link-only or plain messages: `external_link` rendered as `@<relPath>` in place with space boundaries where
 *   needed, context composed cleanly.
 */
export class AntigravityInputCompiler implements NativeInputCompiler<AntigravitySkillHandle, AcpPromptContentBlock[]> {
  readonly provider = "antigravity" as const;

  compile(input: CompiledTurnInput<AntigravitySkillHandle>): AcpPromptContentBlock[] {
    const { userText, parts, envelope } = input;
    const skillParts = parts.filter((p): p is Extract<(typeof parts)[number], { kind: "skill" }> => p.kind === "skill");
    const nativeSkills = skillParts.filter((p) => p.descriptor.handle.kind !== "external_link");
    const externalLinks = skillParts.filter((p) => p.descriptor.handle.kind === "external_link");

    const blocks: AcpPromptContentBlock[] = [];
    const contextItems: string[] = [];
    if (envelope.sidePreface) {
      for (const p of envelope.sidePreface) {
        if (p) contextItems.push(p);
      }
    }
    if (envelope.conflictReminder) contextItems.push(envelope.conflictReminder);
    if (envelope.handoff) contextItems.push(renderHandoff(envelope.handoff));

    const appendTrailingContextAndFiles = () => {
      if (contextItems.length > 0) {
        blocks.push({
          type: "text",
          text: `=== Suco context (applies to the request above) ===\n${contextItems.join("\n\n")}`,
        });
      }
      const filesText = withFileAttachments("", envelope.attachments);
      if (filesText) blocks.push({ type: "text", text: filesText });
    };

    const isAllLeadingNative = (): boolean => {
      if (nativeSkills.length === 0 || externalLinks.length > 0) return false;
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

    const renderSentenceParts = (): string => {
      let out = "";
      let prevWasExternalLink = false;
      for (const p of parts) {
        if (p.kind === "skill" && p.descriptor.handle.kind === "external_link") {
          if (out.length > 0 && !/\s$/.test(out)) out += " ";
          out += `@${p.descriptor.handle.relativePath}`;
          prevWasExternalLink = true;
          continue;
        }
        const token = p.kind === "text" ? p.text : `$${p.descriptor.name}`;
        if (token.length === 0) continue;
        if (prevWasExternalLink && !/^\s/.test(token)) out += " ";
        out += token;
        prevWasExternalLink = false;
      }
      return out;
    };

    if (skillParts.length === 0) {
      if (userText.startsWith("/")) {
        blocks.push({ type: "text", text: userText });
        appendTrailingContextAndFiles();
      } else {
        let text = userText;
        if (envelope.conflictReminder) text = `${envelope.conflictReminder}\n\n${text}`;
        if (envelope.sidePreface && envelope.sidePreface.length > 0) {
          text = withSidePreface(text, envelope.sidePreface);
        }
        text = withHandoff(text, envelope.handoff);
        text = withFileAttachments(text, envelope.attachments);
        if (text) blocks.push({ type: "text", text });
      }
    } else if (isAllLeadingNative()) {
      const rendered = parts.map((p) => (p.kind === "text" ? p.text : `/${p.descriptor.name}`)).join("");
      blocks.push({ type: "text", text: rendered });
      appendTrailingContextAndFiles();
    } else {
      const renderedSentence = renderSentenceParts();

      if (nativeSkills.length > 0 && !userText.startsWith("/")) {
        const seen = new Set<string>();
        const slashChain: string[] = [];
        for (const s of nativeSkills) {
          if (seen.has(s.descriptor.name)) continue;
          seen.add(s.descriptor.name);
          slashChain.push(`/${s.descriptor.name}`);
        }
        blocks.push({ type: "text", text: slashChain.join(" ") });
        if (renderedSentence) blocks.push({ type: "text", text: renderedSentence });
        appendTrailingContextAndFiles();
      } else if (userText.startsWith("/")) {
        blocks.push({ type: "text", text: renderedSentence });
        appendTrailingContextAndFiles();
      } else {
        // External-link-only message without leading slash command: compose context inline cleanly.
        let text = renderedSentence;
        if (envelope.conflictReminder) text = `${envelope.conflictReminder}\n\n${text}`;
        if (envelope.sidePreface && envelope.sidePreface.length > 0) {
          text = withSidePreface(text, envelope.sidePreface);
        }
        text = withHandoff(text, envelope.handoff);
        text = withFileAttachments(text, envelope.attachments);
        if (text) blocks.push({ type: "text", text });
      }
    }

    for (const { label, image } of numberedImages(envelope.attachments)) {
      const data = readRegular(image.path, image.expected).toString("base64");
      blocks.push({ type: "text", text: label });
      blocks.push({ type: "image", data, mimeType: image.mime });
    }

    return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
  }
}
