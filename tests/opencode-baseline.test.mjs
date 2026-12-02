import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const lock = JSON.parse(
  await readFile(new URL("../package-lock.json", import.meta.url), "utf8"),
);
const manifest = JSON.parse(
  await readFile(
    new URL("../packages/opencode/package.json", import.meta.url),
    "utf8",
  ),
);
const core = JSON.parse(
  await readFile(
    new URL("../packages/core/package.json", import.meta.url),
    "utf8",
  ),
);
const entry = lock.packages["packages/opencode"];

test("published OpenCode package has no OpenCode engine gate and retains the Node requirement", () => {
  assert.equal(Object.hasOwn(manifest.engines, "opencode"), false);
  assert.equal(manifest.engines.node, ">=22.18.0");
  assert.equal(Object.hasOwn(entry.engines, "opencode"), false);
  assert.equal(entry.engines.node, manifest.engines.node);
});

test("published OpenCode package bundles the private core instead of depending on it", () => {
  assert.equal(core.private, true);
  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
    "devDependencies",
  ]) {
    assert.equal(manifest[field]?.[core.name], undefined, field);
    assert.equal(entry[field]?.[core.name], undefined, field);
  }
  assert.equal(manifest.dependencies, undefined);
});

test("release retains pinned plugin API and theme build dependencies", () => {
  for (const name of ["@opencode/plugin", "@opencode/theme"]) {
    assert.equal(manifest.devDependencies[name], "2.4.3", name);
    // Core's shared modules and generation-2 adapters are typed against the same API.
    assert.equal(core.devDependencies[name], "2.4.3", name);
    assert.equal(lock.packages[`node_modules/${name}`].version, "2.4.3", name);
  }
  // OpenCode 2 moved its packages to the @opencode scope.
  for (const name of ["@opencode-ai/plugin", "@opencode-ai/sdk"]) {
    assert.equal(manifest.devDependencies[name], undefined, name);
    assert.equal(core.devDependencies[name], undefined, name);
  }
});

test("test-only host policy retains the range and floor independently of package engines", async () => {
  const support = JSON.parse(
    await readFile(new URL("./opencode.json", import.meta.url), "utf8"),
  );
  assert.equal(support.range, "2.4.x");
  assert.equal(support.floor, "2.4.0");
});

test("TUI dev dependencies match the copies every supported OpenCode host loads", () => {
  // OpenCode 2.4.x provides a plugin's @opentui/* and solid-js imports from
  // its own copies (@opentui 0.9.9 and solid-js 1.9.17). Building against
  // newer releases would let code use APIs no supported host provides. Core
  // shares these versions, so npm hoists one copy that both packages resolve.
  for (const name of ["@opentui/core", "@opentui/keymap", "@opentui/solid"]) {
    assert.equal(manifest.devDependencies[name], "0.9.9", name);
    assert.equal(core.devDependencies[name], "0.9.9", name);
    assert.equal(lock.packages[`node_modules/${name}`].version, "0.9.9", name);
    assert.equal(
      lock.packages[`packages/opencode/node_modules/${name}`],
      undefined,
    );
  }
  assert.equal(manifest.devDependencies["solid-js"], "1.9.17");
  assert.equal(core.devDependencies["solid-js"], "1.9.17");
  assert.equal(lock.packages["node_modules/solid-js"].version, "1.9.17");
});
