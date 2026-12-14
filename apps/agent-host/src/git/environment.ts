/** A Host launched from a Git hook can inherit repository selectors. Let cwd alone choose
 * the checkout. Checkpoint operations set their private index explicitly afterwards. */
export function gitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_CEILING_DIRECTORIES",
    "GIT_PREFIX",
  ]) {
    delete env[key];
  }
  return { ...env, LANGUAGE: "C", LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" };
}
