import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configuredProxyPasswordReset, proxyPasswordMethod } from "./proxy-password.ts";
import { parseConfig } from "./config.ts";

type Request = Parameters<ReturnType<typeof proxyPasswordMethod>>[0];
const config = parseConfig({
  accessMode: "lan",
  members: [
    { id: "alex", displayName: "Alex", login: "alex@example.test", role: "parent" },
    { id: "riley", displayName: "Riley", login: "riley@example.test", role: "kid" },
  ],
});
const client = (login?: string, admin = true) => ({
  ...(login ? { authenticatedUserId: login } : { usesSharedGatewayAuth: true }),
  connect: { scopes: admin ? ["operator.admin"] : ["operator.write"] },
}) as Request["client"];
const params = { memberId: "riley", expectedLogin: "riley@example.test", password: "synthetic-only-passphrase" };

test("reset uses the saved proxy login and does not return the password", async () => {
  const seen: unknown[] = [];
  const method = proxyPasswordMethod(() => config, async (login, password, mayWrite) => {
    seen.push([login, password]);
    assert.equal(mayWrite?.(), true);
    return true;
  });
  const responses: unknown[] = [];
  await method({ client: client("alex@example.test"), hasCurrentClientAuthority: () => true, params, respond: (_ok, result) => responses.push(result) });
  assert.deepEqual(seen, [[params.expectedLogin, params.password]]);
  assert.deepEqual(responses, [{ ok: true }]);
});

test("reset rechecks authority, caller role and saved login at the write boundary", async () => {
  let saved = config;
  let admin = true;
  const responses: unknown[] = [];
  const request: Request = { client: client("alex@example.test"), hasCurrentClientAuthority: () => admin, params, respond: (_ok, result) => responses.push(result) };
  for (const invalidate of [
    () => { admin = false; },
    () => { saved = { ...config, members: config.members.filter(member => member.id !== "alex") }; },
    () => { saved = { ...config, members: config.members.map(member => member.id === "riley" ? { ...member, profileId: "new@example.test" } : member) }; },
  ]) {
    saved = config;
    admin = true;
    let entered = 0;
    const method = proxyPasswordMethod(() => saved, async (_login, _password, mayWrite) => {
      entered++;
      assert.equal(mayWrite?.(), true);
      await Promise.resolve();
      invalidate();
      return mayWrite?.() === true;
    });
    await method(request);
    assert.equal(entered, 1);
    assert.equal((responses.pop() as { ok: boolean }).ok, false);
  }
});

test("reset fails closed without current named parent admin authority and a matching saved login", async () => {
  let calls = 0;
  const method = proxyPasswordMethod(() => config, async () => { calls++; return true; });
  const base: Request = { client: client("alex@example.test"), hasCurrentClientAuthority: () => true, params, respond: (_ok, result) => assert.equal((result as { ok: boolean }).ok, false) };
  await method({ ...base, client: client("riley@example.test") });
  await method({ ...base, client: client("alex@example.test", false) });
  await method({ ...base, client: client() });
  await method({ ...base, hasCurrentClientAuthority: () => false });
  await method({ ...base, params: { ...params, expectedLogin: "other@example.test" } });
  await method({ ...base, params: { ...params, password: "⬡".repeat(25) } });
  await method({ ...base, params: { ...params, password: "missing\nnewline?" } });
  await proxyPasswordMethod(() => ({ ...config, demo: true }), async () => { calls++; return true; })(base);
  await proxyPasswordMethod(() => ({ ...config, accessMode: "solo" }), async () => { calls++; return true; })(base);
  assert.equal(calls, 0);
});

test("failed providers do not expose exceptions and overlapping resets are refused", async () => {
  let reject!: (reason: Error) => void;
  const method = proxyPasswordMethod(() => config, () => new Promise<boolean>((_, fail) => { reject = fail; }));
  const responses: unknown[] = [];
  const request: Request = { client: client("alex@example.test"), hasCurrentClientAuthority: () => true, params, respond: (_ok, result) => responses.push(result) };
  const pending = method(request);
  await method(request);
  reject(new Error(params.password));
  await pending;
  assert.match(JSON.stringify(responses), /already running/);
  assert.match(JSON.stringify(responses), /did not confirm/);
  assert.ok(!JSON.stringify(responses).includes(params.password));
  assert.equal(configuredProxyPasswordReset("relative-command"), undefined);
  assert.equal(await configuredProxyPasswordReset("/nonexistent-password-helper")?.("fake", params.password), false);
});

test("the helper gets only the documented stdin payload and its exit status determines success", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ocfp-password-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "provider");
  await writeFile(path, `#!/bin/sh
[ "$#" -eq 0 ] || exit 1
[ -z "${'\$'}{OPENCLAW_STATE_DIR+x}" ] || exit 1
[ -z "${'\$'}{HOME+x}" ] || exit 1
IFS= read -r body || exit 1
[ "$body" = '{"login":"riley@example.test","password":"synthetic-only-passphrase"}' ] || exit 1
if IFS= read -r extra; then exit 1; fi
exit 0
`, { mode: 0o700 });
  const provider = configuredProxyPasswordReset(path)!;
  assert.equal(await provider(params.expectedLogin, params.password), true);
  assert.equal(await provider(params.expectedLogin, "different-synthetic-passphrase"), false);
});
