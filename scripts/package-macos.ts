// `pnpm package:macos` builds Suco.app for this Mac. NSH packages the client and compiles the Icon Composer
// document for macOS, including the Host and official Node 24 as desktop assets. This script signs the bundle
// from the inside out (hardened runtime, only `allow-jit` for Node). With a notary profile, it also notarizes
// and staples the app.
//
// Options (environment):
//   SUCO_SIGN_ID   codesigning identity; default: the first "Developer ID Application" one in the keychain, else the
//                  first "Apple Development" one; "-" signs ad hoc
//   SUCO_NOTARY_PROFILE  a `notarytool store-credentials` profile in the keychain: the signed app
//                  is sent to Apple's notary service, the ticket stapled to it and Gatekeeper's verdict checked; needs a
//                  Developer ID identity. Unset: not notarized (other Macs then refuse to open it without a right-click)
//   SUCO_NODE_BIN  the node to embed; default: the node running this script (`process.execPath`); it must be an
//                  official Node 24 binary (Node.js Foundation's signature) for this Mac's arch
//   SUCO_STRIP_NODE=0  keep node's symbols (stripped by default: about 23 MiB smaller)
//   SUCO_VERIFY=1  build "Suco Verify" (`dev.suco.app.verify`) into `.nsh/dist-verify.noindex` instead: its own data
//                  directory, privacy permissions and login item, so testing it leaves the installed app's untouched
//   SUCO_VERIFY_FEED=<version>  with SUCO_VERIFY=1: package "Suco Verify" as this (lower) version and keep the
//                  production update feed, to test updating to the published release. Installing that update turns
//                  the verification app into the release (`dev.suco.app`, the installed app's data): quit Suco first,
//                  and delete the updated app once checked
//   SUCO_ZIP=1     also write `Suco-<version>-macos-<aarch64|x86_64>.zip` next to the app: `nsh update-manifest` takes
//                  the platform from that name, and only the finished app (Host embedded, signed) is archived
// A signing step that waits on a keychain prompt is stopped after a while; the app is then signed ad hoc and the
// script says so (with SUCO_NOTARY_PROFILE it fails instead: allow codesign the key's use, then run again).
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BUNDLED_HOST_DIR, HOST_ASSET_DIR } from "../apps/client/macos/hostAssets.ts";
import { notarizeAndStaple, releaseArch, releaseZipName, signIdentity } from "./macos-distribution.ts";
import {
  HOST_NOTICE_FILES,
  readHostDistNotice,
  readLucideNotice,
  readSwiftOpenUiNotice,
  readSwiftResourceBundleMarker,
} from "./third-party-notices.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const client = join(root, "apps/client");
// Folders ending in `.noindex` are skipped by Spotlight: the built app does not show as a second "Suco" beside the
// installed one.
const verify = process.env.SUCO_VERIFY === "1";
/** A verification build that keeps the production feed, packaged as this version (SUCO_VERIFY_FEED). */
const feedVersion = verify ? (process.env.SUCO_VERIFY_FEED ?? null) : null;
if (process.env.SUCO_VERIFY_FEED && !verify) throw new Error("SUCO_VERIFY_FEED needs SUCO_VERIFY=1");
const out = join(client, verify ? ".nsh/dist-verify.noindex" : ".nsh/dist.noindex");
const config = JSON.parse(readFileSync(join(client, "nsh.json"), "utf8")) as {
  name: string;
  id: string;
  version: string;
};
if (feedVersion) config.version = feedVersion;
if (verify) {
  config.name = `${config.name} Verify`;
  config.id = `${config.id}.verify`;
}
const app = join(out, `${config.name}.app`);
const work = join(client, ".nsh/sign");
/** Replace the last app only after signing and verification. */
const staging = join(client, verify ? ".nsh/package-staging-verify.noindex" : ".nsh/package-staging.noindex");
const built = join(staging, `${config.name}.app`);
const bundledNode = join(built, BUNDLED_HOST_DIR, "node");
/** Signing with a keychain identity can wait on a password prompt: past this it counts as stuck. */
const SIGN_TIMEOUT_MS = 90_000;
/** Node.js Foundation's Developer ID team: the official binaries carry it. */
const NODE_TEAM = "HX7739G8FX";

function run(command: string, args: string[], options: { timeout?: number; env?: NodeJS.ProcessEnv } = {}) {
  const result = spawnSync(command, args, {
    cwd: client,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: options.timeout,
    env: { ...process.env, ...options.env },
    maxBuffer: 64 * 1024 * 1024,
  });
  return { code: result.status, timedOut: result.error?.message.includes("ETIMEDOUT") ?? false, ...result };
}

function must(command: string, args: string[], options: { timeout?: number; env?: NodeJS.ProcessEnv } = {}): string {
  const result = run(command, args, options);
  if (result.code !== 0) {
    process.stderr.write(result.stdout + result.stderr);
    throw new Error(`${command} ${args.slice(0, 3).join(" ")} failed (${result.timedOut ? "timed out" : result.code})`);
  }
  return result.stdout;
}

function step(text: string) {
  process.stderr.write(`\n▸ ${text}\n`);
}

/** The certificate's name behind `identity`: a SHA-1 hash is looked up as `security find-identity` lists it. */
function identityName(identity: string): string {
  if (!/^[0-9a-f]{40}$/i.test(identity)) return identity;
  const listed = run("security", ["find-identity", "-v", "-p", "codesigning"]).stdout;
  return new RegExp(`${identity}\\s+"([^"]+)"`, "i").exec(listed)?.[1] ?? identity;
}

function notarize(bundle: string, profile: string) {
  const zip = join(work, "notarize.zip");
  rmSync(zip, { force: true });
  try {
    must("ditto", ["-c", "-k", "--keepParent", bundle, zip]);
    notarizeAndStaple({ submission: zip, target: bundle, profile });
  } finally {
    rmSync(zip, { force: true });
  }
  // Gatekeeper's own check, as a downloaded copy gets it: "accepted, source=Notarized Developer ID".
  const assessed = run("spctl", ["--assess", "--type", "execute", "--verbose=2", bundle]);
  process.stderr.write(assessed.stdout + assessed.stderr);
  if (assessed.code !== 0 || !assessed.stderr.includes("Notarized Developer ID"))
    throw new Error("Gatekeeper does not accept the notarized app");
}

/** Official Node 24 for this Mac: signed by the Node.js Foundation (signature intact), version 24, this arch. */
function officialNode24(path: string): string | null {
  if (!existsSync(path)) return "not found";
  if (run("codesign", ["--verify", "--strict", path]).code !== 0) return "its signature does not verify";
  if (!run("codesign", ["-dvv", path]).stderr.includes(`TeamIdentifier=${NODE_TEAM}`))
    return "not an official Node.js binary (no Node.js Foundation signature)";
  const [version = "", arch = ""] = run(path, ["-p", "process.version + ' ' + process.arch"]).stdout.trim().split(" ");
  if (!version.startsWith("v24.")) return `version ${version || "unknown"}, Node 24 is needed (node:sqlite)`;
  if (arch !== process.arch) return `built for ${arch || "an unknown arch"}, this Mac is ${process.arch}`;
  return null;
}

function nodeBinary(): string {
  const given = process.env.SUCO_NODE_BIN;
  if (given) {
    const problem = officialNode24(given);
    if (problem) throw new Error(`SUCO_NODE_BIN ${given}: ${problem}`);
    return given;
  }
  const problem = officialNode24(process.execPath);
  if (problem === null) return process.execPath;
  throw new Error(
    `no official Node 24 for this Mac found (current ${process.execPath}: ${problem}): set SUCO_NODE_BIN to an official Node 24 binary`,
  );
}

/** Signs `path`; a keychain prompt nobody answers ends in `false` instead of a hang. */
function sign(path: string, identity: string, extra: string[]): boolean {
  const args = ["--force", "--options", "runtime", ...extra];
  if (identity !== "-") args.push("--timestamp");
  const result = run("codesign", [...args, "--sign", identity, path], { timeout: SIGN_TIMEOUT_MS });
  if (result.code === 0) return true;
  process.stderr.write(result.stderr);
  if (result.timedOut) return false;
  throw new Error(`codesign failed for ${path}`);
}

const swiftConfigEnv = process.env.SUCO_OPENUI_SWIFT_CONFIG;
if (swiftConfigEnv && swiftConfigEnv !== "release") {
  throw new Error(
    `package:macos requires release SwiftPM artifacts; unset SUCO_OPENUI_SWIFT_CONFIG or set it to "release" (got "${swiftConfigEnv}")`,
  );
}

const node = nodeBinary();

step("Host bundle");
must("pnpm", ["--filter", "@suco/agent-host", "build"], { env: { FORCE_COLOR: "0" } });

// macos.assets paths are relative to nsh.json. Keep the inputs in the ignored .nsh tree
// only for the duration of packaging. An existing directory may belong to another build.
const hostAssets = join(client, HOST_ASSET_DIR);
const hostDist = join(root, "apps/agent-host/dist");
mkdirSync(join(client, ".nsh"), { recursive: true });
mkdirSync(hostAssets);
try {
  const stagedNode = join(hostAssets, "node");
  copyFileSync(node, stagedNode);
  chmodSync(stagedNode, 0o755);
  must("codesign", ["--remove-signature", stagedNode]);
  if (process.env.SUCO_STRIP_NODE !== "0") must("strip", ["-x", stagedNode]);
  for (const file of ["host.mjs", "host-meta.json"]) copyFileSync(join(hostDist, file), join(hostAssets, file));
  cpSync(join(hostDist, "pdf"), join(hostAssets, "pdf"), { recursive: true });
  process.stderr.write(`node: ${node}\n`);

  step("NSH package (the release runner takes a few minutes the first time)");
  rmSync(staging, { recursive: true, force: true });
  // Leave NSH's bundle unsigned: only archive the final app after applying Node's restricted entitlements.
  // Xcode 27's strip leaves the runner build's proc-macro dylibs unloadable.
  must(
    "nsh",
    [
      "package",
      "App.tsx",
      "--target",
      "macos",
      "--icon",
      "assets/icons/Suco.icon",
      "-o",
      staging,
      "--name",
      config.name,
      "--id",
      config.id,
      ...(feedVersion ? ["--app-version", feedVersion] : []),
    ],
    {
      env: {
        CARGO_PROFILE_RUNNER_STRIP: "none",
        CARGO_PROFILE_RUNNER_BUILD_OVERRIDE_STRIP: "none",
        SUCO_OPENUI_SWIFT_CONFIG: "release",
      },
    },
  );
} finally {
  rmSync(hostAssets, { recursive: true, force: true });
}

// Keep verification builds off the production feed unless SUCO_VERIFY_FEED explicitly requests it.
if (verify && !feedVersion) rmSync(join(built, "Contents/Resources/nsh/assets/nsh-updater.json"), { force: true });

// Bundle OpenUIIntelligentUI's SwiftPM resource bundle (`Bundle.module`) into `Contents/Resources/`
// so Lucide icon lookup works in signed/packaged `.app` builds.
const swiftBuildDir = join(client, "ext/suco-native/target/swift-build");
const openUiBundleSource = readSwiftResourceBundleMarker(swiftBuildDir, "release");
const bundledOpenUiResources = join(built, "Contents/Resources/openui_OpenUIIntelligentUI.bundle");
rmSync(bundledOpenUiResources, { recursive: true, force: true });
cpSync(openUiBundleSource, bundledOpenUiResources, { recursive: true });
rmSync(join(bundledOpenUiResources, "Contents/_CodeSignature"), { recursive: true, force: true });

step("Third-party licenses");
// Others' work the app carries goes with its license (`Contents/Resources/Licenses`): Host JS notices,
// Swift OpenUI & Lucide notices from actual build outputs, the fonts, and node when its LICENSE is there.
const licenses = join(built, "Contents/Resources/Licenses");
mkdirSync(licenses, { recursive: true });
for (const file of HOST_NOTICE_FILES) {
  writeFileSync(join(licenses, file), `${readHostDistNotice(hostDist, file)}\n`, "utf8");
}
writeFileSync(join(licenses, "OpenUI-Swift.txt"), `${readSwiftOpenUiNotice(swiftBuildDir)}\n`, "utf8");
writeFileSync(join(licenses, "Lucide-ISC.txt"), `${readLucideNotice(bundledOpenUiResources)}\n`, "utf8");
for (const [from, to] of [
  ["assets/fonts/figtree/OFL.txt", "Figtree-OFL.txt"],
  ["assets/fonts/katagami-mono/OFL.txt", "Katagami-Mono-OFL.txt"],
] as const) {
  copyFileSync(join(client, from), join(licenses, to));
}
const nodeLicense = join(dirname(dirname(node)), "LICENSE");
if (existsSync(nodeLicense)) copyFileSync(nodeLicense, join(licenses, "Node.js.txt"));
else process.stderr.write(`no LICENSE next to ${node}: Node.js's license is not in the app\n`);

step("Sign");
mkdirSync(work, { recursive: true });
// For unsigned macOS output NSH writes non-empty entitlements next to the app, named after its executable.
const executable = must("plutil", [
  "-extract",
  "CFBundleExecutable",
  "raw",
  "-o",
  "-",
  join(built, "Contents/Info.plist"),
]).trim();
const appEntitlements = join(staging, `${executable}.entitlements`);
const appArgs = existsSync(appEntitlements) ? ["--entitlements", appEntitlements] : [];
must("xattr", ["-cr", join(built, "Contents/Resources")]);
let identity = signIdentity();
const notaryProfile = process.env.SUCO_NOTARY_PROFILE;
if (notaryProfile && !identityName(identity).startsWith("Developer ID Application:"))
  throw new Error(`SUCO_NOTARY_PROFILE needs a Developer ID Application identity, not ${identity}`);
const nodeArgs = ["--identifier", `${config.id}.node`, "--entitlements", join(client, "macos/node.entitlements")];
/** Signs a resource-only nested bundle (no executable, so no hardened runtime flag). */
function signResourceBundle(path: string, id: string): boolean {
  const args = ["--force"];
  if (id !== "-") args.push("--timestamp");
  const result = run("codesign", [...args, "--sign", id, path], { timeout: SIGN_TIMEOUT_MS });
  if (result.code === 0) return true;
  process.stderr.write(result.stderr);
  if (result.timedOut) return false;
  throw new Error(`codesign failed for ${path}`);
}
/** A keychain prompt nobody answered: an app meant to be notarized stops here instead of being signed ad hoc. */
function keychainStuck(): void {
  if (!notaryProfile) return;
  throw new Error(
    `signing with ${identity} waited on a keychain prompt: allow codesign to use the key ("Always Allow"), then run again`,
  );
}
if (
  identity !== "-" &&
  (!sign(bundledNode, identity, nodeArgs) || !signResourceBundle(bundledOpenUiResources, identity))
) {
  keychainStuck();
  process.stderr.write("signing waited on the keychain too long: signing ad hoc instead\n");
  identity = "-";
}
if (identity === "-") {
  sign(bundledNode, "-", nodeArgs);
  signResourceBundle(bundledOpenUiResources, "-");
}
if (!sign(built, identity, appArgs)) {
  keychainStuck();
  process.stderr.write("signing the app waited on the keychain too long: signing ad hoc instead\n");
  identity = "-";
  sign(bundledNode, "-", nodeArgs);
  signResourceBundle(bundledOpenUiResources, "-");
  sign(built, "-", appArgs);
}
must("codesign", ["--verify", "--strict", bundledNode]);
must("codesign", ["--verify", "--strict", bundledOpenUiResources]);
must("codesign", ["--verify", "--deep", "--strict", "--verbose=2", built]);

// S5 / SF-2: Verify the packaged Mach-O executable links only system libraries or relative dependencies
// that resolve strictly inside `/System/Library/`, `/usr/lib/`, or the packaged `.app` bundle.
const mainBinary = join(built, "Contents/MacOS", executable);
const mainBinaryDir = dirname(mainBinary);
const realBuiltRoot = realpathSync(built);

const parseMachORpaths = (binaryPath: string): string[] => {
  const output = must("otool", ["-l", binaryPath]);
  const lines = output.split("\n");
  const rpaths: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]?.includes("cmd LC_RPATH")) continue;
    for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) {
      const m = /^\s*path\s+(.+?)\s+\(offset\s+\d+\)\s*$/.exec(lines[j] ?? "");
      if (m?.[1]) {
        rpaths.push(m[1]);
        break;
      }
    }
  }
  return rpaths;
};

const isAllowedResolvedDylib = (resolvedPath: string): boolean => {
  if (resolvedPath.startsWith("/System/Library/") || resolvedPath.startsWith("/usr/lib/")) {
    return true;
  }
  if (!existsSync(resolvedPath)) return false;
  const realTarget = realpathSync(resolvedPath);
  return realTarget === realBuiltRoot || realTarget.startsWith(`${realBuiltRoot}/`);
};

const expandLoaderPrefix = (raw: string): string => {
  if (raw.startsWith("@executable_path/")) return resolve(mainBinaryDir, raw.slice("@executable_path/".length));
  if (raw.startsWith("@loader_path/")) return resolve(mainBinaryDir, raw.slice("@loader_path/".length));
  return raw;
};

const rpathDirs = parseMachORpaths(mainBinary).map(expandLoaderPrefix);
const linkedLibs = must("otool", ["-L", mainBinary])
  .split("\n")
  .slice(1)
  .map((line) => line.trim().split(" ")[0] ?? "")
  .filter(Boolean);

const disallowedLibs: string[] = [];
for (const lib of linkedLibs) {
  if (lib.startsWith("/System/Library/") || lib.startsWith("/usr/lib/")) {
    continue;
  }
  if (lib.startsWith("@executable_path/") || lib.startsWith("@loader_path/")) {
    const resolved = expandLoaderPrefix(lib);
    if (!isAllowedResolvedDylib(resolved)) {
      disallowedLibs.push(`${lib} -> ${resolved}`);
    }
    continue;
  }
  if (lib.startsWith("@rpath/")) {
    const rel = lib.slice("@rpath/".length);
    const matched = rpathDirs.some((dir) => isAllowedResolvedDylib(resolve(dir, rel)));
    if (!matched) {
      disallowedLibs.push(`${lib} (unresolved in LC_RPATH: [${rpathDirs.join(", ")}])`);
    }
    continue;
  }
  disallowedLibs.push(lib);
}
if (disallowedLibs.length > 0) {
  throw new Error(`Unexpected non-system dynamic libraries linked in ${mainBinary}:\n${disallowedLibs.join("\n")}`);
}
if (notaryProfile) {
  if (identity === "-") throw new Error("not notarizing an app signed ad hoc");
  step("Notarize");
  notarize(built, notaryProfile);
}

mkdirSync(out, { recursive: true });
rmSync(app, { recursive: true, force: true });
renameSync(built, app);
rmSync(staging, { recursive: true, force: true });

if (process.env.SUCO_ZIP === "1") {
  step("Archive");
  // The updater's platform names (NSH 0.8.1): an Apple Silicon client looks for `macos-aarch64`.
  const arch = releaseArch();
  const zip = join(out, releaseZipName(config.name, config.version, arch));
  rmSync(zip, { force: true });
  // NSH's zip extractor would keep AppleDouble (._*) entries as ordinary files, breaking the app's signature.
  must("ditto", ["-c", "-k", "--keepParent", "--norsrc", "--noextattr", app, zip]);
  process.stderr.write(`${zip}\n`);
}

process.stdout.write(
  `${app}\nsigned with: ${identity === "-" ? "ad hoc" : identity}\n${notaryProfile ? "notarized and stapled\n" : ""}`,
);
