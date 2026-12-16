import { lstatSync, realpathSync } from "node:fs";
import type { CheckoutIdentity } from "@suco/protocol";

export type GitCheckout = Extract<CheckoutIdentity, { kind: "git" }>;

/** Every command uses the original checkout. Never resolve a new worktree from an
 * asynchronously discovered path between authorization and the next Git invocation. */
export function checkoutRoot(identity: GitCheckout): string {
  for (const dir of new Set([identity.root, identity.workspaceRoot, identity.gitDir, identity.gitCommonDir])) {
    const info = lstatSync(dir.realpath, { bigint: true });
    if (
      !info.isDirectory() ||
      String(info.dev) !== dir.dev ||
      String(info.ino) !== dir.ino ||
      realpathSync.native(dir.realpath) !== dir.realpath
    )
      throw new Error("workspace checkout changed during Git read");
  }
  return identity.root.realpath;
}

// The OS resolves cwd *after* the Host's last check. Check "." in the child before exec,
// including when an ancestor was moved and restored without touching the root inode.
// Paths and Git arguments are positional parameters, never interpolated into shell code.
const checkedGit = `
actual=$(/usr/bin/stat "$1" "%d:%i" . "$2" "$3" "$4") || exit 1
if [ "$actual" != "$5" ]; then
  echo 'workspace checkout changed during Git read' >&2
  exit 1
fi
shift 5
exec git "$@"
`;

export function gitCommand(identity: GitCheckout, args: string[]) {
  const cwd = checkoutRoot(identity);
  const { root, workspaceRoot, gitDir, gitCommonDir } = identity;
  const expected = [root, workspaceRoot, gitDir, gitCommonDir].map((dir) => `${dir.dev}:${dir.ino}`).join("\n");
  return {
    cwd,
    command: "/bin/sh",
    args: [
      "-c",
      checkedGit,
      "suco-git",
      process.platform === "darwin" ? "-f" : "-c",
      workspaceRoot.realpath,
      gitDir.realpath,
      gitCommonDir.realpath,
      expected,
      ...args,
    ],
  };
}
