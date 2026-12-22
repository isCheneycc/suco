import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareReleaseNotes } from "./release-notes.ts";

test("prepareReleaseNotes keeps pure changelog for in-app notes and appends install + compare link for GitHub", () => {
  const result = prepareReleaseNotes({
    rawNotes: "  ## 新增\n- 支持输入暂存。\n\n## 修复\n- 修复回滚按钮误闪。\r\n  ",
    dmgName: "Suco-0.3.10-macos-aarch64.dmg",
    arch: "aarch64",
    protocolVersion: 42,
    repo: "isCheneycc/suco",
    tag: "v0.3.10",
    previousTag: "v0.3.9",
  });

  assert.equal(result.appNotes, "## 新增\n- 支持输入暂存。\n\n## 修复\n- 修复回滚按钮误闪。\n");
  assert.ok(!result.appNotes.includes("安装与升级"));
  assert.ok(!result.appNotes.includes(".dmg"));

  assert.ok(result.githubNotes.startsWith(result.appNotes.trimEnd()));
  assert.ok(result.githubNotes.includes("## 安装与升级"));
  assert.ok(result.githubNotes.includes("Apple 芯片 Mac"));
  assert.ok(result.githubNotes.includes("`Suco-0.3.10-macos-aarch64.dmg`"));
  assert.ok(result.githubNotes.includes("协议 42"));
  assert.ok(result.githubNotes.includes("https://github.com/isCheneycc/suco/compare/v0.3.9...v0.3.10"));
});

test("prepareReleaseNotes strips an existing install section from appNotes without duplicating it on GitHub", () => {
  const legacy = ["## 修复", "- 修复时间线错位。", "", "## 安装与升级", "", "手动写的安装说明。"].join("\n");

  const result = prepareReleaseNotes({
    rawNotes: legacy,
    dmgName: "Suco-0.3.10-macos-x86_64.dmg",
    arch: "x86_64",
    protocolVersion: 42,
    repo: "isCheneycc/suco",
    tag: "v0.3.10",
    previousTag: null,
  });

  assert.equal(result.appNotes, "## 修复\n- 修复时间线错位。\n");
  assert.equal(result.githubNotes.match(/## 安装与升级/g)?.length, 1);
  assert.ok(result.githubNotes.includes("手动写的安装说明。"));
  assert.ok(!result.githubNotes.includes("/compare/"));
});

test("prepareReleaseNotes ignores install headings inside fenced code blocks and rejects empty notes", () => {
  const withCode = ["## 改进", "- 文档示例：", "", "```md", "## 安装与升级", "示例", "```"].join("\n");
  const result = prepareReleaseNotes({
    rawNotes: withCode,
    dmgName: "Suco-0.3.10-macos-x86_64.dmg",
    arch: "x86_64",
    protocolVersion: 42,
    repo: "isCheneycc/suco",
    tag: "v0.3.10",
  });
  assert.equal(result.appNotes, `${withCode}\n`);
  assert.ok(result.githubNotes.includes("Intel 芯片 Mac"));

  assert.throws(
    () =>
      prepareReleaseNotes({
        rawNotes: "   \n ",
        dmgName: "Suco-0.3.10-macos-aarch64.dmg",
        arch: "aarch64",
        protocolVersion: 42,
        repo: "isCheneycc/suco",
        tag: "v0.3.10",
      }),
    /empty/i,
  );

  assert.throws(
    () =>
      prepareReleaseNotes({
        rawNotes: "## 安装与升级\n\n仅包含安装说明。",
        dmgName: "Suco-0.3.10-macos-aarch64.dmg",
        arch: "aarch64",
        protocolVersion: 42,
        repo: "isCheneycc/suco",
        tag: "v0.3.10",
      }),
    /no user-facing changes/i,
  );
});
