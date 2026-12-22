import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  clearCommands,
  createCommandBus,
  dispatchCommand,
  hasCommand,
  registerCommand,
  registerCommands,
} from "./commandBus.ts";

describe("CommandBus", () => {
  test("dispatches registered commands with typed arguments and returns false when unregistered", () => {
    const bus = createCommandBus<{
      greet: (name: string) => void;
      ping: () => void;
    }>();

    assert.equal(bus.has("greet"), false);
    assert.equal(bus.dispatch("greet", "world"), false);

    const calls: string[] = [];
    const dispose = bus.register("greet", (name) => calls.push(`hello ${name}`));
    assert.equal(bus.has("greet"), true);
    assert.equal(bus.dispatch("greet", "suco"), true);
    assert.deepEqual(calls, ["hello suco"]);

    dispose();
    assert.equal(bus.has("greet"), false);
    assert.equal(bus.dispatch("greet", "again"), false);
  });

  test("stale unregister does not clear a newer replacement handler", () => {
    const bus = createCommandBus<{ run: () => void }>();
    const calls: string[] = [];
    const disposeFirst = bus.register("run", () => calls.push("first"));
    const disposeSecond = bus.register("run", () => calls.push("second"));

    disposeFirst();
    assert.equal(bus.dispatch("run"), true);
    assert.deepEqual(calls, ["second"]);

    disposeSecond();
    assert.equal(bus.has("run"), false);
  });

  test("registerMany wires and cleans up multiple handlers together", () => {
    clearCommands();
    const calls: string[] = [];
    const dispose = registerCommands({
      openSettings: (section) => calls.push(`settings:${section ?? "default"}`),
      openPalette: () => calls.push("palette"),
      newChat: () => calls.push("newChat"),
      openOnboarding: (mode) => calls.push(`onboarding:${mode ?? "replay"}`),
    });

    assert.equal(hasCommand("openSettings"), true);
    assert.equal(hasCommand("openAddProject"), false);
    assert.equal(dispatchCommand("openSettings", "providers"), true);
    assert.equal(dispatchCommand("openPalette"), true);
    assert.equal(dispatchCommand("newChat"), true);
    assert.equal(dispatchCommand("openOnboarding", "connect"), true);
    assert.equal(dispatchCommand("openAddProject"), false);
    assert.deepEqual(calls, ["settings:providers", "palette", "newChat", "onboarding:connect"]);

    dispose();
    assert.equal(hasCommand("openSettings"), false);
    assert.equal(hasCommand("openPalette"), false);
    assert.equal(hasCommand("newChat"), false);
    assert.equal(hasCommand("openOnboarding"), false);

    const disposeOne = registerCommand("openNewGroup", (id) => calls.push(`group:${id ?? "none"}`));
    assert.equal(dispatchCommand("openNewGroup", "t1"), true);
    assert.equal(calls.at(-1), "group:t1");
    disposeOne();
    clearCommands();
  });
});
