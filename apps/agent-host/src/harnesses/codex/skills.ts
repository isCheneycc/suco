import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import {
  type CompiledTurnInput,
  type NativeInputCompiler,
  type SkillDescriptor,
  type SkillDiscovery,
  type SkillDiscoveryContext,
  type SkillDiscoveryResult,
  type SkillInvalidationScope,
} from "../../skills/contract.ts";
import { redactSkillPaths, skillFileIdentity } from "../../skills/identity.ts";
import { numberedImages, withFileAttachments, withSidePreface } from "../contract.ts";
import type { UserInput } from "./protocol.ts";

export interface CodexSkillHandle {
  path: string;
  scope: string | null;
  pluginId: string | null;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);

const SCOPE_ORDER: Readonly<Record<string, number>> = {
  repo: 1,
  user: 2,
  system: 4,
};

function scopePriority(scope: string | null, pluginId: string | null): number {
  if (scope && Object.hasOwn(SCOPE_ORDER, scope)) return SCOPE_ORDER[scope]!;
  if (pluginId) return 3;
  return 3;
}

/**
 * Parses Codex `skills/list` output with **delayed deduplication**:
 * - Drops disabled skills (`enabled === false`).
 * - Orders `repo > user > plugin > system` so name-only fallback always prefers project skills.
 * - Deduplicates ONLY identical `(name, identity)` pairs so same-name project and user/plugin skills
 *   do not silently shadow each other in Host's catalog.
 */
export async function parseCodexSkillsList(skills: Obj[]): Promise<SkillDescriptor<CodexSkillHandle>[]> {
  const candidates: Array<{
    name: string;
    description: string;
    scope: string | null;
    pluginId: string | null;
    source: string | null;
    path: string;
    priority: number;
    index: number;
  }> = [];

  for (let i = 0; i < skills.length; i++) {
    const skill = skills[i]!;
    const name = str(skill.name);
    if (!name || skill.enabled === false) continue;
    const scope = str(skill.scope);
    const pluginId = str(skill.pluginId);
    const source = pluginId ?? scope;
    const rawPath = str(skill.path);
    const path = rawPath && rawPath.length > 0 ? rawPath : null;
    // Codex structured `{ type: "skill", name, path }` requires a non-empty file path; exclude non-invocable entries
    // at discovery time so catalog resolution and compilation always agree.
    if (!path) continue;
    candidates.push({
      name,
      description: str(skill.description) ?? "",
      scope,
      pluginId,
      source,
      path,
      priority: scopePriority(scope, pluginId),
      index: i,
    });
  }

  candidates.sort((a, b) => a.priority - b.priority || a.index - b.index);

  const seen = new Set<string>();
  const descriptors: SkillDescriptor<CodexSkillHandle>[] = [];
  for (const item of candidates) {
    const identity = await skillFileIdentity(item.path);
    const dedupKey = `${item.name}\0${identity}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    descriptors.push({
      name: item.name,
      description: item.description,
      argumentHint: null,
      kind: "skill",
      source: item.source,
      precedence: item.priority,
      identity,
      handle: {
        path: item.path,
        scope: item.scope,
        pluginId: item.pluginId,
      },
    });
  }
  return descriptors;
}

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;

function formatCodexErrorPath(rawPath: unknown, cwd: string): string {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) return "<workspace>";
  const trimmed = rawPath.trim();
  if (!isAbsolute(trimmed) && !trimmed.startsWith("~") && !WINDOWS_DRIVE_PATH_RE.test(trimmed)) {
    return trimmed.startsWith("..") ? "<path>" : trimmed;
  }
  if (isAbsolute(trimmed)) {
    const rel = relative(cwd, trimmed);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
      return rel.split(sep).join("/");
    }
  }
  return "<path>";
}

export class CodexSkillDiscovery implements SkillDiscovery<CodexSkillHandle> {
  readonly provider = "codex" as const;
  readonly #fetchSkills: (cwd: string | null) => Promise<unknown>;
  readonly #listeners = new Set<(scope: SkillInvalidationScope) => void>();

  constructor(fetchSkills: (cwd: string | null) => Promise<unknown>) {
    this.#fetchSkills = fetchSkills;
  }

  notifyInvalidated(scope: SkillInvalidationScope = {}): void {
    for (const listener of this.#listeners) listener(scope);
  }

  onInvalidate(listener: (scope: SkillInvalidationScope) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async discover(ctx: SkillDiscoveryContext): Promise<SkillDiscoveryResult<CodexSkillHandle>> {
    // A scratch directory can sit underneath the application's own repository.
    const cwd = ctx.scratch ? null : ctx.cwd;
    let rawResult: unknown;
    try {
      rawResult = await this.#fetchSkills(cwd);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(redactSkillPaths(msg, [cwd, ctx.home ?? homedir()]), { cause: error });
    }
    const result = obj(rawResult);
    if (!Array.isArray(result.data)) throw new Error("Missing Codex skill catalog");
    const entries = arr(result.data).filter((item) => cwd === null || item.cwd === cwd);
    if ((cwd !== null && !entries.length) || entries.some((entry) => !Array.isArray(entry.skills))) {
      throw new Error("Codex skills/list returned no skills list for the active workspace");
    }
    const home = ctx.home ?? homedir();
    const errors = entries
      .flatMap((entry) => arr(entry.errors))
      .map((e) => {
        const label = cwd === null ? "<global>" : formatCodexErrorPath(e.path, cwd);
        const rawPath = typeof e.path === "string" && e.path.trim().length > 0 ? e.path.trim() : null;
        const extraPaths =
          rawPath && (isAbsolute(rawPath) || rawPath.startsWith("~") || WINDOWS_DRIVE_PATH_RE.test(rawPath))
            ? [rawPath, `file://${rawPath}`, `file://${encodeURI(rawPath)}`]
            : [];
        const detail = redactSkillPaths(typeof e.message === "string" ? e.message : JSON.stringify(e), [
          cwd,
          home,
          ...extraPaths,
        ]);
        return `${label}: ${detail}`;
      });
    const skills = await parseCodexSkillsList(
      entries.flatMap((entry) => arr(entry.skills).filter((skill) => cwd !== null || skill.scope !== "repo")),
    );
    return {
      skills,
      error: errors.length > 0 ? errors.join("\n") : null,
    };
  }
}

/**
 * Codex native input compiler:
 * - Preserves canonical `$name` user text verbatim inside the primary `{ type: "text" }` item (wrapped with
 *   `conflictReminder`, `sidePreface`, and `withFileAttachments`).
 * - Appends deduplicated structured `{ type: "skill", name, path }` items strictly for Host-verified explicit
 *   skill parts (hand-typed `$name` in plain text never generates a structured skill item).
 */
export class CodexInputCompiler implements NativeInputCompiler<CodexSkillHandle, UserInput[]> {
  readonly provider = "codex" as const;

  compile(input: CompiledTurnInput<CodexSkillHandle>): UserInput[] {
    const { parts, envelope } = input;
    const rawUserText = parts.map((p) => (p.kind === "text" ? p.text : `$${p.descriptor.name}`)).join("");

    let text = rawUserText;
    if (envelope.conflictReminder) text = `${envelope.conflictReminder}\n\n${text}`;
    if (envelope.sidePreface && envelope.sidePreface.length > 0) {
      text = withSidePreface(text, envelope.sidePreface);
    }
    text = withFileAttachments(text, envelope.attachments);

    const items: UserInput[] = [];
    if (text) items.push({ type: "text", text, text_elements: [] });

    const seen = new Set<string>();
    for (const part of parts) {
      if (part.kind !== "skill") continue;
      const path = part.descriptor.handle.path;
      if (!path) continue;
      const key = `${part.descriptor.name}\0${path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ type: "skill", name: part.descriptor.name, path });
    }

    for (const { label, image } of numberedImages(envelope.attachments)) {
      items.push({ type: "text", text: label, text_elements: [] });
      items.push({ type: "localImage", path: image.path });
    }

    return items.length > 0 ? items : [{ type: "text", text: "", text_elements: [] }];
  }
}
