import { readSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { parse } from "yaml";
import type { NativeCommand } from "@suco/protocol";
import { inspectRegular } from "../../resources/files.ts";
import { contains, inWorkspaceCheckout } from "../../workspaces/checkoutIdentity.ts";
import { hashSkillRealPath } from "../skillIdentity.ts";

const HEADER_LIMIT = 16 * 1024;
const MAX_SKILLS = 512;

function metadata(path: string, workspace: string | null, linkedFolder?: string) {
  return inspectRegular(path, (fd, info, real) => {
    if (linkedFolder ? real !== join(linkedFolder, "SKILL.md") : workspace && !inWorkspaceCheckout(workspace, real))
      throw new Error("skill moved outside the expected directory");
    const bytes = Buffer.alloc(Math.min(HEADER_LIMIT, Number(info.size)));
    const text = bytes.toString("utf8", 0, readSync(fd, bytes, 0, bytes.length, 0));
    const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
    if (!header) throw new Error("missing or oversized SKILL.md front matter");
    const data = parse(header[1]!, { maxAliasCount: 0, logLevel: "error", prettyErrors: false }) as Record<
      string,
      unknown
    > | null;
    if (typeof data?.name !== "string" || !data.name.trim()) throw new Error("missing skill name");
    return {
      name: data.name.trim(),
      description: typeof data.description === "string" ? data.description.trim().slice(0, 1024) : "",
      identity: hashSkillRealPath(real),
    };
  });
}

// ACP only announces commands after a real session starts. Completion must never open a session,
// run project hooks or start MCP servers. Inspect only direct children of standard skill folders.
export async function antigravityCommands(
  cwd: string | null,
  currentCommands: () => readonly NativeCommand[] | null,
  home = homedir(),
) {
  const skills = new Map<string, NativeCommand>();
  const references = new Map<string, NativeCommand>();
  const errors: string[] = [];
  const workspace = cwd && (await realpath(cwd));
  const roots = [
    ...(workspace
      ? [".agents", ".agent"].map((base) => ({ root: join(workspace, base, "skills"), project: workspace }))
      : []),
    ...[".gemini/config/skills", ".gemini/antigravity-cli/skills"].map((path) => ({
      root: join(home, path),
      project: null,
    })),
  ];
  for (const { root, project } of roots) {
    try {
      const dir = await realpath(root);
      if (project && !inWorkspaceCheckout(project, dir)) throw new Error("skills directory outside workspace");
      const entries = await readdir(dir, { withFileTypes: true });
      if (entries.length > MAX_SKILLS) errors.push(`${root}: more than ${MAX_SKILLS} entries`);
      for (const entry of entries.slice(0, MAX_SKILLS)) {
        if ((!entry.isDirectory() && !entry.isSymbolicLink()) || entry.name.startsWith(".")) continue;
        const path = join(dir, entry.name, "SKILL.md");
        try {
          // Project links into an external hub are not native commands unless ACP advertises
          // them. Read the description for completion, but send only the project-relative path.
          const folder = await realpath(join(dir, entry.name));
          if (project && !inWorkspaceCheckout(project, join(folder, "SKILL.md"))) {
            if (!entry.isSymbolicLink() || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,159}$/.test(entry.name)) continue;
            if (references.has(entry.name) || !(await stat(path)).isFile()) continue;
            const targetReal = await realpath(path);
            const reference: NativeCommand = {
              name: entry.name,
              description: "",
              argumentHint: null,
              kind: "skillFile",
              path: relative(project, join(root, entry.name, "SKILL.md")),
              source: "project",
              identity: hashSkillRealPath(targetReal),
            };
            // Keep the reference usable if optional metadata is invalid. Skip reading metadata from nested checkouts,
            // while still binding an opaque target-path hash so retargeted links are detected before dispatch.
            references.set(entry.name, reference);
            if (!contains(project, folder)) {
              const meta = metadata(path, project, folder);
              reference.description = meta.description;
              reference.identity = meta.identity;
            }
            continue;
          }
          const { name, description, identity } = metadata(path, project);
          if (!/^[^\s/\\\p{C}]{1,160}$/u.test(name)) throw new Error("invalid skill name");
          if (!skills.has(name))
            skills.set(name, {
              name,
              description,
              argumentHint: null,
              kind: "skill",
              source: project ? "project" : "user",
              identity,
            });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push(`${path}: ${String(error)}`);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push(`${root}: ${String(error)}`);
    }
  }
  // ACP announces built-ins, plugins and skills together. Its list (including []) determines
  // which names can be sent as slash commands. Never shadow a native name with a file reference.
  const native = currentCommands();
  const commands = new Map<string, NativeCommand>();
  if (native === null) {
    for (const [name, skill] of skills) commands.set(name, skill);
    for (const [name, reference] of references) {
      if (skills.get(name)?.source !== "project") commands.set(name, reference);
    }
  } else {
    for (const command of native) {
      if (commands.has(command.name)) continue;
      const skill = skills.get(command.name) ?? references.get(command.name);
      // ACP only advertises command names (no file path), so never attach an unverified disk-scanned
      // file `identity` to an ACP-advertised command: cross-provider auto-conversion requires confirmed identity.
      commands.set(
        command.name,
        skill
          ? {
              ...command,
              kind: "skill",
              source: skill.source,
              description: command.description || skill.description,
            }
          : { ...command },
      );
    }
    for (const [name, reference] of references) {
      if (!commands.has(name)) commands.set(name, reference);
    }
  }
  return { commands: [...commands.values()], error: errors.length ? errors.slice(0, 8).join("\n") : null };
}
