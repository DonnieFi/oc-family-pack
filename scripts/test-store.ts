import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import type { FamilyStore } from "../src/store.ts";

const stores = new Map<FamilyStore, string>();
after(async () => {
  for (const [store, stateDir] of stores) {
    try { await store.stop(); }
    finally { rmSync(stateDir, { recursive: true, force: true }); }
  }
});

export function databasePath(store: FamilyStore) {
  return join(stores.get(store)!, "plugins", "oc-family-pack", "oc-family-pack.sqlite");
}

/** Exercise the same built worker entry point as a Git install. */
export async function freshStore(): Promise<FamilyStore> {
  const { openFamilyStore } = await import(new URL("../dist/store.js", import.meta.url).href);
  const stateDir = mkdtempSync(join(tmpdir(), "ocfp-test-"));
  try {
    const store = await openFamilyStore({ stateDir });
    stores.set(store, stateDir);
    return store;
  } catch (error) {
    rmSync(stateDir, { recursive: true, force: true });
    throw error;
  }
}
