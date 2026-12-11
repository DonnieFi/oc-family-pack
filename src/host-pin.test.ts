import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { satisfies } = require("semver") as { satisfies: (version: string, range: string) => boolean };

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  peerDependencies: { openclaw: string };
  devDependencies: { openclaw: string };
  openclaw: { install: { minHostVersion: string }; compat: { pluginApi: string }; build: { openclawVersion: string } };
};

const HOST = "2026.11.3";
const PEER = `>=${HOST}`;

test("the build is reproducible and host admission has a minimum with no upper bound", () => {
  assert.equal(pkg.devDependencies.openclaw, HOST);
  assert.equal(pkg.openclaw.build.openclawVersion, HOST);
  assert.equal(pkg.openclaw.install.minHostVersion, `>=${HOST}`);
  assert.equal(pkg.openclaw.compat.pluginApi, `>=${HOST}`);
  assert.equal(pkg.peerDependencies.openclaw, PEER);
  assert.equal(satisfies(HOST, PEER), true);
  assert.equal(satisfies("2026.11.4", PEER), true);
  assert.equal(satisfies("2026.11.0", PEER), false);
  assert.equal(satisfies("2026.10.10", PEER), false);
  for (const version of ["2026.12.0", "2026.12.7", "2027.1.1"]) assert.equal(satisfies(version, PEER), true);
});

test("the publish allowlist follows the active Control UI bundle", () => {
  const { files } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const { controlUi } = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  assert.deepEqual(files.filter((name: string) => name.startsWith("dist")), [
    "dist/*.js", controlUi.entry.slice(0, controlUi.entry.lastIndexOf("/")),
  ]);
});
