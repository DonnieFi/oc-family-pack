import { execFileSync } from "node:child_process";
import { cpSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

export function stagePackage(dir: string) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  for (const file of globSync([...pkg.files, "LICENSE"], { cwd: root })) {
    cpSync(join(root, file), join(dir, file), { recursive: true });
  }
  // The builder needs the TypeScript entry. The installed plugin uses the
  // compiled entry and styles in openclaw.plugin.json instead.
  delete pkg.openclaw.controlUi;
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
}

if (import.meta.main) {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error("Run npm run pack to create the ClawHub archive.");
  const dir = mkdtempSync(join(tmpdir(), "ocfp-pack-"));
  try {
    stagePackage(dir);
    const destination = resolve(process.argv[2] ?? ".");
    execFileSync(process.execPath, [npm, "pack", "--ignore-scripts", "--silent", "--pack-destination", destination], {
      cwd: dir, stdio: "inherit",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
