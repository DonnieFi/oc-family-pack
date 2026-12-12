import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stagePackage } from "./pack.ts";

test("the ClawHub package points only at built assets and keeps the source manifest intact", () => {
  const source = new URL("../package.json", import.meta.url);
  const original = readFileSync(source, "utf8");
  const dir = mkdtempSync(join(tmpdir(), "ocfp-pack-test-"));
  try {
    stagePackage(dir);
    assert.equal(readFileSync(source, "utf8"), original);
    const expected = JSON.parse(original);
    assert.equal(expected.openclaw.controlUi, "./src/control-ui.ts");
    delete expected.openclaw.controlUi;
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")), expected);
    const manifest = JSON.parse(readFileSync(join(dir, "openclaw.plugin.json"), "utf8"));
    assert.equal(manifest.version, expected.version);
    const { entry, styles } = manifest.controlUi;
    assert.deepEqual(readdirSync(join(dir, "dist/control-ui")), [entry.split("/")[2]]);
    for (const path of [entry, ...styles, ...expected.openclaw.extensions, "dist/store-worker.js", "skills/family/SKILL.md", "assets/icon.png", "LICENSE"]) {
      assert.ok(existsSync(join(dir, path)), path);
    }
    for (const path of ["src", "node_modules", ".beads", "scripts", "docs/proof"]) {
      assert.equal(existsSync(join(dir, path)), false, path);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
