import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { probeCaddyReset, resetCaddyPassword, type CommandRunner } from "./caddy-password.ts";

const HASH_ALEX = "$2a$14$" + "a".repeat(53);
const HASH_RILEY = "$2a$14$" + "r".repeat(53);
const HASH_RILEY_NEXT = "$2a$14$" + "n".repeat(53);
const HASH_RILEY_WEAK = "$2a$10$" + "w".repeat(53);
const ARGON_RILEY = "$argon2id$v=19$m=65536,t=3,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNo";
const ARGON_WEAK = "$argon2id$v=19$m=32768,t=3,p=1$c2FsdHNhbHRzYWx0$bmV3aGFzaG5ld2hhc2g";
const CONTAINER_ID = "a".repeat(64);

function caddyfileText(port: number, accounts: readonly [string, string][], algorithm: "bcrypt" | "argon2id" = "bcrypt", adminLine = `admin 127.0.0.1:${port}`): string {
  return [
    "{",
    `\t${adminLine}`,
    "}",
    "192.0.2.10 {",
    `\tbasic_auth ${algorithm} {`,
    ...accounts.map(([user, hash]) => `\t\t${user} ${hash}`),
    "\t}",
    "}",
    "",
  ].join("\n");
}

function adaptFakeCaddyfile(text: string, encodeBase64 = false): Record<string, unknown> {
  const adminListen = /\badmin\s+([^\s}]+)/.exec(text)?.[1];
  const disabled = adminListen === "off";
  const algMatch = /basic_auth\s+(bcrypt|argon2id)\s*\{([\s\S]*?)\}/.exec(text);
  const algorithm = algMatch?.[1] ?? "bcrypt";
  const rows: { username: string; password: string }[] = [];
  for (const line of (algMatch?.[2] ?? "").split("\n")) {
    const m = /^\s*([^ \t#]+)\s+([^ \t#]+)/.exec(line);
    if (m) rows.push({ username: m[1]!, password: encodeBase64 ? Buffer.from(m[2]!).toString("base64") : m[2]! });
  }
  return {
    admin: disabled ? { disabled: true } : { listen: adminListen ?? "127.0.0.1:2019" },
    apps: {
      http: {
        servers: {
          srv0: {
            routes: [{ handle: [{ handler: "authentication", providers: { http_basic: { hash: { algorithm }, accounts: rows } } }] }],
          },
        },
      },
    },
  };
}

async function startAdminStub(initial: unknown) {
  let active = initial;
  let version = 1;
  let mode: "ok" | "reject-412" | "fail-500-clean" | "fail-500-blind" = "ok";
  let getCount = 0;
  let patchCount = 0;
  let lastIfMatch: string | undefined;

  const server = createServer((req, res) => {
    const etag = `"/config/ ${version.toString(16).padStart(8, "0")}"`;
    if (req.method === "GET" && req.url === "/config/") {
      getCount++;
      if (mode === "fail-500-blind" && patchCount > 0) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", ETag: etag });
      res.end(JSON.stringify(active));
      return;
    }
    if (req.method === "PATCH" && req.url === "/config/") {
      patchCount++;
      lastIfMatch = typeof req.headers["if-match"] === "string" ? req.headers["if-match"] : undefined;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        if (mode === "reject-412" || lastIfMatch !== etag) {
          res.writeHead(412);
          res.end();
          return;
        }
        if (mode === "fail-500-clean" || mode === "fail-500-blind") {
          res.writeHead(500);
          res.end();
          return;
        }
        active = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        version++;
        res.writeHead(200);
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    setActive: (next: unknown) => { active = next; version++; },
    setMode: (next: typeof mode) => { mode = next; patchCount = 0; },
    stats: () => ({ getCount, patchCount, lastIfMatch, active }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function fakeCaddyRunner(opts: { nextHash?: string; encodeBase64?: boolean; dockerInspect?: string } = {}): CommandRunner {
  return async (file, args, stdin) => {
    if (file === "docker" && args.includes("inspect")) {
      if (!opts.dockerInspect) throw new Error("unexpected docker inspect");
      return opts.dockerInspect;
    }
    const caddyIdx = file === "caddy" ? 0 : args.indexOf("caddy") + 1;
    const sub = file === "caddy" ? args[0] : args[caddyIdx];
    if (sub === "adapt") {
      return JSON.stringify(adaptFakeCaddyfile(stdin ?? "", opts.encodeBase64));
    }
    if (sub === "hash-password") {
      return (opts.nextHash ?? HASH_RILEY_NEXT) + "\n";
    }
    throw new Error(`unexpected command: ${file} ${args.join(" ")}`);
  };
}

async function makeTempCaddyDir(t: test.TestContext): Promise<string> {
  const raw = await mkdtemp(join(tmpdir(), "ocfp-caddy-test-"));
  await chmod(raw, 0o700);
  const dir = await realpath(raw);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("probeCaddyReset validates a standalone 0600 Caddyfile and surfaces specific rejection reasons", async (t) => {
  const dir = await makeTempCaddyDir(t);
  const file = join(dir, "Caddyfile");
  const stub = await startAdminStub({});
  t.after(() => stub.close());

  const text = caddyfileText(stub.port, [["alex", HASH_ALEX], ["riley", HASH_RILEY]]);
  await writeFile(file, text, { mode: 0o600 });
  stub.setActive(adaptFakeCaddyfile(text, true));

  const ok = await probeCaddyReset({ caddyfile: file }, ["alex", "riley"], fakeCaddyRunner({ encodeBase64: true }));
  assert.equal(ok.ok, true);

  // Missing roster login
  const missing = await probeCaddyReset({ caddyfile: file }, ["alex", "sam"], fakeCaddyRunner({ encodeBase64: true }));
  assert.equal(missing.ok, false);
  assert.match(missing.message, /inline Basic Auth account/);

  // Running config drift
  stub.setActive({ admin: { listen: `127.0.0.1:${stub.port}` }, apps: {} });
  const drift = await probeCaddyReset({ caddyfile: file }, ["alex", "riley"], fakeCaddyRunner({ encodeBase64: true }));
  assert.equal(drift.ok, false);
  assert.match(drift.message, /running configuration differs/);

  // Non-loopback and disabled admin API surface exact messages
  const publicAdmin = caddyfileText(stub.port, [["alex", HASH_ALEX]], "bcrypt", "admin 0.0.0.0:2019");
  await writeFile(file, publicAdmin, { mode: 0o600 });
  const badAdmin = await probeCaddyReset({ caddyfile: file }, ["alex"], fakeCaddyRunner());
  assert.equal(badAdmin.ok, false);
  assert.match(badAdmin.message, /private loopback address/);

  const disabledAdmin = caddyfileText(stub.port, [["alex", HASH_ALEX]], "bcrypt", "admin off");
  await writeFile(file, disabledAdmin, { mode: 0o600 });
  const offAdmin = await probeCaddyReset({ caddyfile: file }, ["alex"], fakeCaddyRunner());
  assert.equal(offAdmin.ok, false);
  assert.match(offAdmin.message, /admin API is disabled/);

  // Unsupported import directive
  await writeFile(file, "import /etc/caddy/other\n" + text, { mode: 0o600 });
  const imported = await probeCaddyReset({ caddyfile: file }, ["alex"], fakeCaddyRunner());
  assert.equal(imported.ok, false);
  assert.match(imported.message, /no imports/);

  // World-readable file and symlink refusals
  await writeFile(file, text, { mode: 0o600 });
  await chmod(file, 0o644);
  const perms = await probeCaddyReset({ caddyfile: file }, ["alex"], fakeCaddyRunner());
  assert.equal(perms.ok, false);
  assert.match(perms.message, /private Caddyfile/);
  await chmod(file, 0o600);

  const link = join(dir, "Caddyfile.link");
  await symlink(file, link);
  const linked = await probeCaddyReset({ caddyfile: link }, ["alex"], fakeCaddyRunner());
  assert.equal(linked.ok, false);
  assert.match(linked.message, /non-symlink/);

  // Docker --watch and single-file bind-mount refusals
  const watchInspect = `${CONTAINER_ID}\n${JSON.stringify([{ Type: "bind", Source: dir, Destination: "/etc/caddy" }])}\n${JSON.stringify(["run", "--config", "/etc/caddy/Caddyfile", "--watch"])}\n`;
  const watched = await probeCaddyReset(
    { caddyfile: file, container: "proxy", containerCaddyfile: "/etc/caddy/Caddyfile" },
    ["alex"],
    fakeCaddyRunner({ dockerInspect: watchInspect }),
  );
  assert.equal(watched.ok, false);
  assert.match(watched.message, /--watch/);

  const singleFileInspect = `${CONTAINER_ID}\n${JSON.stringify([{ Type: "bind", Source: file, Destination: "/etc/caddy/Caddyfile" }])}\n${JSON.stringify(["run", "--config", "/etc/caddy/Caddyfile"])}\n`;
  const singleFile = await probeCaddyReset(
    { caddyfile: file, container: "proxy", containerCaddyfile: "/etc/caddy/Caddyfile" },
    ["alex"],
    fakeCaddyRunner({ dockerInspect: singleFileInspect }),
  );
  assert.equal(singleFile.ok, false);
  assert.match(singleFile.message, /whole config directory/);
});

test("resetCaddyPassword updates only the selected login via conditional PATCH and cleans up the lock", async (t) => {
  const dir = await makeTempCaddyDir(t);
  const file = join(dir, "Caddyfile");
  const stub = await startAdminStub({});
  t.after(() => stub.close());

  const initial = caddyfileText(stub.port, [["alex", HASH_ALEX], ["riley", HASH_RILEY]]);
  await writeFile(file, initial, { mode: 0o600 });
  stub.setActive(adaptFakeCaddyfile(initial));

  const ok = await resetCaddyPassword({ caddyfile: file }, "riley", "synthetic-new-passphrase", fakeCaddyRunner());
  assert.equal(ok, true);

  const after = await readFile(file, "utf8");
  assert.ok(after.includes(`alex ${HASH_ALEX}`));
  assert.ok(after.includes(`riley ${HASH_RILEY_NEXT}`));
  assert.ok(!after.includes(HASH_RILEY));
  assert.equal(stub.stats().patchCount, 1);
  assert.equal(stub.stats().getCount, 2);
  await assert.rejects(stat(file + ".oc-family-pack-lock"), { code: "ENOENT" });
});

test("resetCaddyPassword rejects whitespace, hash-cost downgrades, and 412 preconditions without touching disk", async (t) => {
  const dir = await makeTempCaddyDir(t);
  const file = join(dir, "Caddyfile");
  const stub = await startAdminStub({});
  t.after(() => stub.close());

  const initial = caddyfileText(stub.port, [["alex", HASH_ALEX], ["riley", HASH_RILEY]]);
  await writeFile(file, initial, { mode: 0o600 });
  stub.setActive(adaptFakeCaddyfile(initial));

  // Surrounding whitespace rejected before touching Caddy or disk
  assert.equal(await resetCaddyPassword({ caddyfile: file }, "riley", " synthetic-passphrase", fakeCaddyRunner()), false);
  assert.equal(stub.stats().patchCount, 0);

  // Bcrypt cost downgrade refused
  assert.equal(await resetCaddyPassword({ caddyfile: file }, "riley", "synthetic-new-passphrase", fakeCaddyRunner({ nextHash: HASH_RILEY_WEAK })), false);
  assert.equal(stub.stats().patchCount, 0);

  // 412 conditional rejection leaves file untouched and cleans lock
  stub.setMode("reject-412");
  assert.equal(await resetCaddyPassword({ caddyfile: file }, "riley", "synthetic-new-passphrase", fakeCaddyRunner()), false);
  assert.equal(await readFile(file, "utf8"), initial);
  await assert.rejects(stat(file + ".oc-family-pack-lock"), { code: "ENOENT" });

  // Argon2id cost downgrade refused
  const argonText = caddyfileText(stub.port, [["riley", ARGON_RILEY]], "argon2id");
  await writeFile(file, argonText, { mode: 0o600 });
  stub.setMode("ok");
  stub.setActive(adaptFakeCaddyfile(argonText));
  assert.equal(await resetCaddyPassword({ caddyfile: file }, "riley", "synthetic-new-passphrase", fakeCaddyRunner({ nextHash: ARGON_WEAK })), false);
  assert.equal(await readFile(file, "utf8"), argonText);
});

test("resetCaddyPassword cleans up lock on clean 500 failure but retains recovery when outcome is uncertain", async (t) => {
  const dir = await makeTempCaddyDir(t);
  const file = join(dir, "Caddyfile");
  const stub = await startAdminStub({});
  t.after(() => stub.close());

  const initial = caddyfileText(stub.port, [["riley", HASH_RILEY]]);
  await writeFile(file, initial, { mode: 0o600 });
  stub.setActive(adaptFakeCaddyfile(initial));

  // 500 where GET confirms Caddy stayed on the original config -> lock cleaned up (no lockout)
  stub.setMode("fail-500-clean");
  assert.equal(await resetCaddyPassword({ caddyfile: file }, "riley", "synthetic-new-passphrase", fakeCaddyRunner()), false);
  assert.equal(await readFile(file, "utf8"), initial);
  await assert.rejects(stat(file + ".oc-family-pack-lock"), { code: "ENOENT" });

  // 500 where post-PATCH GET is unreachable -> outcome uncertain, recovery candidate retained
  stub.setMode("fail-500-blind");
  assert.equal(await resetCaddyPassword({ caddyfile: file }, "riley", "synthetic-new-passphrase", fakeCaddyRunner()), false);
  assert.equal(await readFile(file, "utf8"), initial);
  const staged = await readFile(join(file + ".oc-family-pack-lock", "candidate"), "utf8");
  assert.ok(staged.includes(`riley ${HASH_RILEY_NEXT}`));
});
