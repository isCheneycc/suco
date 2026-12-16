import { basename, dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { lstatSync } from "node:fs";
import { FILE_PREVIEW_BYTES, type RpcResult } from "@suco/protocol";
import { decodePreview, readBlock } from "../files/workspaceFileAccess.ts";
import type { ProcessSupervisor } from "../processes/supervisor.ts";
import { fileVersion, physicalPath } from "../workspaces/checkoutIdentity.ts";
import { imageMime, inside, inspectRegular, ResourceIntegrityError } from "./files.ts";

export interface PreviewFile {
  name: string;
  size: number;
  mime: string;
  read(start: number, length: number): Buffer;
  valid(): boolean;
}
export type FileGrant = NonNullable<RpcResult<"preview.openFile">>;

export function identify(file: PreviewFile): Pick<FileGrant, "name" | "size" | "kind" | "text"> {
  const { name, size } = file;
  const bytes = file.read(0, Math.min(size, FILE_PREVIEW_BYTES + 1));
  if (imageMime(bytes)) return { name, size, kind: "image" };
  if (file.mime === "application/pdf" || /\.pdf$/i.test(name) || bytes.subarray(0, 5).toString() === "%PDF-")
    return { name, size, kind: "pdf" };
  const body = decodePreview(bytes, size);
  return body.binary ? { name, size, kind: "binary" } : { name, size, kind: "text", text: body.text };
}

export const DEFAULT_PICK_PREVIEW_TITLE = "预览外部文件…";

/** Strips control characters and caps length before handing a localized title to NSOpenPanel. */
export function sanitizePickerTitle(title?: string): string {
  if (typeof title !== "string") return DEFAULT_PICK_PREVIEW_TITLE;
  const cleaned = title
    .replace(/[\p{Cc}\r\n]+/gu, " ")
    .trim()
    .slice(0, 200);
  return cleaned || DEFAULT_PICK_PREVIEW_TITLE;
}

// No path, initial directory or script provided by the request. NSOpenPanel returns
// the exact single choice and its filesystem identity together, before IPC.
// The localized title is passed out-of-band via argv[0], never interpolated into JXA source.
const chooser = `
function run(argv) {
  ObjC.import('AppKit');
  const app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  app.activateIgnoringOtherApps(true);
  const panel = $.NSOpenPanel.openPanel;
  panel.title = (argv && argv.length > 0 && argv[0]) ? argv[0] : ${JSON.stringify(DEFAULT_PICK_PREVIEW_TITLE)};
  panel.canChooseFiles = true;
  panel.canChooseDirectories = false;
  panel.allowsMultipleSelection = false;
  panel.resolvesAliases = false;
  if (Number(panel.runModal) !== Number($.NSModalResponseOK)) return JSON.stringify(null);
  const path = panel.URL.path;
  const info = $.NSFileManager.defaultManager.attributesOfItemAtPathError(path, null);
  return JSON.stringify([ObjC.unwrap(path), ObjC.unwrap(info.objectForKey('NSFileSystemNumber').stringValue),
    ObjC.unwrap(info.objectForKey('NSFileSystemFileNumber').stringValue)]);
}
`;

export async function pickPreviewFile(processes: ProcessSupervisor, protectedRoots: string[], title?: string) {
  if (process.platform !== "darwin") throw new Error("system picker unavailable");
  const panelTitle = sanitizePickerTitle(title);
  const result = await processes.run({
    command: "/usr/bin/osascript",
    args: ["-l", "JavaScript", "-e", chooser, "--", panelTitle],
    label: "preview file picker",
    timeoutMs: 120000,
  });
  if (result.code !== 0) throw new Error(result.stderr || "file picker failed");
  const picked: unknown = JSON.parse(result.stdout);
  if (picked === null) return null;
  if (!Array.isArray(picked) || picked.length !== 3 || !picked.every((s) => typeof s === "string"))
    throw new Error("invalid selection");
  return selectedFile(picked[0]!, picked[1]!, picked[2]!, protectedRoots);
}

const refuse = (): never => {
  throw new ResourceIntegrityError("invalid external preview selection");
};
export function selectedFile(path: string, dev: string, ino: string, protectedRoots: string[]): PreviewFile {
  if (!isAbsolute(path) || [...path].some((c) => c < " ")) refuse();
  const roots = [...protectedRoots, ...[".suco", ".suco-verify"].map((dir) => join(homedir(), dir))];
  const info = lstatSync(path, { bigint: true });
  if (String(info.dev) !== dev || String(info.ino) !== ino || !info.isFile() || info.nlink !== 1n) refuse();
  const version = fileVersion(path);
  const valid = () => fileVersion(path) === version;
  const read = (start: number, length: number) => {
    const parents = new Map<string, string>();
    for (let p = dirname(path); p !== dirname(p); p = dirname(p)) {
      if (!lstatSync(p).isDirectory()) refuse();
      parents.set(p, fileVersion(p));
    }
    if (!valid()) refuse();
    const bytes = inspectRegular(
      path,
      (fd, current) => {
        if (String(current.dev) !== dev || String(current.ino) !== ino || current.ctimeNs !== info.ctimeNs) refuse();
        return readBlock(fd, start, length);
      },
      (real) => {
        if (real !== path || roots.some((root) => inside(physicalPath(root), real))) refuse();
      },
    );
    for (const [p, v] of parents) if (fileVersion(p) !== v) refuse();
    return bytes;
  };
  read(0, 0);
  return { name: basename(path), size: Number(info.size), mime: "application/octet-stream", valid, read };
}
