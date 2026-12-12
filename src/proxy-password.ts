import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/gateway-runtime";
import type { Config } from "./types.ts";
import { validProxyPassword } from "./directory-contract.ts";
import { memberForViewer } from "./visibility.ts";
import { viewerOf } from "./week-method.ts";

type Client = GatewayRequestHandlerOptions["client"];
type Request = Pick<GatewayRequestHandlerOptions, "client" | "hasCurrentClientAuthority" | "params" | "respond">;
type Reset = (login: string, password: string, mayWrite?: () => boolean) => Promise<boolean>;

export function canResetProxyPassword(config: Config, client: Client | undefined): boolean {
  const viewer = viewerOf(client, config.accessMode);
  return !config.demo && config.accessMode === "lan" &&
    client?.connect?.scopes?.includes("operator.admin") === true &&
    viewer.kind === "person" && viewer.username !== undefined &&
    memberForViewer(config, viewer)?.role === "parent";
}

/** An operator-installed credential provider. Never expose its output, even on failure. */
export function configuredProxyPasswordReset(path = process.env.OPENCLAW_FAMILY_PASSWORD_HELPER): Reset | undefined {
  if (!path || !isAbsolute(path)) return undefined;
  return (login, password, mayWrite) => new Promise<boolean>((resolve) => {
    if (mayWrite && !mayWrite()) { resolve(false); return; }
    const child = spawn(path, [], {
      env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 15_000,
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    let inputFailed = false;
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0 && !inputFailed));
    child.stdin.once("error", () => { inputFailed = true; });
    child.stdin.end(JSON.stringify({ login, password }) + "\n");
  });
}

export function proxyPasswordMethod(config: () => Config, reset: Reset) {
  let busy = false;
  return async ({ client, hasCurrentClientAuthority, params, respond }: Request): Promise<void> => {
    const fail = (error: string) => respond(true, { ok: false, error });
    const current = config();
    if (!canResetProxyPassword(current, client) || hasCurrentClientAuthority?.() !== true) {
      fail("Sign in as a household parent with Gateway admin access.");
      return;
    }
    if (!params || typeof params !== "object" || Array.isArray(params) ||
        Object.keys(params).length !== 3 || typeof params.memberId !== "string" ||
        typeof params.expectedLogin !== "string" || typeof params.password !== "string" ||
        !validProxyPassword(params.password)) {
      fail("Use a password with at least 12 characters, at most 72 UTF-8 bytes, and no control characters.");
      return;
    }
    const { memberId, password } = params;
    const login = current.members.find((member) => member.id === memberId)?.profileId;
    if (!login || login !== params.expectedLogin) {
      fail("The saved login changed or is missing. Reload People and try again.");
      return;
    }
    if (busy) {
      fail("A password reset is already running. Try again shortly.");
      return;
    }
    busy = true;
    let ok = false;
    try {
      const mayWrite = () => {
        const latest = config();
        return hasCurrentClientAuthority?.() === true && canResetProxyPassword(latest, client) &&
          latest.members.some(member => member.id === memberId && member.profileId === login);
      };
      ok = await reset(login, password, mayWrite);
    } catch {
      // A provider may include credentials in its error. Never return or log it.
    } finally {
      busy = false;
    }
    if (ok) respond(true, { ok: true });
    else fail("The proxy did not confirm the reset. Check the identity provider before retrying.");
  };
}
