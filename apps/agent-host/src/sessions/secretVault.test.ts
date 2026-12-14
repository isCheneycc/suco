import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RuntimeAnswer } from "@suco/protocol";
import { SecretAnswerVault } from "./secretVault.ts";

const sampleSecret: Extract<RuntimeAnswer, { kind: "user_input" }> = {
  kind: "user_input",
  action: "submit",
  answers: {
    q1: { optionIds: [], text: "top-secret-password" },
  },
};

describe("SecretAnswerVault", () => {
  test("stores, takes once (consume-and-erase), and returns undefined on second take", () => {
    let now = 1000;
    const vault = new SecretAnswerVault({ now: () => now, ttlMs: 10_000 });
    vault.store("t1", "r1", "c1", sampleSecret);
    assert.equal(vault.size, 1);

    const first = vault.take("r1", "c1");
    assert.deepEqual(first, sampleSecret);
    assert.equal(vault.size, 0);

    // Consumed: second take returns undefined.
    assert.equal(vault.take("r1", "c1"), undefined);
  });

  test("supports rollback delete, clearRequest, clearThread, and clearAll", () => {
    const vault = new SecretAnswerVault();
    vault.store("t1", "r1", "c1", sampleSecret);
    vault.store("t1", "r2", "c2", sampleSecret);
    vault.store("t2", "r3", "c3", sampleSecret);

    vault.delete("r1", "c1");
    assert.equal(vault.take("r1", "c1"), undefined);
    assert.equal(vault.size, 2);

    vault.clearRequest("r2");
    assert.equal(vault.size, 1);

    vault.store("t2", "r4", "c4", sampleSecret);
    vault.clearThread("t2");
    assert.equal(vault.size, 0);

    vault.store("t3", "r5", "c5", sampleSecret);
    vault.clearAll();
    assert.equal(vault.size, 0);
  });

  test("prunes expired entries after TTL", () => {
    let now = 5000;
    const vault = new SecretAnswerVault({ now: () => now, ttlMs: 1000 });
    vault.store("t1", "r1", "c1", sampleSecret);
    now = 5999;
    assert.equal(vault.size, 1);

    now = 6001;
    assert.equal(vault.take("r1", "c1"), undefined);
    assert.equal(vault.size, 0);
  });
});
