import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { unwrapShellCommand } from "./shell.ts";

describe("unwrapShellCommand", () => {
  test("strips zsh/bash/sh -c wrappers and unescapes quoted inner commands", () => {
    assert.equal(unwrapShellCommand('/bin/zsh -lc "cat package.json"'), "cat package.json");
    assert.equal(unwrapShellCommand("bash -c 'ls -la src'"), "ls -la src");
    assert.equal(unwrapShellCommand("sh -c 'echo '\\''hi'\\'''"), "echo 'hi'");
    assert.equal(unwrapShellCommand('/usr/bin/env bash -lc "echo \\"hi\\""'), 'echo "hi"');
    assert.equal(unwrapShellCommand("git status"), "git status");
    // Never unwrap across trailing chained commands or multiple quoted segments.
    assert.equal(unwrapShellCommand("sh -c 'cat a' && touch 'b'"), "sh -c 'cat a' && touch 'b'");
    assert.equal(unwrapShellCommand('bash -c "cat a" && rm -f "b"'), 'bash -c "cat a" && rm -f "b"');
  });
});
