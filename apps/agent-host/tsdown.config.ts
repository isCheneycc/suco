import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION } from "@suco/protocol";
import { pdfFiles } from "./src/api/pdfAssets.ts";
import { PRODUCT_BUILD, PRODUCT_VERSION, SCHEMA_VERSION } from "./src/version.ts";
import { defineConfig, type UserConfig } from "tsdown";

const hostBundlePath = fileURLToPath(new URL("dist/host.mjs", import.meta.url));
const hostMetaPath = fileURLToPath(new URL("dist/host-meta.json", import.meta.url));

// One self-contained ESM file for the Node runtime embedded in the.app:
// workspace packages and npm dependencies are all inlined; only node:* built-ins stay external.
// Separate builds prevent a shared chunk that the desktop packager would not copy.
export default defineConfig(
  ["host", "daemon"].map((name): UserConfig => ({
    entry: { [name]: name === "host" ? "src/main.ts" : "src/daemon.ts" },
    format: "esm",
    platform: "node",
    target: "node24",
    outDir: "dist",
    clean: name === "host",
    copy:
      name === "host"
        ? Array.from(pdfFiles(), ([file, from]) => ({
            from,
            to: join("dist/pdf", dirname(file)),
            rename: basename(file),
          }))
        : [],
    onSuccess:
      name === "host"
        ? () => {
            mkdirSync(dirname(hostMetaPath), { recursive: true });
            const hostSha256 = createHash("sha256").update(readFileSync(hostBundlePath)).digest("hex");
            const meta = {
              version: PRODUCT_VERSION,
              build: PRODUCT_BUILD,
              protocolVersion: PROTOCOL_VERSION,
              schemaVersion: SCHEMA_VERSION,
              hostSha256,
            };
            writeFileSync(hostMetaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
          }
        : undefined,
    dts: false,
    sourcemap: true,
    deps: { alwaysBundle: [/.*/], onlyBundle: false },
  })),
);
