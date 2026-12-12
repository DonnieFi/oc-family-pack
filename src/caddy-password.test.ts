import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { probeCaddyReset, resetCaddyPassword } from "./caddy-password.ts";
import { validCaddyPassword, validProxyPassword } from "./directory-contract.ts";

test("password validation counts Unicode characters and UTF-8 bytes", () => {
  assert.equal(validCaddyPassword("🦞".repeat(18)), true);
  assert.equal(validCaddyPassword("🦞".repeat(19)), false);
  assert.equal(validCaddyPassword("🦞".repeat(11)), false);
  const padded = " " + "a".repeat(12);
  assert.equal(validProxyPassword(padded), true);
  assert.equal(validCaddyPassword(padded), false);
});

test("Caddy preflight, conditional activation and recovery use only the intended account", { skip: process.platform === "win32" }, async t => {
  const root = mkdtempSync(join(tmpdir(), "family-proxy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const caddyfile = join(root, "Caddyfile");
  const lock = caddyfile + ".oc-family-pack-lock";
  const hash = (letter: string) => "$2b$12$" + letter.repeat(53);
  const text = (letter: string) => `alex ${hash(letter)}\nsam ${hash("s")}\n`;
  writeFileSync(caddyfile, text("a"), { mode: 0o600 });
  const etag = '"/config/ abc"';
  let active = "", status = 412, patches = 0;
  const server = createServer(async (req, res) => {
    if (req.method === "PATCH") {
      patches++;
      assert.equal(req.headers["if-match"], etag);
      let data = "";
      for await (const chunk of req) data += chunk;
      if (status === 200) active = data;
      res.writeHead(status).end();
    } else res.writeHead(200, { etag }).end(active);
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const adapt = (input: string) => JSON.stringify({ admin: { listen: "127.0.0.1:" + address.port },
    handler: "authentication", providers: { http_basic: { hash: { algorithm: "bcrypt" },
      accounts: input.trim().split("\n").map(line => { const [username, password] = line.split(" "); return { username, password }; }) } } });
  t.mock.method(childProcess, "spawn", (file: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    let input = "";
    child.stdin.on("data", chunk => { input += chunk; });
    child.stdin.on("end", () => {
      const singleMount = "a".repeat(64) + '\n[{"Type":"bind","Destination":"/etc/Caddyfile"}]\n[]';
      child.stdout.end(file === "docker" ? singleMount : args[0] === "adapt" ? adapt(input) : hash("b"));
      child.emit("close", 0);
    });
    return child;
  });
  const probe = () => probeCaddyReset({ caddyfile }, ["alex"]);
  const reset = () => resetCaddyPassword({ caddyfile }, "alex", "x".repeat(16));
  assert.equal((await probeCaddyReset({ caddyfile, container: "demo", containerCaddyfile: "/etc/Caddyfile" }, ["alex"])).ok, false);
  active = adapt(text("z"));
  assert.equal((await probe()).ok, false);
  assert.equal(await reset(), false);
  active = adapt(text("a"));
  assert.equal((await probe()).ok, true);
  assert.equal(patches, 0);
  assert.equal(await reset(), false);
  assert.equal(existsSync(lock), false);
  assert.equal(readFileSync(caddyfile, "utf8"), text("a"));
  status = 200;
  assert.equal(await reset(), true);
  assert.equal(readFileSync(caddyfile, "utf8"), text("b"));
  assert.equal(active, adapt(text("b")));
  status = 500;
  writeFileSync(caddyfile, text("a"));
  active = adapt(text("a"));
  assert.equal(await reset(), false);
  assert.equal(readFileSync(join(lock, "original"), "utf8"), text("a"));
  assert.equal(readFileSync(join(lock, "candidate"), "utf8"), text("b"));
  assert.equal(patches, 3);
});
