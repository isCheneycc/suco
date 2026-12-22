// Splits pure user-facing changelog notes (for in-app `latest.json`) from the full GitHub Release body
// (which appends install instructions, standalone Host protocol info, and tag compare link).
import type { ReleaseArch } from "./macos-distribution.ts";

export interface PrepareReleaseNotesInput {
  rawNotes: string;
  dmgName: string;
  arch: ReleaseArch;
  protocolVersion: number;
  repo: string;
  tag: string;
  previousTag?: string | null;
}

export interface PreparedReleaseNotes {
  /** Pure change notes written to `latest.json` for in-app display (no DMG install boilerplate). */
  appNotes: string;
  /** Full GitHub Release body with install instructions and optional tag compare link appended. */
  githubNotes: string;
}

const INSTALL_HEADING_RE = /^##\s+(?:安装与升级|安装|Install(?:ation)?(?:\s*&\s*Upgrade)?)\s*$/i;
const LEVEL2_HEADING_RE = /^##\s+/;
const FENCE_RE = /^(`{3,}|~{3,})/;

/** Locates a top-level `## 安装...` / `## Install...` section outside fenced code blocks. */
function findInstallSectionRange(lines: readonly string[]): { start: number; end: number } | null {
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let start = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trimStart();
    const fenceMatch = FENCE_RE.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (fenceChar === null) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar !== null) continue;

    if (start === -1) {
      if (INSTALL_HEADING_RE.test(line.trim())) start = i;
    } else if (LEVEL2_HEADING_RE.test(line.trim())) {
      return { start, end: i };
    }
  }
  return start === -1 ? null : { start, end: lines.length };
}

function archLabel(arch: ReleaseArch): string {
  return arch === "aarch64" ? "Apple 芯片" : "Intel 芯片";
}

function buildInstallSection(input: Pick<PrepareReleaseNotesInput, "dmgName" | "arch" | "protocolVersion">): string {
  return [
    "## 安装与升级",
    "",
    `适用于 ${archLabel(input.arch)} Mac。已有用户可在应用内更新。首次安装请下载 \`${input.dmgName}\`，将 Suco 拖入「应用程序」。自行运行独立 Host 的用户请同步升级客户端和 Host，本版使用协议 ${input.protocolVersion}。`,
  ].join("\n");
}

function buildCompareUrl(repo: string, previousTag: string, tag: string): string {
  return `https://github.com/${repo}/compare/${previousTag}...${tag}`;
}

export function prepareReleaseNotes(input: PrepareReleaseNotesInput): PreparedReleaseNotes {
  const normalized = input.rawNotes.replace(/\r\n?/g, "\n").trim();
  if (!normalized) throw new Error("Release notes are empty");

  const lines = normalized.split("\n");
  const installRange = findInstallSectionRange(lines);

  let appBody = normalized;
  if (installRange) {
    const stripped = [...lines.slice(0, installRange.start), ...lines.slice(installRange.end)]
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (!stripped) throw new Error("Release notes contain no user-facing changes outside the install section");
    appBody = stripped;
  }

  let githubBody = installRange ? normalized : `${normalized}\n\n${buildInstallSection(input)}`;
  const prev = input.previousTag?.trim() ?? "";
  if (prev && prev !== input.tag) {
    const compareUrl = buildCompareUrl(input.repo, prev, input.tag);
    if (!githubBody.includes(compareUrl)) {
      githubBody = `${githubBody}\n\n完整变更：${compareUrl}`;
    }
  }

  return {
    appNotes: `${appBody}\n`,
    githubNotes: `${githubBody}\n`,
  };
}
