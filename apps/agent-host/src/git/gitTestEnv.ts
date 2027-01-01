import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { CheckoutIdentity } from "@suco/protocol";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { resolveCheckout } from "../workspaces/checkoutIdentity.ts";
import type { GitCheckout } from "./checkout.ts";

export const checkout = (path: string): CheckoutIdentity =>
  resolveCheckout({ path, kind: "local", environmentId: "test" });

export function gitCheckout(path: string): GitCheckout {
  const id = checkout(path);
  assert.equal(id.kind, "git");
  return id;
}

export const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", ...args], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

export function write(dir: string, files: Record<string, string | Buffer>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

export function createGitTestEnv(t: TestContext) {
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());

  // LIFO: close readers, stop processes, close the database, then restore permissions and remove files.
  const files = cleanup.use(new DisposableStack());
  const db = openDatabase(":memory:");
  cleanup.defer(() => db.close());
  const supervisor = new ProcessSupervisor(db, () => {});
  cleanup.defer(() => supervisor.stopAll());

  const temp = (): string => {
    const dir = makeTempDir("suco-git-");
    files.defer(() => rmSync(dir, { recursive: true, force: true }));
    return realpathSync(dir);
  };

  return {
    db,
    supervisor,
    temp,
    initRepo(): string {
      const dir = temp();
      git(dir, "init", "-q", "-b", "main");
      return dir;
    },
    onClose(close: () => void) {
      cleanup.defer(close);
    },
    chmod(path: string, mode: number, restoreMode: number) {
      chmodSync(path, mode);
      files.defer(() => chmodSync(path, restoreMode));
    },
  };
}

export type GitTestEnv = ReturnType<typeof createGitTestEnv>;
