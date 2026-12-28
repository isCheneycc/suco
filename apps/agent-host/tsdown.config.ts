import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION } from "@suco/protocol";
import {
  assertBundleContainsNotices,
  assertSelfContainedBundle,
  collectHostNotices,
  writeHostNotices,
} from "../../scripts/third-party-notices.ts";
import { pdfFiles } from "./src/api/pdfAssets.ts";
import { PRODUCT_BUILD, PRODUCT_VERSION, SCHEMA_VERSION } from "./src/version.ts";
import { defineConfig, type UserConfig } from "tsdown";

const agentHostDir = fileURLToPath(new URL(".", import.meta.url));
const distDir = fileURLToPath(new URL("dist", import.meta.url));
const hostBundlePath = fileURLToPath(new URL("dist/host.mjs", import.meta.url));
const daemonBundlePath = fileURLToPath(new URL("dist/daemon.mjs", import.meta.url));
const hostMetaPath = fileURLToPath(new URL("dist/host-meta.json", import.meta.url));

// Keep notices with either standalone entrypoint, including when shipped without dist/ or node_modules.
const hostNotices = collectHostNotices(agentHostDir);

// One self-contained ESM file for the Node runtime embedded in the.app:
// workspace packages and npm dependencies are all inlined; only node:* built-ins stay external.
// Separate builds + `codeSplitting: false` prevent extra chunks that the desktop packager would not copy
// and keep `host-meta.json`'s `hostSha256` covering the entire self-bootstrapping Host + Mermaid worker.
export default defineConfig(
  ["host", "daemon"].map((name): UserConfig => ({
    entry: { [name]: name === "host" ? "src/main.ts" : "src/daemon.ts" },
    format: "esm",
    platform: "node",
    target: "node24",
    outDir: "dist",
    clean: name === "host",
    outputOptions: { codeSplitting: false, footer: hostNotices.footer },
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
            assertSelfContainedBundle(distDir, "host.mjs");
            assertBundleContainsNotices(hostBundlePath, hostNotices);
            mkdirSync(dirname(hostMetaPath), { recursive: true });
            writeHostNotices(distDir, hostNotices);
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
        : () => {
            assertSelfContainedBundle(distDir, "daemon.mjs");
            assertBundleContainsNotices(daemonBundlePath, hostNotices);
          },
    dts: false,
    sourcemap: true,
    deps: { alwaysBundle: [/.*/], onlyBundle: false },
  })),
);
