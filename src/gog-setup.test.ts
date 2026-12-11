import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnoseGog, formatGogSetup, gogAccount, grantFromAuthList, READONLY_GRANT, registerFamilyCli, type RunGog } from "./gog-setup.ts";
import { grantHolder } from "./grant.ts";

function scripted(steps: Record<string, { stdout?: string; stderr?: string; code?: string | number }>): RunGog {
  return async (_file, args) => {
    const key = args.join(" ");
    const step = steps[key];
    if (!step) throw new Error(`unexpected gog ${key}`);
    if (step.code !== undefined) {
      const error = new Error("gog failed") as Error & { code?: string | number; stderr?: string; stdout?: string };
      error.code = step.code;
      error.stderr = step.stderr ?? "";
      error.stdout = step.stdout ?? "";
      throw error;
    }
    return { stdout: step.stdout ?? "" };
  };
}

const doctorOk = JSON.stringify({
  checks: [
    { name: "keyring.backend", status: "ok" },
    { name: "tokens", status: "ok" },
  ],
});
const doctorKeyring = JSON.stringify({
  checks: [{ name: "keyring.password", status: "error", detail: "/home/someone/.local/share/gogcli/keyring" }],
});
const clients = JSON.stringify({ clients: [{ client: "default" }] });
const noClients = JSON.stringify({ clients: [] });
const calendarAccount = JSON.stringify({
  accounts: [{ email: "person@example.com", services: ["calendar"], scopes: ["https://www.googleapis.com/auth/calendar", "openid"] }],
});
const readonlyAccount = JSON.stringify({
  accounts: [{
    email: "person@example.com",
    services: ["calendar"],
    scopes: ["https://www.googleapis.com/auth/calendar.readonly", "openid"],
  }],
});
const noAccounts = JSON.stringify({ accounts: [] });

test("a missing gog binary is the install command and nothing else is run", async () => {
  const calls: string[][] = [];
  const plan = await diagnoseGog(async (file, args) => {
    calls.push([file, ...args]);
    const error = new Error("spawn") as Error & { code: string };
    error.code = "ENOENT";
    throw error;
  }, { gogPath: "gog" });
  assert.equal(plan.status, "missing");
  assert.equal(plan.command, "brew install openclaw/tap/gogcli");
  assert.deepEqual(calls, [["gog", "auth", "doctor", "--json", "--no-input"]]);
  assert.equal(formatGogSetup(plan).includes(plan.command), true);
});

test("no OAuth client prints credentials set on a headless host and setup on a desktop", async () => {
  const headless = await diagnoseGog(scripted({
    "auth doctor --json --no-input": { stdout: doctorOk },
    "auth credentials list --json --no-input": { stdout: noClients },
  }));
  const desktop = await diagnoseGog(
    scripted({
      "auth doctor --json --no-input": { stdout: doctorOk },
      "auth credentials list --json --no-input": { code: 1, stderr: "No OAuth client credentials stored" },
    }),
    { headless: false },
  );
  assert.equal(headless.command, "gog auth credentials set client_secret.json");
  assert.equal(desktop.command, "gog auth setup");
  assert.equal(headless.command.includes("--readonly"), false);
});

test("a keyring error is reported without copying doctor paths", async () => {
  const plan = await diagnoseGog(scripted({ "auth doctor --json --no-input": { stdout: doctorKeyring } }));
  const text = formatGogSetup(plan);
  assert.equal(plan.status, "keyring");
  assert.equal(plan.command, "gog auth keyring file");
  assert.equal(text.includes("/home/"), false);
  assert.equal(text.includes("GOG_KEYRING_PASSWORD"), true);
});

test("no stored account authorizes calendar without --readonly, and a headless host uses --remote", async () => {
  const run = scripted({
    "auth doctor --json --no-input": { stdout: doctorOk },
    "auth credentials list --json --no-input": { stdout: clients },
    "auth list --json --no-input": { stdout: noAccounts },
  });
  const headless = await diagnoseGog(run, { email: "person@example.com" });
  const desktop = await diagnoseGog(run, { email: "person@example.com", headless: false });
  const exchange = await diagnoseGog(run, {
    email: "person@example.com",
    authUrl: "http://127.0.0.1:8080/oauth2/callback?code=abc&state=xyz",
  });
  const rejected = await diagnoseGog(run, { email: "person@example.com", authUrl: "http://evil.example/';touch /tmp/x" });
  assert.equal(headless.command, "gog auth add person@example.com --services calendar --remote --step 1");
  assert.equal(headless.message.includes("gog auth add person@example.com --services calendar --remote --step 2 --auth-url 'PASTE_REDIRECT_URL'"), true);
  assert.equal(desktop.command, "gog auth add person@example.com --services calendar");
  assert.equal(exchange.command, "gog auth add person@example.com --services calendar --remote --step 2 --auth-url 'http://127.0.0.1:8080/oauth2/callback?code=abc&state=xyz'");
  assert.equal(rejected.command.includes("--step 1"), true);
  assert.equal(rejected.message.includes("touch"), false);
  assert.equal(headless.command.includes("--readonly"), false);
  assert.equal(exchange.command.includes("--readonly"), false);
  assert.equal(gogAccount("-inject@example.com"), "you@example.com");
  assert.equal(gogAccount("not an email"), "you@example.com");
  assert.equal(gogAccount("a;curl http://x@b"), "you@example.com");
});

test("a read-only grant asks for calendar consent again", async () => {
  const calls: string[] = [];
  const plan = await diagnoseGog(async (_file, args) => {
    const key = args.join(" ");
    calls.push(key);
    if (key === "auth doctor --json --no-input") return { stdout: doctorOk };
    if (key === "auth credentials list --json --no-input") return { stdout: clients };
    if (key === "auth list --json --no-input") return { stdout: readonlyAccount };
    throw new Error(`unexpected gog ${key}`);
  });
  assert.equal(plan.status, "readonly");
  assert.equal(plan.command, "gog auth add you@example.com --services calendar --remote --step 1 --force-consent");
  assert.equal(plan.message.includes("--step 2 --auth-url 'PASTE_REDIRECT_URL' --force-consent"), true);
  assert.equal(plan.command.includes("--readonly"), false);
  assert.equal(calls.includes("calendar calendars --json --no-input"), false);
});

test("a usable calendar account ends at the calendar list", async () => {
  const calls: string[] = [];
  const plan = await diagnoseGog(async (_file, args) => {
    calls.push(args.join(" "));
    if (args[0] === "auth" && args[1] === "doctor") return { stdout: doctorOk };
    if (args[1] === "credentials") return { stdout: clients };
    if (args[1] === "list") return { stdout: calendarAccount };
    if (args[0] === "calendar") return { stdout: JSON.stringify({ calendars: [{ id: "hidden@example.com" }] }) };
    throw new Error(args.join(" "));
  });
  assert.equal(plan.status, "ready");
  assert.equal(plan.command, "gog calendar calendars --json --no-input");
  assert.equal(formatGogSetup(plan).includes("hidden@example.com"), false);
  assert.deepEqual(calls.at(-1), "calendar calendars --json --no-input");
});

type Action = (...args: any[]) => void | Promise<void>;

function fakeProgram(): { program: { command: (name: string) => any }; actions: Map<string, Action> } {
  const actions = new Map<string, Action>();
  const node = (name: string): any => {
    const self: any = {
      description: () => self,
      argument: () => self,
      option: () => self,
      command: (child: string) => node(child),
      action: (fn: Action) => {
        actions.set(name, fn);
        return self;
      },
    };
    return self;
  };
  return { program: { command: (name: string) => node(name) }, actions };
}

test("openclaw family gog prints the plan and sets a failing exit until gog is ready", async () => {
  const lines: string[] = [];
  const { program, actions } = fakeProgram();
  registerFamilyCli(program, {
    run: async () => {
      const error = new Error("missing") as Error & { code: string };
      error.code = "ENOENT";
      throw error;
    },
    write: (text) => lines.push(text),
  });
  const action = actions.get("gog");
  assert.ok(action);
  const previous = process.exitCode;
  await action({});
  assert.equal(process.exitCode, 1);
  process.exitCode = previous;
  assert.equal(lines[0]?.split("\n").at(-1), "Next: brew install openclaw/tap/gogcli");
});

test("openclaw family access reports from the host config and prints a mode's setup", async () => {
  const lines: string[] = [];
  const { program, actions } = fakeProgram();
  const gateway = { port: 18790, auth: { mode: "token", token: "SENTINEL" } };
  registerFamilyCli(program, { run: async () => ({ stdout: "" }), gateway, write: (text) => lines.push(text) });
  const action = actions.get("access");
  assert.ok(action);
  const previous = process.exitCode;
  await action(undefined, [], {});
  assert.equal(process.exitCode, 1);
  assert.match(lines[0] ?? "", /^This Gateway is in solo mode\. 1 step left:/);
  await action("lan", ["sam"], { parent: ["alex"], kid: ["riley"] });
  assert.equal(process.exitCode, 0);
  assert.match(lines[1] ?? "", /reverse_proxy 127\.0\.0\.1:18790/);
  assert.match(lines[1] ?? "", /"profileId":"PROFILE_sam","role":"guest"/);
  await action("lan", [], { parent: ["Alex Smith"] });
  assert.equal(process.exitCode, 1);
  process.exitCode = previous;
  assert.equal(lines.join("\n").includes("SENTINEL"), false);
});

test("openclaw family setup reads the host config, runs the gog checks, and fails until everything is done", async () => {
  const lines: string[] = [];
  const calls: string[] = [];
  const { program, actions } = fakeProgram();
  const host = {
    gateway: { bind: "loopback", controlUi: { experimental: { customPlugins: true } } },
    plugins: { entries: { "oc-family-pack": { config: { members: [{ id: "alex", profileId: "alex", displayName: "Alex", role: "parent" }] } } } },
  };
  registerFamilyCli(program, {
    run: async (_file, args) => {
      calls.push(args.join(" "));
      const error = new Error("missing") as Error & { code: string };
      error.code = "ENOENT";
      throw error;
    },
    host,
    hostZone: "America/Halifax",
    write: (text) => lines.push(text),
  });
  const action = actions.get("setup");
  assert.ok(action);
  const previous = process.exitCode;
  await action({ kid: ["riley"] });
  assert.equal(process.exitCode, 1);
  process.exitCode = previous;
  assert.deepEqual(calls, ["auth doctor --json --no-input"]);
  assert.match(lines[0] ?? "", /"profileId": "riley"/);
  assert.match(lines[0] ?? "", /^Access mode: Done\nTimezone: To do\nLocation: To do\nMembers: Done\nCalendars: To do$/m);
});

test("an account with services but no scopes: calendar is unknown, anything else can't write to Calendar", () => {
  const list = (services: string[]) => JSON.stringify({ accounts: [{ email: "person@example.com", services, scopes: [] }] });
  assert.equal(grantFromAuthList(list(["calendar"])), "unknown");
  assert.equal(grantFromAuthList(list(["calendar", "gmail"])), "unknown");
  assert.equal(grantFromAuthList(list(["gmail"])), "read-only");
  assert.equal(grantFromAuthList(JSON.stringify({ accounts: [{ email: "person@example.com", services: ["calendar"] }] })), "unknown");
  assert.equal(grantFromAuthList(list([])), "unknown");
});

test("stderr that says only ACCESS_TOKEN_SCOPE is the read-only grant error", () => {
  assert.equal(READONLY_GRANT.test("ACCESS_TOKEN_SCOPE"), true);
  assert.equal(READONLY_GRANT.test("reason: ACCESS_TOKEN_SCOPE"), true);
  const grant = grantHolder("read-write");
  grant.noteWriteFailure(Object.assign(new Error("Command failed"), { stderr: "ACCESS_TOKEN_SCOPE" }));
  assert.equal(grant.get(), "read-only");
});

test("family setup --guide remembers answers and does not report success after cancel", async () => {
  const lines: string[] = [];
  const saved: string[] = [];
  const { program, actions } = fakeProgram();
  const host = {
    plugins: { entries: { "oc-family-pack": { config: { timezone: "America/Halifax", members: [{ id: "alex", profileId: "alex", name: "Alex", role: "parent", email: "alex@example.com" }] } } } },
  };
  registerFamilyCli(program, {
    run: async () => {
      const error = new Error("missing") as Error & { code: string };
      error.code = "ENOENT";
      throw error;
    },
    host,
    hostZone: "America/Halifax",
    write: (text) => lines.push(text),
    guideState: {
      load: async () => undefined,
      save: async (checkpoint) => {
        saved.push(JSON.stringify(checkpoint));
      },
    },
  });
  const action = actions.get("setup");
  assert.ok(action);
  const previous = process.exitCode;
  await action({ guide: true, noninteractive: true });
  assert.equal(lines[0]?.includes("Timezone: Done"), true);
  assert.equal(saved.length, 0);
  await action({ guide: true, answer: ["cancel"] });
  assert.equal(process.exitCode, 1);
  assert.equal(lines[1], "Setup was cancelled. Nothing was changed.");
  assert.equal(lines[1]?.includes("complete"), false);
  assert.equal(saved[0]?.includes("example.com"), false);
  await action({ guide: true, dryRun: true, answer: ["no", "skip", "no", "skip", "skip", "skip", "skip", "skip"] });
  assert.match(lines[2] ?? "", /Dry run\. Nothing was applied\./);
  process.exitCode = previous;
});

test("LAN access detects a proxy without assuming it is configured; installation needs confirmation", async () => {
  const lines: string[] = [];
  const calls: string[] = [];
  const { program, actions } = fakeProgram();
  registerFamilyCli(program, {
    run: async () => ({ stdout: "" }),
    proxyPlatform: "win32",
    proxyRun: async (file, args) => { calls.push(`${file} ${args.join(" ")}`); if (file === "winget.exe") return { stdout: "installed" }; throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
    write: (line) => lines.push(line),
  });
  const action = actions.get("access");
  assert.ok(action);
  const previous = process.exitCode;
  await action("lan", [], { parent: ["alex"] });
  assert.match(lines[0]!, /Caddy was not found/);
  assert.match(lines[0]!, /not proof of a trusted, configured or running proxy/);
  await action("lan", [], { installCaddy: true });
  assert.match(lines[1]!, /No install attempted/);
  assert.equal(calls.some((call) => call.startsWith("winget.exe")), false);
  await action("solo", [], { installCaddy: true, confirmInstall: true });
  assert.equal(calls.some((call) => call.startsWith("winget.exe")), false);
  process.exitCode = previous;
});

test("Caddy status works without Caddy and only probes the executable version", async () => {
  const lines: string[] = [];
  const calls: string[] = [];
  const { program, actions } = fakeProgram();
  registerFamilyCli(program, {
    run: async () => assert.fail("Caddy status must not call gog"),
    proxyPlatform: "linux",
    proxyRun: async (file, args) => {
      calls.push([file, ...args].join(" "));
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
    write: (line) => lines.push(line),
  });
  const previous = process.exitCode;
  try {
    await actions.get("access")!("caddy", [], {});
    assert.equal(process.exitCode, 0);
    assert.deepEqual(calls, ["caddy version"]);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /Caddy was not found/);
    assert.match(lines[0]!, /Solo or non-Caddy households need no changes/);
  } finally { process.exitCode = previous; }
});

test("Caddy access rejects mixed actions and flags, and opt-out only prints instructions", async () => {
  const lines: string[] = [];
  const { program, actions } = fakeProgram();
  registerFamilyCli(program, {
    run: async () => assert.fail("must not call gog"),
    proxyRun: async () => assert.fail("must not call Caddy"),
    write: (line) => lines.push(line),
  });
  const access = actions.get("access")!;
  const previous = process.exitCode;
  try {
    await access("caddy", [], { proxyUrl: "https://192.0.2.10" });
    assert.equal(process.exitCode, 1);
    assert.match(lines.pop()!, /separately from LAN installation or proxy verification/);
    await access("caddy", [], { caddyfile: "/example/Caddyfile", caddyContainer: "household-proxy" });
    assert.equal(process.exitCode, 1);
    assert.match(lines.pop()!, /Docker also needs --caddy-container and --container-caddyfile/);
    await access("caddy", [], { enableResets: true, disableResets: true });
    assert.equal(process.exitCode, 1);
    assert.match(lines.pop()!, /Choose one Caddy action/);
    await access("caddy", [], { disableResets: true });
    assert.equal(process.exitCode, 0);
    assert.match(lines.pop()!, /openclaw config unset plugins\.entries\.oc-family-pack\.config\.caddyPasswordReset.*Nothing was changed/);
  } finally { process.exitCode = previous; }
});

test("Caddy access refuses a reset without an exact saved login and confirmation", async () => {
  const lines: string[] = [];
  const { program, actions } = fakeProgram();
  const config = {
    caddyPasswordReset: { caddyfile: "/example/Caddyfile" },
    members: [{ id: "alex", profileId: "alex", name: "Alex", role: "parent" }],
  };
  const host = {
    gateway: { auth: { mode: "trusted-proxy" } },
    plugins: { entries: { "oc-family-pack": { config } } },
  };
  registerFamilyCli(program, {
    host,
    run: async () => assert.fail("must not call gog"),
    proxyRun: async () => assert.fail("must not probe Caddy"),
    write: (line) => lines.push(line),
  });
  const access = actions.get("access")!;
  const previous = process.exitCode;
  try {
    for (const opts of [
      { resetLogin: "alex" },
      { resetLogin: "Alex", confirmReset: true },
      { resetLogin: "alex", confirmReset: true, caddyfile: "/example/alternate" },
    ]) {
      await access("caddy", [], opts);
      assert.equal(process.exitCode, 1);
      assert.match(lines.pop()!, /exact saved roster login.*No reset attempted/);
    }
    const solo = { ...host, plugins: { entries: { "oc-family-pack": { config: { ...config, accessMode: "solo" } } } } };
    const cli = fakeProgram();
    registerFamilyCli(cli.program, { host: solo, run: async () => assert.fail("must not call gog"), write: line => lines.push(line) });
    await cli.actions.get("access")!("caddy", [], { enableResets: true });
    assert.equal(process.exitCode, 1);
    assert.match(lines.pop()!, /require non-demo Household LAN/);
  } finally { process.exitCode = previous; }
});

test("setup installs Caddy without probing calendars and refuses mixed actions", async () => {
  const { program, actions } = fakeProgram();
  const calls: string[] = [];
  const previous = process.exitCode;
  registerFamilyCli(program, {
    run: async () => assert.fail("unexpected gog call"),
    proxyPlatform: "linux",
    proxyRun: async (file, args) => {
      calls.push([file, ...args].join(" "));
      if (calls.length === 1) throw Object.assign(new Error(), { code: "ENOENT" });
      return { stdout: "v2.10.1" };
    },
    write: () => {},
  });
  try {
    const flags = { installCaddy: true, confirmInstall: true };
    await actions.get("setup")!({ ...flags, dryRun: true });
    assert.equal(process.exitCode, 1);
    assert.deepEqual(calls, []);
    await actions.get("setup")!(flags);
    assert.equal(process.exitCode, 0);
    assert.deepEqual(calls, ["caddy version", "apt-get install -y --no-remove caddy", "caddy version"]);
  } finally {
    process.exitCode = previous;
  }
});
