import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { promisify } from "node:util";
import { runAccess, type GatewayUserProfile } from "./access.ts";
import { CADDY_NEXT, hasCaddyOptions, manageCaddy, type CaddyCliOptions } from "./caddy-cli.ts";
import { describeCaddy, installCaddy, probeCaddy, verifyProxy, type ProxyHttpCheck, type ProxyRunner } from "./proxy-setup.ts";
import { readGuideCheckpoint, runGuide, type GuideCheckpoint, type GuideState } from "./setup-guide.ts";
import { familyConfig, hostAgents, planSetup, setupSteps } from "./setup.ts";
import { openFamilyStore, type FamilyStore } from "./store.ts";

const execFileAsync = promisify(execFile);

/** Resolves with gog's stdout; rejects like `execFile` on a spawn failure, non-zero exit, or timeout. */
export type RunGog = (file: string, args: string[]) => Promise<{ stdout: string }>;

export function execGogSetup(timeoutMs = 20_000): RunGog {
  return (file, args) => execFileAsync(file, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 });
}

export type GogSetupStatus = "missing" | "no-client" | "keyring" | "no-account" | "readonly" | "ready";

export type GogSetupPlan = {
  status: GogSetupStatus;
  /** One command. Following these, in order, is the whole setup. */
  command: string;
  message: string;
};

const PLACEHOLDER_EMAIL = "you@example.com";
const FULL_CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar";
const ACCOUNT = /^[A-Za-z0-9.+_][A-Za-z0-9._+-]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const AUTH_URL = /^https?:\/\/[^\s'"`\\]+$/;
const OAUTH_CLIENT_MISSING = /OAuth client credentials missing|No OAuth client credentials stored/;
const AUTH_FAILURE = /missing --account|invalid_grant|\(401 authError\)|No OAuth client credentials stored/;
/** gog's stderr when the stored grant cannot write to Calendar. */
export const READONLY_GRANT = /insufficient|ACCESS_TOKEN_SCOPE|calendar\.readonly/i;

type CallResult = { ok: boolean; stdout: string; stderr: string; enoent: boolean };
type Account = { calendar: boolean | "unknown" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return "";
}

/** An address cannot become a flag, a second argument, or shell syntax. */
export function gogAccount(value: string | undefined): string {
  const email = value?.trim() || PLACEHOLDER_EMAIL;
  if (!ACCOUNT.test(email)) return PLACEHOLDER_EMAIL;
  return email;
}

/** A redirect URL is printed inside single quotes, so a quote or space is rejected. */
function quotedAuthUrl(value: string | undefined): { url?: string; rejected: boolean } {
  const url = value?.trim() ?? "";
  if (!url) return { rejected: false };
  if (!AUTH_URL.test(url)) return { rejected: true };
  return { url, rejected: false };
}

function captured(error: unknown): CallResult {
  const record = isRecord(error) ? error : {};
  return { ok: false, stdout: asText(record.stdout), stderr: asText(record.stderr), enoent: record.code === "ENOENT" };
}

async function call(run: RunGog, file: string, args: string[]): Promise<CallResult> {
  try {
    const { stdout } = await run(file, args);
    return { ok: true, stdout, stderr: "", enoent: false };
  } catch (error) {
    return captured(error);
  }
}

function checks(stdout: string): { name: string; status: string }[] {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed.checks)) return [];
    return parsed.checks.flatMap((check) => {
      if (!isRecord(check) || typeof check.name !== "string" || typeof check.status !== "string") return [];
      return [{ name: check.name, status: check.status }];
    });
  } catch {
    return [];
  }
}

function clientNames(stdout: string): string[] | undefined {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed.clients)) return undefined;
    return parsed.clients.flatMap((client) => (isRecord(client) && typeof client.client === "string" ? [client.client] : []));
  } catch {
    return undefined;
  }
}

function accountCalendar(account: Record<string, unknown>): boolean | "unknown" {
  if (account.readonly === true) return false;
  const services = Array.isArray(account.services) ? account.services.filter((service) => typeof service === "string") : [];
  const scopes = Array.isArray(account.scopes) ? account.scopes.filter((scope) => typeof scope === "string") : [];
  // gog keeps services: ["calendar"] for a read-only grant and records the
  // limit only in scopes. A scope list decides; a service name alone does not.
  if (scopes.length > 0) {
    if (scopes.some((scope) => scope === FULL_CALENDAR_SCOPE)) return true;
    if (scopes.some((scope) => scope.includes("calendar.readonly"))) return false;
    if (!services.includes("calendar")) return false;
    return "unknown";
  }
  if (services.includes("calendar") || (services.length === 0 && scopes.length === 0)) return "unknown";
  return false;
}

function accounts(stdout: string): Account[] | undefined {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed.accounts)) return undefined;
    return parsed.accounts.flatMap((account) => (isRecord(account) ? [{ calendar: accountCalendar(account) }] : []));
  } catch {
    return undefined;
  }
}

/**
 * What `gog auth list --json` says about writing to Calendar, by the same rule setup uses:
 * read-only when every stored account lacks the calendar scope, read-write when one has it.
 */
export function grantFromAuthList(stdout: string): "read-write" | "read-only" | "unknown" {
  const stored = accounts(stdout);
  if (!stored || stored.length === 0) return "unknown";
  if (stored.some((account) => account.calendar === true)) return "read-write";
  if (stored.every((account) => account.calendar === false)) return "read-only";
  return "unknown";
}

function missing(): GogSetupPlan {
  return {
    status: "missing",
    command: "brew install openclaw/tap/gogcli",
    message: "gog is not installed. After it is on PATH, run `openclaw family gog` again.",
  };
}

function noClient(headless: boolean): GogSetupPlan {
  return headless
    ? {
        status: "no-client",
        command: "gog auth credentials set client_secret.json",
        message:
          "gog has no OAuth client yet. Download a Desktop client JSON from Google Cloud and store it with the next command. On a machine with a browser, `gog auth setup` is the guided version of the same step.",
      }
    : {
        status: "no-client",
        command: "gog auth setup",
        message: "gog has no OAuth client yet. The next command guides Google Cloud and stores the client. Headless hosts use `gog auth credentials set client_secret.json` instead.",
      };
}

function keyring(): GogSetupPlan {
  return {
    status: "keyring",
    command: "gog auth keyring file",
    message:
      "The keyring is not usable from this process. Use the file keyring, set GOG_KEYRING_PASSWORD for the user that runs the Gateway, then run `openclaw family gog` again.",
  };
}

function authAdd(email: string, headless: boolean, authUrl: string | undefined, force: boolean): { command: string; followUp: string } {
  const consent = force ? " --force-consent" : "";
  if (!headless) return { command: `gog auth add ${email} --services calendar${consent}`, followUp: "" };
  const step2 = authUrl
    ? `gog auth add ${email} --services calendar --remote --step 2 --auth-url '${authUrl}'${consent}`
    : `gog auth add ${email} --services calendar --remote --step 2 --auth-url 'PASTE_REDIRECT_URL'${consent}`;
  if (authUrl) return { command: step2, followUp: "" };
  return { command: `gog auth add ${email} --services calendar --remote --step 1${consent}`, followUp: step2 };
}

function noAccount(email: string, headless: boolean, authUrl: string | undefined, rejectedUrl: boolean): GogSetupPlan {
  const { command, followUp } = authAdd(email, headless, authUrl, false);
  const rejected = rejectedUrl ? " The redirect URL was not a plain http(s) address, so it was left out." : "";
  const next = followUp ? ` After that command prints a URL, open it, then run:\n${followUp}` : "";
  return {
    status: "no-account",
    command,
    message: `No Google account is stored for Calendar. Authorize the calendar service. Leave off --readonly.${rejected}${next}`,
  };
}

function readonly(email: string, headless: boolean, authUrl: string | undefined, rejectedUrl: boolean): GogSetupPlan {
  const { command, followUp } = authAdd(email, headless, authUrl, true);
  const rejected = rejectedUrl ? " The redirect URL was not a plain http(s) address, so it was left out." : "";
  const next = followUp ? ` After that command prints a URL, open it, then run:\n${followUp}` : "";
  return {
    status: "readonly",
    command,
    message: `Calendar access is missing or read-only. Authorize the calendar service again. Leave off --readonly.${rejected}${next}`,
  };
}

function ready(): GogSetupPlan {
  return {
    status: "ready",
    command: "gog calendar calendars --json --no-input",
    message:
      "gog can read calendars. Run the next command and add each calendar id to plugins.entries.oc-family-pack.config. The Family page lists that week once the plugin reloads.",
  };
}

/**
 * The next gog command for this host. Stops at the first missing step.
 * Doctor output is used only to choose the step; paths and tokens are not copied.
 */
export async function diagnoseGog(
  run: RunGog,
  options: { gogPath?: string; email?: string; headless?: boolean; authUrl?: string } = {},
): Promise<GogSetupPlan> {
  const file = options.gogPath?.trim() || "gog";
  const email = gogAccount(options.email);
  const headless = options.headless !== false;
  const redirect = quotedAuthUrl(options.authUrl);
  const doctor = await call(run, file, ["auth", "doctor", "--json", "--no-input"]);
  if (doctor.enoent) return missing();
  if (checks(doctor.stdout).some((check) => check.name.startsWith("keyring.") && check.status === "error")) return keyring();
  const credentials = await call(run, file, ["auth", "credentials", "list", "--json", "--no-input"]);
  if (credentials.enoent) return missing();
  const clients = clientNames(credentials.stdout);
  if ((clients !== undefined && clients.length === 0) || OAUTH_CLIENT_MISSING.test(credentials.stderr) || OAUTH_CLIENT_MISSING.test(doctor.stderr)) {
    return noClient(headless);
  }
  const listed = await call(run, file, ["auth", "list", "--json", "--no-input"]);
  if (listed.enoent) return missing();
  const stored = accounts(listed.stdout) ?? [];
  if (stored.length === 0) return noAccount(email, headless, redirect.url, redirect.rejected);
  if (stored.every((account) => account.calendar === false)) return readonly(email, headless, redirect.url, redirect.rejected);
  const calendars = await call(run, file, ["calendar", "calendars", "--json", "--no-input"]);
  if (calendars.enoent) return missing();
  if (calendars.ok) return ready();
  if (READONLY_GRANT.test(calendars.stderr)) return readonly(email, headless, redirect.url, redirect.rejected);
  if (AUTH_FAILURE.test(calendars.stderr)) return noAccount(email, headless, redirect.url, redirect.rejected);
  return {
    status: "no-account",
    command: "gog auth doctor --json --no-input",
    message: "gog could not list calendars. The next command reports the auth check that failed.",
  };
}

export function formatGogSetup(plan: GogSetupPlan): string {
  return `${plan.message}\nNext: ${plan.command}`;
}

type FamilyCliCommand = {
  description: (text: string) => FamilyCliCommand;
  command: (name: string) => FamilyCliCommand;
  argument: (name: string, description: string) => FamilyCliCommand;
  option: (flags: string, description: string, defaultValue?: string | boolean) => FamilyCliCommand;
  action: (fn: (...args: any[]) => Promise<void> | void) => FamilyCliCommand;
};

type GogOptions = { account?: string; desktop?: boolean; authUrl?: string };
type AccessOptions = { parent?: string[]; kid?: string[]; guest?: string[]; installCaddy?: boolean; confirmInstall?: boolean; verifyProxy?: boolean; proxyUrl?: string; proxyUser?: string; proxyCa?: string };

/** One HTTPS request, without redirects or disabled certificate validation. */
export const proxyHttpCheck: ProxyHttpCheck = (url, ca, authorization) => new Promise((resolve, reject) => {
  const req = httpsRequest(url, { method: "GET", ca, timeout: 5_000, headers: authorization ? { authorization } : {} }, (res) => {
    const status = res.statusCode ?? 0;
    res.resume();
    resolve(status);
  });
  req.on("timeout", () => req.destroy(new Error("proxy timeout")));
  req.on("error", reject);
  req.end();
});

function gatewayPort(gateway: unknown): number | undefined {
  const port = typeof gateway === "object" && gateway !== null ? (gateway as { port?: unknown }).port : undefined;
  return typeof port === "number" ? port : undefined;
}

function sandboxMode(entry: unknown): boolean {
  const sbx = isRecord(entry) && isRecord(entry.sandbox) ? entry.sandbox : undefined;
  return sbx?.mode === "all" || sbx?.mode === "non-main";
}

/** True when defaults cover every agent, or the household agent itself has a sandbox mode. */
function sandboxConfigured(host: unknown, householdAgentId?: string): boolean {
  if (!isRecord(host) || !isRecord(host.agents)) return false;
  const defaults = isRecord(host.agents.defaults) ? host.agents.defaults : undefined;
  const defaultSandbox = defaults && isRecord(defaults.sandbox) ? defaults.sandbox : undefined;
  if (defaultSandbox?.mode === "all" || defaultSandbox?.mode === "non-main") return true;
  const target = typeof householdAgentId === "string" ? householdAgentId.trim().toLowerCase() : "";
  if (target === "") return false;
  if (isRecord(host.agents.entries)) {
    for (const [id, entry] of Object.entries(host.agents.entries)) {
      if (id.trim().toLowerCase() === target && sandboxMode(entry)) return true;
    }
  }
  if (Array.isArray(host.agents.list)) {
    for (const entry of host.agents.list) {
      if (isRecord(entry) && typeof entry.id === "string" && entry.id.trim().toLowerCase() === target && sandboxMode(entry)) return true;
    }
  }
  return false;
}

async function readGatewayProfiles(run: RunGog, port: number | undefined): Promise<GatewayUserProfile[] | undefined> {
  try {
    const args = ["gateway", "call", "users.list", ...(port !== undefined ? ["--port", String(port)] : []), "--json"];
    const { stdout } = await run("openclaw", args);
    const parsed = JSON.parse(stdout) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed.profiles)) return undefined;
    return parsed.profiles.flatMap((entry): GatewayUserProfile[] => {
      if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.trim() === "") return [];
      const emails = Array.isArray(entry.emails) ? entry.emails.filter((e): e is string => typeof e === "string") : undefined;
      return [{
        id: entry.id.trim(),
        ...(typeof entry.displayName === "string" ? { displayName: entry.displayName } : {}),
        ...(emails ? { emails } : {}),
        ...(typeof entry.role === "string" ? { role: entry.role } : {}),
      }];
    });
  } catch {
    return undefined;
  }
}

/**
 * `openclaw family gog` prints the one command that moves gog setup forward.
 * `openclaw family access` reports the household sign-in mode, or prints the setup for one.
 * `openclaw family setup` lists what's done and prints the one next step.
 */
export function registerFamilyCli(
  program: { command: (name: string) => FamilyCliCommand },
  deps: {
    run: RunGog;
    gogPath?: string;
    gateway?: unknown;
    host?: unknown;
    hostZone?: string;
    write?: (text: string) => void;
    guideState?: GuideState;
    stateDir?: string;
    profiles?: GatewayUserProfile[];
    proxyRun?: ProxyRunner;
    proxyPlatform?: NodeJS.Platform;
    proxyHttpCheck?: ProxyHttpCheck;
  },
): void {
  const write = deps.write ?? ((text: string) => console.log(text));
  const family = program.command("family").description("Set up family calendars, members, and household access");
  family
    .command("gog")
    .description("Print the next gog command for this host")
    .option("--account <email>", "Google account to authorize", PLACEHOLDER_EMAIL)
    .option("--desktop", "Print a browser login instead of the headless --remote flow")
    .option("--auth-url <url>", "Browser redirect URL from the headless auth step")
    .action(async (opts: GogOptions) => {
      const plan = await diagnoseGog(deps.run, {
        ...(deps.gogPath ? { gogPath: deps.gogPath } : {}),
        ...(opts.account ? { email: opts.account } : {}),
        ...(opts.authUrl ? { authUrl: opts.authUrl } : {}),
        headless: opts.desktop !== true,
      });
      write(formatGogSetup(plan));
      process.exitCode = plan.status === "ready" ? 0 : 1;
    });
  family
    .command("access")
    .description("Report the household sign-in mode, check roles, or print the setup for one")
    .argument("[mode]", "solo, lan, role, check, guest-preset, or caddy")
    .argument("[names...]", "People with no role flag, or NAME=ROLE pairs for role")
    .option("--parent <name...>", "Parents: full access and every session")
    .option("--kid <name...>", "Kids: read, and write their own sessions")
    .option("--guest <name...>", "Guests: read only")
    .option("--install-caddy", "Offer an explicitly confirmed Windows Caddy installation")
    .option("--confirm-install", "Approve the Caddy installation with winget")
    .option("--caddyfile <path>", "Absolute host Caddyfile path for access caddy")
    .option("--caddy-container <name>", "Use an existing Docker Caddy container")
    .option("--container-caddyfile <path>", "Absolute Caddyfile path inside the container")
    .option("--enable-resets", "Preflight Caddy and print the opt-in Gateway config patch; does not apply it")
    .option("--disable-resets", "Print the command to remove the built-in provider setting")
    .option("--reset-login <login>", "Rotate a saved roster login through the configured Caddy provider; password on stdin")
    .option("--confirm-reset", "Apply the selected Caddy password reset")
    .option("--verify-proxy", "Check HTTPS and one proxy login without changing Gateway config")
    .option("--proxy-url <url>", "HTTPS origin to verify")
    .option("--proxy-user <username>", "Username to verify; password is read from OPENCLAW_FAMILY_PROXY_PASSWORD")
    .option("--proxy-ca <path>", "Path to the proxy's public CA certificate")
    .action(async (mode: string | undefined, names: string[] | undefined, opts: AccessOptions & CaddyCliOptions) => {
      const proxyRun = deps.proxyRun ?? ((file, args) => execFileAsync(file, args, { timeout: file === "winget.exe" ? 180_000 : 5_000, maxBuffer: 1024 * 1024 }));
      if (mode === "caddy" || hasCaddyOptions(opts)) {
        if (mode !== "caddy" || names?.length || opts.parent || opts.kid || opts.guest || opts.verifyProxy || opts.installCaddy || opts.confirmInstall) {
          write("Use the Caddy options with openclaw family access caddy, separately from LAN installation or proxy verification.");
          process.exitCode = 1;
          return;
        }
        process.exitCode = await manageCaddy(opts, deps.host, write, () => probeCaddy(proxyRun, deps.proxyPlatform), deps.proxyPlatform);
        return;
      }
      if (opts.verifyProxy) {
        if (mode !== "lan" || opts.installCaddy || opts.confirmInstall || !opts.proxyUrl || !opts.proxyUser || !opts.proxyCa || !process.env.OPENCLAW_FAMILY_PROXY_PASSWORD) {
          write("Use access lan --verify-proxy with --proxy-url, --proxy-user, --proxy-ca, and OPENCLAW_FAMILY_PROXY_PASSWORD; no configuration is changed.");
          process.exitCode = 1;
          return;
        }
        let ca: string;
        try { ca = await readFile(opts.proxyCa, "utf8"); } catch {
          write("Cannot read the public CA certificate. No request or configuration change was made.");
          process.exitCode = 1;
          return;
        }
        const check = await verifyProxy(deps.proxyHttpCheck ?? proxyHttpCheck, { url: opts.proxyUrl, username: opts.proxyUser, password: process.env.OPENCLAW_FAMILY_PROXY_PASSWORD, ca });
        write(check.message);
        process.exitCode = check.ok ? 0 : 1;
        return;
      }
      if (opts.installCaddy || opts.confirmInstall) {
        if (mode !== "lan" || !opts.installCaddy) {
          write("Use --install-caddy only with access lan; --confirm-install alone changes nothing.");
          process.exitCode = 1;
          return;
        }
        const probe = await probeCaddy(proxyRun, deps.proxyPlatform);
        const installed = await installCaddy(proxyRun, probe, opts.confirmInstall === true, deps.proxyPlatform);
        write(installed.message);
        process.exitCode = installed.ok ? 0 : 1;
        return;
      }
      const gateway = deps.gateway ?? (isRecord(deps.host) ? deps.host.gateway : undefined);
      const port = gatewayPort(gateway);
      const pluginCfg = familyConfig(deps.host);
      const rawMembers = pluginCfg.members;
      const members = Array.isArray(rawMembers) ? rawMembers : undefined;
      const agents = deps.host !== undefined ? hostAgents(deps.host) : undefined;
      const householdAgentId = typeof pluginCfg.agentId === "string" && pluginCfg.agentId.trim() !== "" ? pluginCfg.agentId.trim() : undefined;
      const profiles =
        deps.profiles ?? (mode === "role" || mode === "check" ? await readGatewayProfiles(deps.run, port) : undefined);
      const result = runAccess(
        gateway,
        mode,
        {
          ...(opts.parent ? { parent: opts.parent } : {}),
          ...(opts.kid ? { kid: opts.kid } : {}),
          ...(opts.guest ? { guest: opts.guest } : {}),
          ...(names ? { names } : {}),
        },
        {
          ...(port !== undefined ? { port } : {}),
          ...(members !== undefined ? { members } : {}),
          ...(profiles !== undefined ? { profiles } : {}),
          ...(agents !== undefined ? { agentIds: agents.ids } : {}),
          ...(agents?.defaultId !== undefined ? { defaultAgentId: agents.defaultId } : {}),
          ...(householdAgentId !== undefined ? { householdAgentId } : {}),
          ...(deps.host !== undefined ? { sandboxConfigured: sandboxConfigured(deps.host, householdAgentId ?? agents?.defaultId) } : {}),
        },
      );
      const caddy = mode === "lan" && result.ok ? await probeCaddy(proxyRun, deps.proxyPlatform) : undefined;
      const gatewayAuth = isRecord(gateway) && isRecord(gateway.auth) ? gateway.auth : undefined;
      write(result.text + (caddy ? `\n\nProxy availability: ${describeCaddy(caddy, deps.proxyPlatform, gatewayAuth?.mode === "trusted-proxy")}\n${CADDY_NEXT}` : ""));
      process.exitCode = result.ok ? 0 : 1;
    });
  family
    .command("setup")
    .description("List what the Family page still needs and print the one next step")
    .option("--parent <name...>", "Parents to add to the family")
    .option("--kid <name...>", "Kids to add to the family")
    .option("--guest <name...>", "Guests to add to the family")
    .option("--discord <name=id...>", "Discord user IDs, like alex=123456789012345678")
    .option("--email <name=address...>", "Email addresses, like riley=riley@example.com")
    .option("--agent <id>", "Household agent id for briefs and kid/guest chat")
    .option("--materialize-ids", "Print a patch that writes the member and device ids this config already uses")
    .option("--caddy", "Check or preview optional Caddy password-reset setup without changing settings")
    .option("--caddyfile <path>", "Absolute host Caddyfile for the read-only Caddy setup check")
    .option("--caddy-container <name>", "Use an existing Docker Caddy container")
    .option("--container-caddyfile <path>", "Absolute Caddyfile path inside the container")
    .option("--enable-resets", "Preflight Caddy and print the opt-in Gateway config patch")
    .option("--disable-resets", "Print the command to remove the built-in provider setting")
    .option("--guide", "Plan remaining steps and remember answers; does not apply config")
    .option("--dry-run", "With --guide, preview without saving answers")
    .option("--noninteractive", "With --guide, print the checklist instead of asking")
    .option("--answer <choice...>", "Answers for --guide, in order: yes, no, back, skip, or cancel")
    .action(async (opts: AccessOptions & CaddyCliOptions & { discord?: string[]; email?: string[]; agent?: string; materializeIds?: boolean; caddy?: boolean; guide?: boolean; dryRun?: boolean; noninteractive?: boolean; answer?: string[] }) => {
      if (opts.caddy === true || hasCaddyOptions(opts)) {
        if (opts.caddy !== true || opts.guide === true || opts.parent || opts.kid || opts.guest || opts.materializeIds || opts.discord || opts.email || opts.agent) {
          write("Use setup --caddy separately from roster edits and the guided setup.");
          process.exitCode = 1;
          return;
        }
        const run = deps.proxyRun ?? ((file, args) => execFileAsync(file, args, { timeout: 5_000, maxBuffer: 1024 * 1024 }));
        process.exitCode = await manageCaddy(opts, deps.host, write, () => probeCaddy(run, deps.proxyPlatform), deps.proxyPlatform);
        return;
      }
      const gog = await diagnoseGog(deps.run, deps.gogPath ? { gogPath: deps.gogPath } : {});
      const zone = deps.hostZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
      const result = planSetup(
        deps.host,
        {
          ...(opts.parent ? { parent: opts.parent } : {}),
          ...(opts.kid ? { kid: opts.kid } : {}),
          ...(opts.guest ? { guest: opts.guest } : {}),
          ...(opts.discord ? { discord: opts.discord } : {}),
          ...(opts.email ? { email: opts.email } : {}),
          ...(opts.agent ? { agent: opts.agent } : {}),
          ...(opts.materializeIds ? { materializeIds: true } : {}),
        },
        gog,
        zone,
      );
      if (opts.guide !== true) {
        write(result.text);
        process.exitCode = result.ok ? 0 : 1;
        return;
      }
      if (result.text.startsWith("The family config needs fixing")) {
        write(result.text);
        process.exitCode = 1;
        return;
      }
      let checkpoint: GuideCheckpoint | undefined;
      let opened: FamilyStore | undefined;
      const saver = deps.guideState?.save;
      try {
        if (deps.guideState) checkpoint = await deps.guideState.load();
        else if (deps.stateDir) {
          try {
            opened = await openFamilyStore({ stateDir: deps.stateDir });
            checkpoint = readGuideCheckpoint(await opened.guideCheckpoint());
          } catch {
            await opened?.stop();
            opened = undefined;
          }
        }
        const guided = runGuide({
          steps: setupSteps(deps.host, gog, zone),
          ...(checkpoint ? { checkpoint } : {}),
          answers: opts.answer ?? [],
          dryRun: opts.dryRun === true,
          ...(opts.noninteractive === true ? { noninteractive: result } : {}),
          settled: result,
        });
        let text = guided.text;
        if (guided.save && opts.dryRun !== true) {
          const save = saver ?? (opened ? (value: GuideCheckpoint) => opened!.saveGuideCheckpoint(JSON.stringify(value)) : undefined);
          if (save) {
            try {
              await save(guided.checkpoint);
            } catch {
              text = `${text}\nThis run was not saved.`;
            }
          } else text = `${text}\nThis run was not saved.`;
        }
        write(text);
        process.exitCode = guided.ok ? 0 : 1;
      } finally {
        await opened?.stop();
      }
    });
}
