import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { compareSemver, isNewerVersion } from "./semver.ts";
describe("semver comparison", () => {
  test("compares releases and never reports prereleases or older versions as updates over stable", () => {
    assert.equal(compareSemver("0.177.0", "0.175.0"), 1);
    assert.equal(compareSemver("1.5.28", "1.5.28"), 0);
    assert.equal(compareSemver("1.5.26", "1.5.28"), -1);
    assert.equal(compareSemver("1.0.0", "1.0.0-rc.1"), 1);
    assert.equal(compareSemver("1.0.0-alpha.2", "1.0.0-alpha.10"), -1);

    assert.equal(isNewerVersion("0.175.0", "0.177.0"), true);
    assert.equal(isNewerVersion("0.177.0", "0.177.0"), false);
    assert.equal(isNewerVersion("0.178.0", "0.177.0"), false);
    assert.equal(isNewerVersion("0.177.0", "0.178.0-alpha.1"), false, "no prerelease over stable");
    assert.equal(isNewerVersion("0.177.0-alpha.1", "0.177.0"), true, "stable beats prerelease");
    assert.equal(isNewerVersion("0.177.0-alpha.1", "0.177.0-alpha.2"), true);
    assert.equal(isNewerVersion(null, "0.177.0"), false);
    assert.equal(isNewerVersion("0.175.0", "not-a-version"), false);
  });
});
