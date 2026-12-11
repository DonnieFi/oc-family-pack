import { parseConfig } from "./config.ts";
import { accessModeFor, detectAccess } from "./access.ts";
import { familyConfig } from "./setup.ts";
import { validProxyPassword } from "./directory-contract.ts";
import { parseCaddyResetOptions, probeCaddyReset, resetCaddyPassword } from "./caddy-password.ts";
import { describeCaddy, type CaddyProbe } from "./proxy-setup.ts";

export type CaddyCliOptions = {
  caddyfile?: string;
  caddyContainer?: string;
  containerCaddyfile?: string;
  enableResets?: boolean;
  disableResets?: boolean;
  resetLogin?: string;
  confirmReset?: boolean;
};

export const CADDY_NEXT = "Optional Caddy password resets: run openclaw family access caddy to check or configure the bundled provider.";

export function hasCaddyOptions(opts: CaddyCliOptions): boolean {
  return Boolean(opts.caddyfile || opts.caddyContainer || opts.containerCaddyfile || opts.enableResets || opts.disableResets || opts.resetLogin || opts.confirmReset);
}

async function readPassword(): Promise<string | undefined> {
  if (process.stdin.isTTY) return;
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    input += chunk;
    if (Buffer.byteLength(input) > 256) return;
  }
  const password = input.replace(/\r?\n$/, "");
  return validProxyPassword(password) ? password : undefined;
}

/** Preview is read-only even when every preflight succeeds; applying a reset is separate. */
export async function manageCaddy(opts: CaddyCliOptions, host: unknown, write: (text: string) => void, probe: () => Promise<CaddyProbe>, platform?: NodeJS.Platform, gatewayOverride?: unknown): Promise<number> {
  const gateway = gatewayOverride ?? (host && typeof host === "object" && "gateway" in host ? host.gateway : undefined);
  const mode = detectAccess(gateway).mode;
  const fail = (message: string) => { write(message); return 1; };
  const explicit = opts.caddyfile !== undefined || opts.caddyContainer !== undefined || opts.containerCaddyfile !== undefined;
  if ((opts.enableResets ? 1 : 0) + (opts.disableResets ? 1 : 0) + (opts.resetLogin || opts.confirmReset ? 1 : 0) > 1) {
    return fail("Choose one Caddy action: enable preview, disable preview, or a confirmed reset.");
  }
  if (opts.disableResets) {
    if (explicit) return fail("Disable preview takes no Caddy paths.");
    write("To turn off the bundled provider: openclaw config unset plugins.entries.oc-family-pack.config.caddyPasswordReset. Remove the legacy OPENCLAW_FAMILY_PASSWORD_HELPER setting separately if you also use it. Nothing was changed.");
    return 0;
  }
  let family;
  try { family = parseConfig(familyConfig(host)); }
  catch { return fail("Fix the Family Pack configuration before checking or changing Caddy."); }
  const saved = family.caddyPasswordReset;
  const config = explicit ? parseCaddyResetOptions({ caddyfile: opts.caddyfile, container: opts.caddyContainer, containerCaddyfile: opts.containerCaddyfile }) : saved;
  if (!config) {
    if (explicit) return fail("Use an absolute --caddyfile; Docker also needs --caddy-container and --container-caddyfile.");
    if (opts.enableResets || opts.resetLogin || opts.confirmReset) return fail("No bundled Caddy provider is configured. Run access caddy with --caddyfile for a read-only preflight first.");
    write(describeCaddy(await probe(), platform, mode === "lan") + "\nBundled Caddy password resets are off. Solo or non-Caddy households need no changes. For native Caddy use --caddyfile PATH; for Docker also supply --caddy-container NAME and --container-caddyfile PATH.");
    return 0;
  }
  if (mode !== "lan" || accessModeFor(gateway, family.accessMode) !== "lan" || family.demo) return fail("Caddy resets require non-demo Household LAN with trusted-proxy sign-in. No settings changed.");
  const logins = family.members.flatMap(member => member.profileId ? [member.profileId] : []);
  if (opts.resetLogin || opts.confirmReset) {
    if (explicit || !saved || !opts.confirmReset || !opts.resetLogin || !logins.includes(opts.resetLogin)) {
      return fail("Use the configured provider, an exact saved roster login, and --confirm-reset. No reset attempted.");
    }
    const password = await readPassword();
    if (password === undefined) return fail("Pipe one password on stdin: at least 12 characters, at most 72 UTF-8 bytes, no surrounding whitespace or control characters. Do not use argv.");
    if (!await resetCaddyPassword(saved, opts.resetLogin, password)) return fail("Caddy did not confirm the reset. Verify the current login and review the proxy before retrying.");
    write("Caddy confirmed the reset. Verify the next sign-in from a fresh browser session.");
    return 0;
  }
  const result = await probeCaddyReset(config, logins);
  write(result.message);
  if (!result.ok) return 1;
  if (opts.enableResets) {
    write("Review and apply this patch through OpenClaw's config workflow to enable People resets. No changes have been made:");
    write(JSON.stringify({ plugins: { entries: { "oc-family-pack": { config: { caddyPasswordReset: config } } } } }, null, 2));
  } else write(explicit ? "Use --enable-resets to print the reviewed Gateway config patch." : "The bundled provider is configured. Use --disable-resets to preview how to turn it off.");
  return 0;
}
