import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  assertBundleContainsNotices,
  assertSelfContainedBundle,
  collectHostNotices,
  formatNoticeFooter,
  HOST_NOTICE_FILES,
  readLucideNotice,
  readSwiftOpenUiNotice,
  readSwiftResourceBundleMarker,
} from "./third-party-notices.ts";

function withTempDir(fn: (dir: string) => void): void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "suco-notices-test-")));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Host third-party notices", () => {
  test("collects Mermaid, saxes, xmlchars, @openuidev/lang-core and mdast-util-from-markdown from local deps", () => {
    const notices = collectHostNotices();
    assert.deepEqual(
      notices.files.map((file) => file.fileName),
      [...HOST_NOTICE_FILES],
    );
    assert.ok(notices.footer.startsWith("/*! Third-party notices\n"));
    assert.ok(notices.footer.endsWith("\n*/"));
    assert.ok(!notices.footer.slice(3, -2).includes("*/"));
    assert.ok(notices.footer.includes("Knut Sveidqvist"));
    assert.ok(notices.footer.includes("Isaac Z. Schlueter"));
    assert.ok(notices.footer.includes("Louis-Dominique Dubeau"));
    assert.ok(notices.footer.includes("Thesys Inc."));
    assert.ok(notices.footer.includes("Titus Wormer"));
  });

  test("rejects empty notice lists and block comment terminators", () => {
    assert.throws(() => formatNoticeFooter([]), /empty/);
    assert.throws(
      () => formatNoticeFooter([{ fileName: "Bad.txt", text: "Notice */ breaks comment" }]),
      /contains "\*\/"/,
    );
  });

  test("verifies standalone bundle footer and self-contained bundle invariant", () => {
    const notices = {
      files: [{ fileName: "Sample.txt", text: "Line 1\n  Indented line 2" }],
      footer: formatNoticeFooter([{ fileName: "Sample.txt", text: "Line 1\n  Indented line 2" }]),
    };

    withTempDir((dir) => {
      const host = join(dir, "host.mjs");
      const daemon = join(dir, "daemon.mjs");
      const strippedIndentFooter = notices.footer
        .split("\n")
        .map((line) => line.trimStart())
        .join("\n");

      writeFileSync(host, `export const ok = 1;\n${strippedIndentFooter}\n//# sourceMappingURL=host.mjs.map`);
      writeFileSync(daemon, `export const ok = 2;\n${notices.footer}\n`);

      assertSelfContainedBundle(dir, "host.mjs");
      assertSelfContainedBundle(dir, "daemon.mjs");
      assertBundleContainsNotices(host, notices);
      assertBundleContainsNotices(daemon, notices);

      writeFileSync(join(dir, "extra.mjs"), "export {};\n");
      assert.throws(() => assertSelfContainedBundle(dir, "host.mjs"), /self-contained single-file/);
      rmSync(join(dir, "extra.mjs"));

      writeFileSync(daemon, `export const ok = 2;\n${notices.footer.replace("Line 1", "Tampered")}\n`);
      assert.throws(() => assertBundleContainsNotices(daemon, notices), /does not match/);

      writeFileSync(daemon, "export const ok = 2;\n");
      assert.throws(() => assertBundleContainsNotices(daemon, notices), /missing the expected/);
    });
  });
});

describe("SwiftPM resource marker and licenses", () => {
  test("enforces release/debug separation and explicit failure when Swift or Lucide notices are missing", () => {
    withTempDir((dir) => {
      const releaseBundle = join(dir, "out/Products/Release/openui_OpenUIIntelligentUI.bundle");
      const debugBundle = join(dir, "out/Products/Debug/openui_OpenUIIntelligentUI.bundle");
      mkdirSync(join(releaseBundle, "Contents/Resources/Lucide"), { recursive: true });
      mkdirSync(debugBundle, { recursive: true });
      mkdirSync(join(dir, "checkouts/openui"), { recursive: true });

      writeFileSync(join(dir, "resource-bundle-release.txt"), `${releaseBundle}\n`);
      assert.equal(readSwiftResourceBundleMarker(dir, "release"), releaseBundle);

      writeFileSync(join(dir, "resource-bundle-release.txt"), `${debugBundle}\n`);
      assert.throws(() => readSwiftResourceBundleMarker(dir, "release"), /config mismatch/);

      assert.throws(() => readSwiftOpenUiNotice(dir), /Missing third-party notice for OpenUI Swift/);
      writeFileSync(join(dir, "checkouts/openui/LICENSE"), "Distinct OpenUI Swift License\n");
      assert.equal(readSwiftOpenUiNotice(dir), "Distinct OpenUI Swift License");

      assert.throws(() => readLucideNotice(releaseBundle), /Missing third-party notice for Lucide/);
      writeFileSync(join(releaseBundle, "Contents/Resources/Lucide/LICENSE.txt"), "ISC License\n");
      assert.equal(readLucideNotice(releaseBundle), "ISC License");
    });
  });
});
