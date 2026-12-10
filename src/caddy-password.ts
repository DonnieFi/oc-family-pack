import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { request } from "node:http";
import { access, lstat, mkdir, open, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, posix, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { CaddyResetOptions } from "./types.ts";

export type { CaddyResetOptions };
export type CommandRunner = (file: string, args: string[], stdin?: string) => Promise<string>;
type ObjectValue = Record<string, unknown>;
type Algorithm = "bcrypt" | "argon2id";
class CaddyError extends Error {}

const MAX_CONFIG = 512 * 1024;
const BCRYPT = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
const ARGON = /^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/;
const USER = /^[a-z0-9][a-z0-9._@+%-]{0,199}$/i;
const CONTAINER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const UNSUPPORTED = "Use a standalone Caddyfile with inline Basic Auth accounts (no imports).";
const DOCKER_MOUNT = "Bind-mount the whole config directory at the same container path, not a single Caddyfile. No Docker permissions will be granted by Family Pack.";
const NO_WATCH = "Disable Caddy's --watch flag and any automation that reloads this Caddyfile when it changes before enabling resets.";

function record(v: unknown): ObjectValue | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? v as ObjectValue : undefined;
}

export function parseCaddyResetOptions(v: unknown): CaddyResetOptions | undefined {
  const raw = record(v);
  if (!raw || Object.keys(raw).some((key) => !["caddyfile", "container", "containerCaddyfile"].includes(key))) return;
  const { caddyfile, container, containerCaddyfile } = raw;
  if (typeof caddyfile !== "string" || caddyfile.length > 1024 || !isAbsolute(caddyfile) || /[\u0000-\u001f\u007f]/u.test(caddyfile)) return;
  if (container === undefined && containerCaddyfile === undefined) return { caddyfile: resolve(caddyfile) };
  if (typeof container !== "string" || !CONTAINER.test(container) || typeof containerCaddyfile !== "string" ||
      containerCaddyfile.length > 1024 || !posix.isAbsolute(containerCaddyfile) || /[\u0000-\u001f\u007f]/u.test(containerCaddyfile)) return;
  return { caddyfile: resolve(caddyfile), container, containerCaddyfile: posix.normalize(containerCaddyfile) };
}

/** No shell, sensitive argv, inherited stdin, or command output in user-visible errors. */
function command(file: string, args: string[], stdin?: string): Promise<string> {
  return new Promise((done, fail) => {
    const { HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_RUNTIME_DIR } = process.env;
    const child = spawn(file, args, {
      env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_RUNTIME_DIR },
      stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "ignore"],
      timeout: 9_000, killSignal: "SIGKILL", windowsHide: true,
    });
    let bytes = 0;
    const chunks: Buffer[] = [];
    let inputError = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_CONFIG * 4) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.once("error", fail);
    child.once("close", (code) => {
      if (code === 0 && !inputError && bytes <= MAX_CONFIG * 4) done(Buffer.concat(chunks).toString("utf8"));
      else fail(new Error("Caddy command not confirmed"));
    });
    child.stdin?.once("error", () => { inputError = true; });
    child.stdin?.end(stdin);
  });
}

function docker(args: string[], run: CommandRunner, input?: string): Promise<string> {
  return run("docker", ["--host", "unix:///var/run/docker.sock", ...args], input);
}

function caddy(config: CaddyResetOptions, args: string[], run: CommandRunner, input?: string): Promise<string> {
  return "container" in config
    ? docker(["exec", ...(input === undefined ? [] : ["-i"]), config.container, "caddy", ...args], run, input)
    : run("caddy", args, input);
}

async function pinCaddy(config: CaddyResetOptions, run: CommandRunner): Promise<CaddyResetOptions> {
  if (!("container" in config)) return config;
  const info = await docker(["inspect", "--type", "container", "--format", "{{.Id}}\n{{json .Mounts}}\n{{json .Args}}", config.container], run);
  const match = /^([a-f0-9]{64})\r?\n([^\r\n]*)\r?\n([^\r\n]*)$/.exec(info.trim());
  if (!match) throw new CaddyError("Cannot verify the Docker Caddy config mount. " + DOCKER_MOUNT);
  const mounts: unknown = JSON.parse(match[2]!);
  const args: unknown = JSON.parse(match[3]!);
  if (!Array.isArray(args)) throw new CaddyError("Cannot verify the Docker Caddy config mount. " + DOCKER_MOUNT);
  if (args.some(arg => typeof arg === "string" && /(?:^|\s)--watch(?:$|\s|=(?!false(?:$|\s)))/.test(arg))) throw new CaddyError(NO_WATCH);
  const target = config.containerCaddyfile;
  if (!Array.isArray(mounts)) throw new CaddyError("Cannot verify the Docker Caddy config mount. " + DOCKER_MOUNT);
  const nearest = mounts.map(record).filter((m): m is ObjectValue => !!m && typeof m.Destination === "string" &&
    (target === m.Destination || target.startsWith((m.Destination === "/" ? "" : m.Destination) + "/")))
    .sort((a, b) => String(b.Destination).length - String(a.Destination).length)[0];
  if (!nearest || nearest.Type !== "bind" || typeof nearest.Source !== "string" || target === nearest.Destination) {
    throw new CaddyError("Cannot verify the Docker Caddy config mount. " + DOCKER_MOUNT);
  }
  const root = await realpath(nearest.Source);
  const expected = resolve(root, posix.relative(String(nearest.Destination), target));
  if (expected !== config.caddyfile) throw new CaddyError("Cannot verify the Docker Caddy config mount. " + DOCKER_MOUNT);
  return { ...config, container: match[1]! };
}

const CONFIG_API = "/config/";
const ETAG = /^"\/config\/ [a-f0-9]+"$/i;
type Admin = { hostname: "127.0.0.1" | "::1"; port: number };
type AdminResponse = { status: number; etag?: string; body: string };

function adminEndpoint(adapted: unknown): Admin {
  const admin = record(record(adapted)?.admin);
  if (admin?.disabled === true) throw new CaddyError("The Caddy admin API is disabled.");
  const listen = admin?.listen ?? "127.0.0.1:2019";
  const match = typeof listen === "string" ? /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/.exec(listen) : undefined;
  const port = Number(match?.[2]);
  if (!match || !Number.isInteger(port) || port < 1 || port > 65535) throw new CaddyError("The Caddy admin API must use a private loopback address.");
  return { hostname: match[1] === "[::1]" ? "::1" : "127.0.0.1", port };
}

async function adminRequest(
  config: CaddyResetOptions,
  endpoint: Admin,
  run: CommandRunner,
  update?: { etag: string; json: string },
): Promise<AdminResponse> {
  if ("container" in config) {
    const { hostname, port } = endpoint;
    const host = hostname === "::1" ? "[::1]" : hostname;
    const raw = await docker(["exec", ...(update ? ["-i"] : []), config.container, "curl", "-q", "--silent", "--include", "--http1.1", "--noproxy", "*", "--proto", "=http", "--max-time", "8",
      ...(update ? ["--request", "PATCH", "--header", "Expect:", "--header", "Content-Type: application/json", "--header", "If-Match: " + update.etag, "--data-binary", "@-"] : []),
      "http://" + host + ":" + port + CONFIG_API], run, update?.json);
    const end = raw.indexOf("\r\n\r\n");
    const header = raw.slice(0, end);
    const status = Number(/^HTTP\/1\.[01] (\d{3}) /m.exec(header)?.[1]);
    const etag = /^etag:[ \t]*([^\r\n]+)/im.exec(header)?.[1]?.trim();
    if (end === -1 || !Number.isInteger(status)) throw new Error("Caddy admin response not confirmed.");
    return { status, body: raw.slice(end + 4), ...(etag ? { etag } : {}) };
  }
  return new Promise((done, fail) => {
    const req = request({ ...endpoint, path: CONFIG_API, method: update ? "PATCH" : "GET", agent: false,
      ...(update ? { headers: { "Content-Type": "application/json", "If-Match": update.etag, "Content-Length": Buffer.byteLength(update.json) } } : {}) }, response => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_CONFIG * 4) response.destroy(new Error("Caddy admin response too large."));
        else chunks.push(chunk);
      });
      response.once("error", fail);
      response.once("end", () => done({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"),
        ...(response.headers.etag ? { etag: response.headers.etag } : {}) }));
    });
    req.setTimeout(8_000, () => req.destroy(new Error("Caddy admin response not confirmed.")));
    req.once("error", fail);
    req.end(update?.json);
  });
}

async function activeConfig(config: CaddyResetOptions, endpoint: Admin, run: CommandRunner): Promise<{ value: unknown; etag: string }> {
  const { status, body, etag } = await adminRequest(config, endpoint, run);
  if (status !== 200 || !etag || !ETAG.test(etag)) throw new Error("Caddy active configuration unavailable.");
  return { value: JSON.parse(body) as unknown, etag };
}

async function snapshot(path: string) {
  if (process.platform === "win32" || await realpath(path) !== normalize(path)) {
    throw new CaddyError("Use a regular non-symlink Caddyfile on a Unix host.");
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > MAX_CONFIG ||
        stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new CaddyError("Use a private Caddyfile owned by the Gateway user.");
    }
    const parent = await lstat(dirname(path));
    if (!parent.isDirectory() || parent.uid !== stat.uid || (parent.mode & 0o022) !== 0 || (parent.mode & 0o300) !== 0o300) {
      throw new CaddyError("Use a writable, operator-owned Caddy config directory.");
    }
    await access(dirname(path), constants.W_OK | constants.X_OK);
    const text = await file.readFile("utf8");
    if (Buffer.byteLength(text) > MAX_CONFIG || text.includes("\u0000") || text.includes("\ufffd") || /(?:^|\s)import(?:\s|$)/m.test(text) || text.includes("{$")) {
      throw new CaddyError(UNSUPPORTED);
    }
    return { text, stat };
  } finally { await file.close(); }
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>;

async function stage(lock: string, original: Snapshot, text: string): Promise<string> {
  const tmp = join(lock, "candidate");
  const output = await open(tmp, "wx", 0o600);
  try {
    try {
      await output.writeFile(text);
      if ((await output.stat()).gid !== original.stat.gid) await output.chown(original.stat.uid, original.stat.gid);
      await output.chmod(original.stat.mode & 0o777);
      await output.sync();
    } finally { await output.close(); }
    return tmp;
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  return a.stat.ino === b.stat.ino && a.stat.dev === b.stat.dev && a.stat.uid === b.stat.uid &&
    a.stat.gid === b.stat.gid && a.stat.mode === b.stat.mode && a.text === b.text;
}

const ADAPT = ["adapt", "--config", "-", "--adapter", "caddyfile"];

function accounts(value: unknown): { row: ObjectValue; algorithm: Algorithm }[] {
  if (Array.isArray(value)) return value.flatMap(accounts);
  const obj = record(value);
  if (!obj) return [];
  if (obj.handler !== "authentication") return Object.values(obj).flatMap(accounts);
  const provider = record(record(obj.providers)?.http_basic);
  const algorithm = record(provider?.hash)?.algorithm;
  const rows = provider?.accounts;
  if (!Array.isArray(rows) || (algorithm !== "bcrypt" && algorithm !== "argon2id")) return [];
  return rows.flatMap(row => record(row) ? [{ row: row as ObjectValue, algorithm }] : []);
}

function target(value: unknown, login: string) {
  const matches = accounts(value).filter(({ row }) => typeof row.username === "string" && row.username.toLowerCase() === login.toLowerCase());
  const match = matches.length === 1 ? matches[0] : undefined;
  return match?.row.username === login && typeof match.row.password === "string" ? match : undefined;
}

function matchText(text: string, login: string, account: NonNullable<ReturnType<typeof target>>) {
  let offset = 0;
  const matches: { offset: number; hash: string; encoded: boolean }[] = [];
  for (const line of text.split("\n")) {
    const token = /^([ \t]*)([^ \t\r\n]+)([ \t]+)([^ \t\r\n#]+)[ \t]*(?:#[^\r\n]*)?\r?$/.exec(line);
    if (token?.[2] === login && token[4] && (account.algorithm === "bcrypt" ? BCRYPT : ARGON).test(token[4])) {
      const hash = token[4];
      const encoded = account.row.password === Buffer.from(hash).toString("base64");
      if (account.row.password === hash || encoded) matches.push({ offset: offset + token[1]!.length + login.length + token[3]!.length, hash, encoded });
    }
    offset += line.length + 1;
  }
  return matches.length === 1 ? matches[0] : undefined;
}

// Some Caddy releases trim passwords read from stdin, so reject surrounding whitespace uniformly.
export function validProxyPassword(value: string): boolean {
  return Array.from(value).length >= 12 && Buffer.byteLength(value, "utf8") <= 72 &&
    value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);
}

export async function probeCaddyReset(
  options: CaddyResetOptions,
  logins: readonly string[],
  run: CommandRunner = command,
): Promise<{ ok: boolean; message: string }> {
  let config: CaddyResetOptions;
  try {
    config = await pinCaddy(options, run);
  } catch (error) {
    if (error instanceof CaddyError) return { ok: false, message: error.message };
    return { ok: false, message: "Cannot verify the Docker Caddy config mount. " + DOCKER_MOUNT };
  }
  let adapted: unknown;
  try {
    const existing = await snapshot(config.caddyfile);
    adapted = JSON.parse(await caddy(config, ADAPT, run, existing.text));
    if (logins.length === 0 || logins.some(login => {
      const account = USER.test(login) ? target(adapted, login) : undefined;
      return !account || !matchText(existing.text, login, account);
    })) return { ok: false, message: "Every named roster login must have one supported, inline Basic Auth account in this Caddyfile." };
  } catch (error) {
    if (error instanceof CaddyError) return { ok: false, message: error.message };
    return { ok: false, message: "Cannot adapt this Caddyfile. Check Caddy availability, config ownership and directory write permissions. " + UNSUPPORTED };
  }
  try {
    if (!isDeepStrictEqual(adapted, (await activeConfig(config, adminEndpoint(adapted), run)).value)) {
      return { ok: false, message: "Caddy's running configuration differs from its file. Reconcile them before enabling Family Pack resets." };
    }
  } catch (error) {
    if (error instanceof CaddyError) return { ok: false, message: error.message };
    return { ok: false, message: "Cannot verify the private Caddy admin endpoint. Docker Caddy also needs curl inside the container. No settings changed." };
  }
  return { ok: true, message: "The Caddyfile matches the active proxy config. No proxy or Gateway settings were changed. " + NO_WATCH };
}

/** Only the saved, exact account is changed. Never invoke sudo or grant proxy access. */
export async function resetCaddyPassword(
  options: CaddyResetOptions,
  login: string,
  password: string,
  run: CommandRunner = command,
): Promise<boolean> {
  if (!USER.test(login) || !validProxyPassword(password)) return false;
  const path = options.caddyfile;
  const lock = path + ".oc-family-pack-lock";
  let locked = false;
  let staged: string | undefined;
  let retainRecovery = false;
  try {
    const config = await pinCaddy(options, run);
    await mkdir(lock, { mode: 0o700 });
    locked = true;
    const original = await snapshot(path);
    const before: unknown = JSON.parse(await caddy(config, ADAPT, run, original.text));
    const endpoint = adminEndpoint(before);
    const active = await activeConfig(config, endpoint, run);
    if (!isDeepStrictEqual(before, active.value)) return false;
    const account = target(before, login);
    const match = account && matchText(original.text, login, account);
    if (!account || !match) return false;
    const hash = (await caddy(config, ["hash-password", "--algorithm", account.algorithm], run, password + "\n")).trim();
    if (!(account.algorithm === "bcrypt" ? BCRYPT : ARGON).test(hash) || hash === match.hash) return false;
    // Do not silently downgrade existing hashing parameters.
    if (account.algorithm === "bcrypt" && Number(hash.slice(4, 6)) < Number(match.hash.slice(4, 6))) return false;
    if (account.algorithm === "argon2id") {
      const oldCost = match.hash.split("$")[3]!.match(/\d+/g)!.map(Number);
      const nextCost = hash.split("$")[3]!.match(/\d+/g)!.map(Number);
      if (oldCost.some((cost, index) => cost > nextCost[index]!)) return false;
    }
    const next = original.text.slice(0, match.offset) + hash + original.text.slice(match.offset + match.hash.length);
    account.row.password = match.encoded ? Buffer.from(hash).toString("base64") : hash;
    const after: unknown = JSON.parse(await caddy(config, ADAPT, run, next));
    if (!isDeepStrictEqual(before, after)) return false;
    staged = await stage(lock, original, next);
    if (!sameSnapshot(original, await snapshot(path))) return false;
    // Activate conditionally before replacing the Caddyfile. Retain the lock and
    // staged candidate only when Caddy changed or its post-update state is uncertain.
    retainRecovery = true;
    const reply = await adminRequest(config, endpoint, run, { etag: active.etag, json: JSON.stringify(after) }).catch(() => undefined);
    if (reply && reply.status >= 400 && reply.status < 500) {
      retainRecovery = false;
      return false;
    }
    const current = await activeConfig(config, endpoint, run).catch(() => undefined);
    if (current && isDeepStrictEqual(current.value, active.value)) {
      retainRecovery = false;
      return false;
    }
    if (!current || !isDeepStrictEqual(current.value, after) || !sameSnapshot(original, await snapshot(path))) return false;
    await rename(staged, path);
    staged = undefined;
    retainRecovery = false;
    return true;
  } catch {
    return false;
  } finally {
    if (staged && !retainRecovery) await unlink(staged).catch(() => undefined);
    if (locked && !retainRecovery) await rmdir(lock).catch(() => undefined);
  }
}
