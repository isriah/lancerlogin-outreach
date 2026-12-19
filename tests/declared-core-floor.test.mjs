// The lowest LancerLogin this plugin claims to support is the one its release gate builds against, so the claim is tested.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

test("the low end of lancerlogin.core is the Core release that Verify builds against", () => {
  const range = read("../package.json").lancerlogin.core;
  const pinned = read("../.github/plugin-release.json").core.tag;
  const floor = /^>=(\S+)/.exec(range)?.[1];
  assert.ok(floor, `lancerlogin.core (${range}) must start with >=<version>`);
  assert.equal(`v${floor}`, pinned, "raise or lower lancerlogin.core together with core.tag in .github/plugin-release.json: Verify proves only the Core it builds against");
});
