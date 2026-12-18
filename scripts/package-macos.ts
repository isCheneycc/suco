// `pnpm package:macos`: builds Suco.app for this Mac. NSH packages the client; the
// bundled Host (`dist/host.mjs`) and an official Node 24 binary go into `Contents/Resources/host/` afterwards (NSH
// has no setting for extra files), then the bundle is signed again from the inside out: node with the hardened
// runtime and only `allow-jit`, then the app; with a notary profile it is then notarized and stapled. The Liquid Glass
// icon (`assets/icons/Suco.icon`, Icon Composer) is compiled by Xcode's actool into `Assets.car`: macOS 26 and later
// show it (`CFBundleIconName`), older ones NSH's `AppIcon.icns` from `Suco.png`.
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
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { notarizeAndStaple, releaseArch, releaseZipName, signIdentity } from "./macos-distribution.ts";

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
/** The app is made, completed and signed here, and replaces the last one only once it verifies; with an `updater`
 * configured NSH also archives the app it made here, which has no Host yet. */
const staging = join(client, verify ? ".nsh/package-staging-verify.noindex" : ".nsh/package-staging.noindex");
const built = join(staging, `${config.name}.app`);
const hostDir = join(built, "Contents/Resources/host");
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

// Before anything is built: a machine without a usable node or icon compiler fails fast and keeps its last app.
const node = nodeBinary();

step("Liquid Glass icon (Xcode's actool)");
const iconOut = join(work, "icon");
rmSync(iconOut, { recursive: true, force: true });
mkdirSync(iconOut, { recursive: true });
must("xcrun", [
  "actool",
  join(client, "assets/icons/Suco.icon"),
  "--compile",
  iconOut,
  "--platform",
  "macosx",
  "--minimum-deployment-target",
  "14.0",
  "--app-icon",
  "Suco",
  "--output-partial-info-plist",
  join(iconOut, "partial.plist"),
]);

step("Host bundle");
must("pnpm", ["--filter", "@suco/agent-host", "build"], { env: { FORCE_COLOR: "0" } });

step("NSH package (the release runner takes a few minutes the first time)");
rmSync(staging, { recursive: true, force: true });
// Xcode 27's strip leaves the proc-macro dylibs of a release build unloadable ("mis-aligned LINKEDIT string pool"):
// the runner's build does not strip (NSH 0.8.1 on macOS 27; the app is stripped by NSH's own linker step).
const versionArgs = feedVersion ? ["--app-version", feedVersion] : [];
must(
  "nsh",
  [
    "package",
    "App.tsx",
    "--target",
    "macos",
    "--sign",
    "-",
    "-o",
    staging,
    "--name",
    config.name,
    "--id",
    config.id,
    ...versionArgs,
  ],
  {
    env: { CARGO_PROFILE_RUNNER_STRIP: "none", CARGO_PROFILE_RUNNER_BUILD_OVERRIDE_STRIP: "none" },
  },
);

step("Embed node and the Host");
// NSH accepts a signed update even when its app id changed. Keep verification builds off the production feed, unless
// SUCO_VERIFY_FEED asks to test updating from it.
if (verify && !feedVersion) rmSync(join(built, "Contents/Resources/nsh/assets/nsh-updater.json"), { force: true });
mkdirSync(hostDir, { recursive: true });
copyFileSync(node, join(hostDir, "node"));
chmodSync(join(hostDir, "node"), 0o755);
must("codesign", ["--remove-signature", join(hostDir, "node")]);
if (process.env.SUCO_STRIP_NODE !== "0") must("strip", ["-x", join(hostDir, "node")]);
cpSync(join(root, "apps/agent-host/dist/pdf"), join(hostDir, "pdf"), { recursive: true });
copyFileSync(join(root, "apps/agent-host/dist/host.mjs"), join(hostDir, "host.mjs"));
copyFileSync(join(root, "apps/agent-host/dist/host-meta.json"), join(hostDir, "host-meta.json"));
process.stderr.write(`node: ${node}\n`);

copyFileSync(join(iconOut, "Assets.car"), join(built, "Contents/Resources/Assets.car"));
must("plutil", ["-replace", "CFBundleIconName", "-string", "Suco", join(built, "Contents/Info.plist")]);

step("Third-party licenses");
// Others' work the app carries goes with its license (`Contents/Resources/Licenses`): the fonts, and node
// when its distribution's LICENSE is there (an official build's `bin/node` has it one folder up).
const licenses = join(built, "Contents/Resources/Licenses");
mkdirSync(licenses, { recursive: true });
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
// Keep the entitlements NSH signed the app with: the signature below replaces NSH's.
const appEntitlements = join(work, "app.entitlements");
const kept = must("codesign", ["-d", "--entitlements", "-", "--xml", built]);
if (kept && !kept.includes("<plist")) throw new Error("invalid entitlements from the NSH signature");
if (!kept) process.stderr.write("NSH signed the app without entitlements. Signing with an empty dictionary.\n");
writeFileSync(
  appEntitlements,
  kept.includes("<plist")
    ? kept
    : '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict/></plist>\n',
);
let identity = signIdentity();
const notaryProfile = process.env.SUCO_NOTARY_PROFILE;
if (notaryProfile && !identityName(identity).startsWith("Developer ID Application:"))
  throw new Error(`SUCO_NOTARY_PROFILE needs a Developer ID Application identity, not ${identity}`);
const nodeArgs = ["--identifier", `${config.id}.node`, "--entitlements", join(client, "macos/node.entitlements")];
/** A keychain prompt nobody answered: an app meant to be notarized stops here instead of being signed ad hoc. */
function keychainStuck(): void {
  if (!notaryProfile) return;
  throw new Error(
    `signing with ${identity} waited on a keychain prompt: allow codesign to use the key ("Always Allow"), then run again`,
  );
}
if (identity !== "-" && !sign(join(hostDir, "node"), identity, nodeArgs)) {
  keychainStuck();
  process.stderr.write("signing waited on the keychain too long: signing ad hoc instead\n");
  identity = "-";
}
if (identity === "-") sign(join(hostDir, "node"), "-", nodeArgs);
if (!sign(built, identity, ["--entitlements", appEntitlements])) {
  keychainStuck();
  process.stderr.write("signing the app waited on the keychain too long: signing ad hoc instead\n");
  identity = "-";
  sign(join(hostDir, "node"), "-", nodeArgs);
  sign(built, "-", ["--entitlements", appEntitlements]);
}
must("codesign", ["--verify", "--deep", "--strict", "--verbose=2", built]);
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
