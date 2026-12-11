import path from "node:path";

export type ProxyRunner = (file: string, args: string[]) => Promise<{ stdout: string }>;
export type CaddyProbe =
  | { status: "installed"; version: string; executable: string }
  | { status: "missing" }
  | { status: "unknown" };

/** Detect an executable, not a configured or trusted proxy. Never probe arbitrary network endpoints. */
export async function probeCaddy(run: ProxyRunner, platform = process.platform, localAppData = process.env.LOCALAPPDATA): Promise<CaddyProbe> {
  const candidates = platform === "win32"
    ? ["caddy.exe", ...(localAppData ? [path.win32.join(localAppData, "Microsoft", "WinGet", "Links", "caddy.exe")] : [])]
    : ["caddy"];
  for (const executable of candidates) {
    try {
      const { stdout } = await run(executable, ["version"]);
      const version = stdout.trim().split(/\s+/)[0] ?? "";
      if (!/^v?2\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) return { status: "unknown" };
      return { status: "installed", version, executable };
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") return { status: "unknown" };
    }
  }
  return { status: "missing" };
}

export function describeCaddy(probe: CaddyProbe, platform = process.platform, existingProxy = false): string {
  const caveat = "A detected binary is not proof of a trusted, configured or running proxy. Verify HTTPS, identity headers and login before changing Gateway authentication.";
  const existing = existingProxy ? "The Gateway already has trusted-proxy authentication configured; inspect and preserve its existing proxy instead of replacing it automatically. Its readiness is unverified. " : "";
  if (probe.status === "installed") return `${existing}Caddy ${probe.version} is installed. ${caveat}`;
  if (probe.status === "unknown") return `${existing}Caddy status could not be verified; no install will be attempted. ${caveat}`;
  if (existingProxy) return `${existing}Caddy was not found; another compatible proxy may be in use. ${caveat}`;
  const offer = ["win32", "linux", "darwin"].includes(platform)
    ? "Run openclaw family setup --install-caddy --confirm-install after reviewing package permissions. Linux packages may start the system service."
    : "See https://caddyserver.com/docs/install.";
  return `Caddy was not found. ${offer} Installation is optional. ${caveat}`;
}

/** Installation only occurs after explicit flags and a missing-binary probe. */
export async function installCaddy(run: ProxyRunner, probe: CaddyProbe, confirmed: boolean, platform = process.platform): Promise<{ ok: boolean; message: string }> {
  if (!confirmed) return { ok: false, message: "No install attempted. Review package permissions (Linux may start the service) and add --confirm-install to approve it." };
  if (probe.status === "installed") return { ok: true, message: "Caddy is already installed; no installation was attempted." };
  if (probe.status === "unknown") return { ok: false, message: "Caddy status is unknown; refusing to install over an unverified existing executable." };
  if (!["win32", "linux", "darwin"].includes(platform)) return { ok: false, message: "Automatic Caddy installation is not supported on this platform; see https://caddyserver.com/docs/install." };
  try {
    if (platform === "darwin") await run("brew", ["install", "caddy"]);
    else if (platform === "linux") await run("apt-get", ["install", "-y", "--no-remove", "caddy"]);
    else await run("winget.exe", ["install", "--id", "CaddyServer.Caddy", "--exact", "--source", "winget", "--scope", "user", "--silent", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"]);
  } catch {
    return { ok: false, message: "Caddy installation did not complete. Check package permissions and sources (winget, brew, or apt-get). On Debian/Ubuntu an administrator can run apt-get install -y caddy. See https://caddyserver.com/docs/install." };
  }
  const after = await probeCaddy(run, platform);
  if (after.status !== "installed") return { ok: false, message: "Package manager returned success, but Caddy could not be verified in this process. Refresh PATH or verify the installation before continuing." };
  return { ok: true, message: `Caddy ${after.version} is installed. Check service status, configuration and HTTPS login before changing Gateway access.` };
}

export type ProxyHttpCheck = (url: URL, ca: string, authorization?: string) => Promise<number>;
/** Verify only TLS and the proxy's HTTP authentication; no Gateway role or readiness claims. */
export async function verifyProxy(
  request: ProxyHttpCheck,
  input: { url: string; username: string; password: string; ca: string },
): Promise<{ ok: boolean; message: string }> {
  let url: URL;
  try { url = new URL(input.url); } catch { return { ok: false, message: "Enter a valid HTTPS origin with no path, query, fragment or credentials." }; }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || !input.username || /[:\r\n]/.test(input.username) || !input.password || !input.ca.trim()) {
    return { ok: false, message: "Enter an HTTPS origin, a username without a colon or newline, a password, and the proxy's public CA certificate." };
  }
  // This endpoint is served by the generated proxy before the Gateway, so it
  // works before the Gateway switches from token to trusted-proxy auth.
  url.pathname = "/__openclaw_family_proxy_check";
  try {
    const anonymous = await request(url, input.ca);
    if (anonymous !== 401) return { ok: false, message: `Proxy check failed: anonymous request returned HTTP ${anonymous}, not 401. Do not switch Gateway authentication.` };
    const authorization = `Basic ${Buffer.from(`${input.username}:${input.password}`, "utf8").toString("base64")}`;
    const authenticated = await request(url, input.ca, authorization);
    if (authenticated !== 204) return { ok: false, message: `Proxy check failed: authenticated request returned HTTP ${authenticated}, not the expected 204. Ensure the proxy serves the Family preflight endpoint; do not switch Gateway authentication.` };
    return { ok: true, message: "HTTPS certificate and proxy HTTP authentication passed for this username. This does not prove Gateway identity, browser pairing, role restrictions, or that another device trusts the certificate; verify each after cutover and keep the rollback ready." };
  } catch {
    return { ok: false, message: "Proxy check failed: HTTPS or the connection could not be verified. Check the URL, CA certificate and proxy; do not switch Gateway authentication." };
  }
}
