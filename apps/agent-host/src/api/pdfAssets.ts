import { readdirSync, readFileSync } from "node:fs";

// Only the compressed CMaps and the non-WASM JPEG 2000 decoder are needed beyond the core modules.
const fixedFiles = {
  "pdf.mjs": "node_modules/pdfjs-dist/legacy/build/pdf.min.mjs",
  "pdf.worker.mjs": "node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs",
  "viewer.html": "src/api/pdf/viewer.html",
  "viewer.mjs": "src/api/pdf/viewer.mjs",
  LICENSE: "node_modules/pdfjs-dist/LICENSE",
  "cmaps/LICENSE": "node_modules/pdfjs-dist/cmaps/LICENSE",
  "openjpeg_nowasm_fallback.js": "node_modules/pdfjs-dist/wasm/openjpeg_nowasm_fallback.js",
  LICENSE_OPENJPEG: "node_modules/pdfjs-dist/wasm/LICENSE_OPENJPEG",
  LICENSE_PDFJS_OPENJPEG: "node_modules/pdfjs-dist/wasm/LICENSE_PDFJS_OPENJPEG",
};
const mapName = /^cmaps\/[A-Za-z0-9_-]+\.bcmap$/;
export function pdfPath(name: string, moduleUrl = import.meta.url) {
  const source = Object.hasOwn(fixedFiles, name)
    ? fixedFiles[name as keyof typeof fixedFiles]
    : mapName.test(name)
      ? "node_modules/pdfjs-dist/" + name
      : null;
  if (!source) throw Error("Unknown PDF asset");
  return new URL(new URL(moduleUrl).pathname.endsWith(".ts") ? "../../" + source : "./pdf/" + name, moduleUrl);
}

let files: ReadonlyMap<string, string> | undefined;
export function pdfFiles() {
  if (!files) {
    const entries = new Map(Object.entries(fixedFiles));
    const dir = new URL(".", pdfPath("cmaps/LICENSE"));
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      const name = "cmaps/" + file.name;
      if (file.isFile() && mapName.test(name)) entries.set(name, "node_modules/pdfjs-dist/" + name);
    }
    files = entries;
  }
  return files;
}
export type PdfViewerLang = "zh-CN" | "en";
export function normalizePdfViewerLang(raw: string | null | undefined): PdfViewerLang {
  return raw === "zh-CN" ? "zh-CN" : "en";
}

const assets = new Map<string, Buffer>();
export function pdfAsset(path: string, nonce: string, lang: PdfViewerLang = "en") {
  const cmap = mapName.test(path) && pdfFiles().has(path);
  if (
    !cmap &&
    path !== "openjpeg_nowasm_fallback.js" &&
    path !== "viewer.html" &&
    path !== "viewer.mjs" &&
    path !== "pdf.mjs" &&
    path !== "pdf.worker.mjs"
  )
    return null;
  let bytes = assets.get(path);
  if (!bytes) {
    bytes = readFileSync(pdfPath(path));
    assets.set(path, bytes);
  }
  if (path === "viewer.html")
    return {
      mime: "text/html; charset=utf-8",
      bytes: Buffer.from(bytes.toString().replace("__LANG__", lang).replace("__NONCE__", nonce)),
    };
  return { mime: cmap ? "application/octet-stream" : "text/javascript", bytes };
}

export function pdfPolicy(prefix: string) {
  return [
    "sandbox allow-scripts allow-same-origin",
    "default-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "script-src " +
      prefix +
      "viewer.mjs " +
      prefix +
      "pdf.mjs " +
      prefix +
      "pdf.worker.mjs " +
      prefix +
      "openjpeg_nowasm_fallback.js",
    "worker-src " + prefix + "pdf.worker.mjs",
    "connect-src " + prefix + "content " + prefix + "cmaps/",
    "style-src 'unsafe-inline'",
    "font-src data: blob:",
    "img-src data: blob:",
  ].join("; ");
}
