import assert from "node:assert/strict";
import { test } from "node:test";
import { linkSync, mkdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "../temp.ts";
import { DEFAULT_PICK_PREVIEW_TITLE, pickPreviewFile, sanitizePickerTitle, selectedFile } from "./previewFile.ts";

test("external picker pins one regular file and rejects links, managed files, substitutions and directories", (t) => {
  const root = realpathSync.native(makeTempDir("suco-preview-selection-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const managed = join(root, "managed");
  mkdirSync(managed);
  const choose = (path: string) => {
    const info = statSync(path, { bigint: true });
    return selectedFile(path, String(info.dev), String(info.ino), [managed]);
  };
  const path = join(root, "a.txt");
  writeFileSync(path, "one");
  const file = choose(path);
  assert.equal(file.read(1, 2).toString(), "ne");
  assert.throws(() => selectedFile(path, "0", "0", []));
  writeFileSync(path, "two");
  assert.equal(file.valid(), false);
  assert.throws(() => file.read(0, 3));
  assert.throws(() => choose(root));
  const secret = join(managed, "other.txt");
  writeFileSync(secret, "two");
  assert.throws(() => choose(secret));
  symlinkSync(path, join(root, "link"));
  symlinkSync(root, join(root, "redirect"));
  assert.throws(() => choose(join(root, "link")));
  assert.throws(() => choose(join(root, "redirect", "a.txt")));
  linkSync(path, join(root, "hard"));
  assert.throws(() => choose(path));
});

test("sanitizePickerTitle trims control chars and falls back cleanly", () => {
  assert.equal(sanitizePickerTitle(undefined), DEFAULT_PICK_PREVIEW_TITLE);
  assert.equal(sanitizePickerTitle("   \n\t  "), DEFAULT_PICK_PREVIEW_TITLE);
  assert.equal(sanitizePickerTitle("Preview External File…"), "Preview External File…");
  assert.equal(sanitizePickerTitle("Preview\nExternal\tFile\"';"), "Preview External File\"';");
  assert.equal(sanitizePickerTitle("x".repeat(250)).length, 200);
});

test("pickPreviewFile passes localized title via argv instead of interpolating JXA source", async () => {
  if (process.platform !== "darwin") return;
  const calls: Array<{ command: string; args: string[] }> = [];
  const fakeSupervisor = {
    async run(options: { command: string; args: string[] }) {
      calls.push({ command: options.command, args: options.args });
      return { code: 0, stdout: "null", stderr: "", timedOut: false };
    },
  } as never;

  const pickedEn = await pickPreviewFile(fakeSupervisor, [], 'Preview "External" File…');
  assert.equal(pickedEn, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.command, "/usr/bin/osascript");
  assert.equal(calls[0]!.args[0], "-l");
  assert.equal(calls[0]!.args[1], "JavaScript");
  assert.equal(calls[0]!.args[2], "-e");
  assert.equal(calls[0]!.args[3]!.includes('Preview "External" File…'), false);
  assert.equal(calls[0]!.args[4], "--");
  assert.equal(calls[0]!.args[5], 'Preview "External" File…');

  const pickedFallback = await pickPreviewFile(fakeSupervisor, []);
  assert.equal(pickedFallback, null);
  assert.equal(calls[1]!.args[5], DEFAULT_PICK_PREVIEW_TITLE);
});
