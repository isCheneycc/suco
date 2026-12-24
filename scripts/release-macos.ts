// Prepare one notarized release for this Mac's architecture. The printed command publishes those exact files.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION } from "@suco/protocol";
import config from "../apps/client/nsh.json" with { type: "json" };
import { createReleaseDmg, releaseArch, releaseBaseUrl, releaseTag, releaseZipName } from "./macos-distribution.ts";
import { downloadPreviousZip } from "./previous-release.ts";
import { prepareReleaseNotes } from "./release-notes.ts";
import {
  formatPublishCommand,
  formatVerificationIssues,
  formatVerificationSummary,
  validateReleaseManifest,
  verifyPostbuildGitState,
  verifyPrebuildGitAndRemote,
  verifyReleaseArtifacts,
} from "./verify-release.ts";

const [notesPath, ...extraArgs] = process.argv.slice(2);
if (!notesPath || extraArgs.length) throw new Error("Usage: pnpm release:macos <release-notes.md>");
const notes = readFileSync(notesPath, "utf8");
if (!notes.trim()) throw new Error("Release notes are empty");
const root = fileURLToPath(new URL("..", import.meta.url));
const client = join(root, "apps/client");
const out = join(client, ".nsh/dist.noindex");
const key = resolve(process.env.SUCO_UPDATER_KEY ?? join(homedir(), ".config/suco/updater.secret"));
const profile = process.env.SUCO_NOTARY_PROFILE?.trim();
if (!profile) throw new Error("Set SUCO_NOTARY_PROFILE to your notarytool keychain profile");

// 1a. Pre-build offline manifest field check (defer tag/version ordering to authoritative remote check in 1b).
const manifestCheck = validateReleaseManifest(config, { cwd: root, skipLocalTagCheck: true });
if (!manifestCheck.ok || !manifestCheck.manifest) {
  for (const warning of manifestCheck.warnings) {
    process.stderr.write(`! ${warning}\n`);
  }
  process.stderr.write(
    `发版前清单检查失败，已中止构建且不输出发布命令：\n${formatVerificationIssues(manifestCheck.issues)}\n`,
  );
  process.exit(1);
}

const manifest = manifestCheck.manifest;
const repo = manifest.updater.github;
const tag = releaseTag(manifest.version);
const arch = releaseArch();

// 1b. Pre-build Git state, origin/main sync, and remote tag/Release conflict check (read-only).
const prebuildCheck = verifyPrebuildGitAndRemote({ cwd: root, manifest });
for (const warning of prebuildCheck.warnings) {
  process.stderr.write(`! ${warning}\n`);
}
if (!prebuildCheck.ok || !prebuildCheck.targetCommitSha) {
  process.stderr.write(
    `发版前 Git 与远端冲突检查失败（状态：${prebuildCheck.remoteStatus}），已中止构建且不输出发布命令：\n${formatVerificationIssues(prebuildCheck.issues)}\n`,
  );
  process.exit(1);
}
const targetCommitSha = prebuildCheck.targetCommitSha;

execFileSync(process.execPath, [join(root, "scripts/package-macos.ts")], {
  stdio: "inherit",
  env: {
    ...process.env,
    SUCO_VERIFY: "0",
    SUCO_ZIP: "1",
    SUCO_NOTARY_PROFILE: profile,
  },
});

const dir = mkdtempSync(join(out, `release-${tag}-`));
const zip = releaseZipName(manifest.name, manifest.version, arch);
copyFileSync(join(out, zip), join(dir, zip));
const dmg = createReleaseDmg({ zip: join(dir, zip), name: manifest.name, profile });
const preparedNotes = prepareReleaseNotes({
  rawNotes: notes,
  dmgName: basename(dmg),
  arch,
  protocolVersion: PROTOCOL_VERSION,
  repo,
  tag,
  previousTag: prebuildCheck.previousTag,
});
const appNotesFile = "app-notes.md";
const notesFile = "release-notes.md";
writeFileSync(join(dir, appNotesFile), preparedNotes.appNotes);
writeFileSync(join(dir, notesFile), preparedNotes.githubNotes);
const previousDir = mkdtempSync(join(dir, ".previous-"));
let previousVersion: string | null = null;
try {
  const version = prebuildCheck.previousVersion;
  const previous =
    version && prebuildCheck.previousPublished ? downloadPreviousZip(manifest, version, arch, previousDir) : null;
  if (previous) previousVersion = version;
  else {
    const reason = prebuildCheck.previousPublished
      ? `v${version} 未发布 macos-${arch} 整包`
      : "上一正式版本没有对应的已发布 GitHub Release";
    process.stderr.write(`${reason}，本次仅生成整包。\n`);
  }
  execFileSync(
    "nsh",
    [
      "update-manifest",
      zip,
      ...(previous ? ["--previous", previous] : []),
      "--entry",
      client,
      "--key",
      key,
      "--notes",
      appNotesFile,
      "--base-url",
      releaseBaseUrl(repo, tag),
    ],
    { cwd: dir, stdio: "inherit" },
  );
} finally {
  rmSync(previousDir, { recursive: true, force: true });
}

// 2a. Post-build Git integrity check: ensure HEAD === targetCommitSha and worktree remained clean during build.
const postbuildGit = verifyPostbuildGitState({ cwd: root, expectedCommitSha: targetCommitSha });
if (!postbuildGit.ok) {
  process.stderr.write(
    `\n构建期间本地 Git 状态发生变化，已拦截发布命令（未修改任何产物）：\n${formatVerificationIssues(postbuildGit.issues)}\n`,
  );
  process.exit(1);
}

// 2b. Post-build read-only consistency & Ed25519 signature check over this exact release directory.
const verification = verifyReleaseArtifacts({
  releaseDir: dir,
  zipName: zip,
  dmgName: basename(dmg),
  tag,
  title: tag,
  manifest,
  arch,
  previousVersion,
  notesFile,
});

if (!verification.ok) {
  process.stderr.write(
    `\n发版产物一致性检查失败，已拦截发布命令（未修改任何产物）：\n${formatVerificationIssues(verification.issues)}\n`,
  );
  process.exit(1);
}

const publishCommand = formatPublishCommand({
  dir,
  tag,
  repo,
  targetCommitSha,
  title: tag,
  notesFile,
  dmgName: basename(dmg),
  zipName: zip,
  verification,
});
if (!publishCommand) {
  process.stderr.write("\n发版产物或提交目标校验未通过，拒绝输出发布命令。\n");
  process.exit(1);
}

process.stdout.write(
  `\n${formatVerificationSummary(verification)}\n  目标提交: ${targetCommitSha}\n\n${readFileSync(join(dir, "latest.json"), "utf8")}\n\n核对清单后发布：\n${publishCommand}\n`,
);
