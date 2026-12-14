import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  read,
  renameSync,
  rmSync,
  unlinkSync,
  write,
  fchmodSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import type { CheckoutIdentity } from "@suco/protocol";
import type { Orchestrator } from "../orchestration/orchestrator.ts";
import { contains, fileKeys, resolveCheckout } from "../workspaces/checkoutIdentity.ts";
import { CheckpointStale, CheckpointUnavailable, type Checkpoints, type RestoreChain } from "./checkpoints.ts";
import { pinned, type FileState, type RestoreFile } from "./restorePlans.ts";
import { makeTempDir } from "../temp.ts";

/** Walk from the checkout down. Never mkdir through an unchecked component, even for a deleted file. */
function safePath(root: string, path: string, created?: Map<string, string>) {
  const full = resolve(root, path);
  if (!contains(root, full) || relative(root, full) !== path || !path)
    throw new CheckpointUnavailable("unsafe restore path");
  let dir = root;
  for (const part of path.split(sep).slice(0, -1)) {
    dir = join(dir, part);
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info) {
      if (created) {
        mkdirSync(dir);
        created.set(dir, objectKey(dir)!);
      } else break;
    } else if (!info.isDirectory() || lstatSync(join(dir, ".git"), { throwIfNoEntry: false }))
      throw new CheckpointUnavailable("unsafe restore ancestor");
  }
  return full;
}

function objectKey(path: string, leaf = false) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  return leaf ? `${stat.dev}:${stat.ino}:${stat.ctimeNs}` : `${stat.dev}:${stat.ino}`;
}

function pathIdentity(identity: CheckoutIdentity, path: string, created?: Map<string, string>) {
  const full = safePath(identity.root.realpath, path);
  const parents = [];
  for (let parent = dirname(full); parent !== identity.root.realpath; parent = dirname(parent)) {
    const key = objectKey(parent);
    if (created?.has(parent)) {
      if (key !== created.get(parent)) throw new CheckpointStale("created directory changed");
      parents.push(null);
    } else parents.push(key);
  }
  return { parents, leaf: objectKey(full, true) };
}

function checkIdentity(identity: CheckoutIdentity, file: RestoreFile, created?: Map<string, string>, written = false) {
  const current = pathIdentity(identity, file.path, created);
  if (
    !isDeepStrictEqual(current.parents, file.expectedIdentity.parents) ||
    (!written && current.leaf !== file.expectedIdentity.leaf)
  )
    throw new CheckpointStale("file or containing directory changed");
}

const readChunk = promisify(read);
const writeChunk = promisify(write);

/** Digest and (optionally) copy the same open inode. Never follow a link or block on a pipe. */
async function observe(path: string, copy?: string, mode = 0o600): Promise<FileState> {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!entry) return null;
  if (!entry.isFile() || entry.nlink !== 1n) throw new CheckpointUnavailable("unsupported restore entry");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let out: number | undefined;
  try {
    const check = () => {
      const info = fstatSync(fd, { bigint: true });
      if (info.dev !== entry.dev || info.ino !== entry.ino || info.ctimeNs !== entry.ctimeNs)
        throw new CheckpointStale("file changed during read");
    };
    check();
    if (copy) out = openSync(copy, "wx", 0o600);
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead: n } = await readChunk(fd, buf, 0, buf.length, null);
      if (!n) break;
      hash.update(buf.subarray(0, n));
      if (out !== undefined) {
        for (let pos = 0; pos < n;) {
          const { bytesWritten } = await writeChunk(out, buf, pos, n - pos, null);
          if (!bytesWritten) throw new Error("short restore write");
          pos += bytesWritten;
        }
      }
    }
    if (out !== undefined) fchmodSync(out, mode);
    check();
    if (objectKey(path, true) !== `${entry.dev}:${entry.ino}:${entry.ctimeNs}`)
      throw new CheckpointStale("file changed during read");
    return { digest: hash.digest("hex"), mode: Number(entry.mode & 0o7777n) };
  } finally {
    closeSync(fd);
    if (out !== undefined) closeSync(out);
  }
}

function match(actual: FileState, wanted: FileState) {
  if (!isDeepStrictEqual(actual, wanted)) throw new CheckpointStale("file state changed");
}
export function inspect(identity: CheckoutIdentity, file: RestoreFile, copy?: string) {
  const full = safePath(identity.root.realpath, file.path);
  if (
    !contains(identity.workspaceRoot.realpath, full) ||
    fileKeys(identity, [full])[0]!.physicalKey !== file.physicalKey
  )
    throw new CheckpointStale("physical path changed");
  return observe(full, copy);
}

export async function previewFiles(checkpoints: Checkpoints, chain: RestoreChain & { identity: CheckoutIdentity }) {
  const { identity, steps, top, changes } = chain;
  const stage = makeTempDir("suco-preview-");
  try {
    const before = join(stage, "before");
    const after = join(stage, "after");
    const delta = await checkpoints.restoreDelta(chain);
    await checkpoints.stage(
      top,
      steps[0]!.before,
      changes.filter((f) => f.action === "restore").map((f) => f.path),
      before,
    );
    await checkpoints.stage(
      top,
      steps.at(-1)!.end,
      delta.filter((f) => f.afterPresent).map((f) => f.repoPath),
      after,
    );
    const keys = fileKeys(
      identity,
      changes.map((c) => resolve(top, c.path)),
    );
    const files: RestoreFile[] = [];
    for (const [i, change] of changes.entries()) {
      const path = change.path;
      const file = {
        ...change,
        expectedIdentity: pathIdentity(identity, path),
        physicalKey: keys[i]!.physicalKey,
        expected: null,
        target: null,
      };
      const expected = await inspect(identity, file);
      checkIdentity(identity, file);
      const end = await observe(safePath(after, path));
      const target = await observe(safePath(before, path));
      if (delta[i]?.repoPath !== path || !!target !== (change.action === "restore") || !!end !== delta[i].afterPresent)
        throw new CheckpointUnavailable("incomplete checkout");
      if (expected?.digest !== end?.digest || ((expected?.mode ?? 0) & 0o100) !== ((end?.mode ?? 0) & 0o100))
        throw new CheckpointStale("working tree changed during preview");
      files.push({ ...file, expected, target });
    }
    return files;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export async function verifyExpected(
  identity: CheckoutIdentity,
  file: RestoreFile,
  backup?: string,
  created?: Map<string, string>,
) {
  checkIdentity(identity, file, created);
  match(await inspect(identity, file, backup), file.expected);
  checkIdentity(identity, file, created);
  if (backup && file.expected && (await observe(backup))?.digest !== file.expected.digest)
    throw new Error("backup digest mismatch");
}

export async function verifyTarget(stage: string, file: RestoreFile) {
  match(await observe(safePath(stage, file.path)), file.target);
}
export async function writeFileStep(
  identity: CheckoutIdentity,
  file: RestoreFile,
  stage: string,
  created: Map<string, string>,
  checkHead: () => Promise<void>,
  assertHeadFile: () => void,
) {
  await verifyExpected(identity, file, undefined, created);
  const source = safePath(stage, file.path);
  const sourceKey = objectKey(source, true);
  if (file.target) await verifyTarget(stage, file);
  const beforeWrite = () => {
    checkIdentity(identity, file, created);
    assertHeadFile();
    if (safePath(stage, file.path) !== source || objectKey(source, true) !== sourceKey)
      throw new CheckpointStale("staged file changed");
  };
  await checkHead();
  beforeWrite();
  const full = safePath(identity.root.realpath, file.path, file.target ? created : undefined);
  if (!file.target) {
    unlinkSync(full);
    // Git has no evidence about pre-existing empty directories. Leave them intact.
    return;
  }
  try {
    renameSync(source, full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    // Across volumes keep the final replacement atomic too.
    const tmp = join(dirname(full), ".suco-" + randomUUID());
    try {
      match(await observe(source, tmp, file.target.mode), file.target);
      const key = objectKey(tmp, true);
      match(await observe(tmp), file.target);
      await checkHead();
      beforeWrite();
      if (objectKey(tmp, true) !== key) throw new CheckpointStale("temporary copy changed");
      renameSync(tmp, full);
    } finally {
      safePath(identity.root.realpath, file.path);
      rmSync(tmp, { force: true });
    }
  }
}

export async function verifyWritten(identity: CheckoutIdentity, file: RestoreFile, created: Map<string, string>) {
  checkIdentity(identity, file, created, true);
  const observed = pathIdentity(identity, file.path, created);
  match(await inspect(identity, file), file.target);
  const recheck = () => {
    if (!isDeepStrictEqual(observed, pathIdentity(identity, file.path, created)))
      throw new CheckpointStale("restored file changed");
  };
  recheck();
  return recheck;
}

/** No writes to the checkout during recovery, even when every file has reached the target. */
export async function reconcileRestorePlans(orchestrator: Orchestrator, checkpoints: Checkpoints) {
  const plans = orchestrator.restorePlans;
  for (const plan of plans.interrupted()) {
    const id = plan.plan_id;
    if (plan.command_id && orchestrator.hasReceiptFor(plan.command_id, plan.actor_id)) {
      plans.finish(id, "committed");
      continue;
    }
    let result: "partial" | "unknown" | "aborted" = "aborted";
    try {
      const { identity, head, fileCount } = pinned(plan);
      const workspace = orchestrator.readModel.requireWorkspace(plan.workspace_id);
      const files = plans.files(id);
      if (
        identity.kind !== "git" ||
        identity.checkoutId !== plan.checkout_id ||
        workspace.version !== plan.workspace_version ||
        files.length !== fileCount ||
        !isDeepStrictEqual(identity, resolveCheckout(workspace)) ||
        head !== (await checkpoints.checkoutHead(identity.root.realpath, identity.gitDir.realpath)) ||
        !isDeepStrictEqual(identity, resolveCheckout(workspace))
      )
        throw new Error("checkout changed");
      for (const file of files) {
        const current = await inspect(identity, file);
        if (isDeepStrictEqual(current, file.expected)) {
          checkIdentity(identity, file);
          continue;
        }
        const { parents } = pathIdentity(identity, file.path);
        if (file.expectedIdentity.parents.some((key, i) => key !== null && parents[i] !== key))
          throw new Error("parent replaced");
        if (!isDeepStrictEqual(current, file.target)) throw new Error("unrecognized file state");
        result = "partial";
      }
      // Do not lift a recovery barrier if an earlier path changed while a later hash yielded.
      if (result === "aborted") {
        if (
          head !== (await checkpoints.checkoutHead(identity.root.realpath, identity.gitDir.realpath)) ||
          !isDeepStrictEqual(identity, resolveCheckout(workspace))
        )
          throw new Error("checkout changed");
        for (const file of files) checkIdentity(identity, file);
      }
    } catch {
      result = "unknown";
    }
    plans.finish(id, result, result === "aborted" ? "not_started" : result);
  }
  plans.collect(true);
}
