# Switching a Gateway to household LAN mode

This guide moves a household-only Gateway from a shared token to separate local sign-ins. If you already use [OpenClaw Multiplayer](https://docs.openclaw.ai/start/multiplayer), keep your authentication, default role, work profiles, DM routing and tool policy. Skip the cutover and follow the sharing steps below.

## Sharing a session with a parent

1. Choose a dedicated household agent. Run `openclaw family setup --agent HOUSEHOLD_AGENT_ID` and apply the reviewed patch. Configure sandboxing and limit the agent’s tools separately. One Gateway shares a trust boundary.
2. On hosts supporting `sessions.others: "invited"` (2026.11.5 or later), run `openclaw family access guest-preset`. It previews `household-parent` and `household-guest` without changing existing roles. Validate the JSON with `openclaw config patch --stdin --dry-run`. An administrator assigns a suitable role to a separate household profile. Preserve the existing work profile.
3. The session owner invites the parent in OpenClaw. Start with view access. Check that the invited session opens, another private session stays hidden and removing the invitation withdraws access. Grant participation only when intended. Family membership alone grants no session access.
4. For a new LAN the compatible baseline is own sessions only (`others: "none"`). On older hosts keep this setting until invitations are supported. Existing broad parent policies require manual review.

## New household LAN

When the Gateway uses trusted-proxy auth, Family Pack treats the household as LAN even if `accessMode` is unset; setting `accessMode: "lan"` makes it explicit. A device token with no device identity is refused by the Gateway before the plugin runs. After the printed LAN roles are applied, a paired device token with no verified user is refused at connect. If the host still accepts that session, the plugin treats it as a guest and shows shared calendars only. Revoke device tokens from shared and kid devices anyway: a token left behind still reaches the Gateway.

Start by printing your setup. Every step below uses its output.

```sh
openclaw family access lan --parent alex --kid riley
```

Run `openclaw family setup --install-caddy --confirm-install` as a separate step if Caddy is missing. The equivalent `openclaw family access lan --install-caddy --confirm-install` still works. On Windows this uses the user-scoped winget package. On macOS it uses Homebrew. Debian and Ubuntu use `apt-get` with configured repositories and existing package permissions. The package may start the system service. Review port use and package terms first. If permissions are missing, have an administrator install the package. Never run the Gateway as root for setup.

The installer verifies Caddy 2 and stops on an unrecognized executable. It leaves Gateway authentication, Caddy configuration, certificates and firewall rules to the operator. Run `openclaw family access caddy` to inspect reset readiness. See [Caddy installation](https://caddyserver.com/docs/install) for other platforms.

Check `caddy version` before applying the example. The [`basic_auth` directive](https://caddyserver.com/docs/caddyfile/directives/basic_auth) uses that name from Caddy 2.8 onward. The optional reset provider also requires `caddy adapt --config -` to read from standard input and the admin API to support conditional updates. We verified resets over HTTPS with 2.11.9. Debian's 2.6.2 treats `-` as a filename and fails the reset preflight. Use a compatible build before enabling resets.

## 1. List what uses the shared token

The shared token stops working in LAN mode. Write down everything that connects with it today, plus anything else you gave the token to, like a script or another computer's CLI.

```sh
openclaw devices list
# For each shared/kid device token, then repeat for its role:
openclaw devices revoke --device <id> --role <role> --password '<gateway password>'
```

## 2. Back up the config

```sh
cp "$(openclaw config file)" "$(openclaw config file).before-lan"
```

## 3. How to undo

Restore the backup and restart. The shared token works again.

```sh
cp "$(openclaw config file).before-lan" "$(openclaw config file)" && openclaw gateway restart
```

## 4. Proxy

Save the printed Caddyfile. Replace `LAN_ADDRESS` with this machine's address on your home network, like `192.168.1.20`. Use the same address in the Caddyfile and in `allowedOrigins`. If you add a port to the Caddyfile, add it to the origin too. Run `caddy hash-password --algorithm bcrypt` once for each person and paste each hash in place of its placeholder. Then load it:

```sh
caddy reload --config ./Caddyfile
```

On Windows, use the optional installation step above or the [official installation guide](https://caddyserver.com/docs/install). Family Pack does not create a Windows service or open a firewall port. `caddy reload` requires a running Caddy instance; for an initial foreground test in PowerShell, use `caddy run --config .\Caddyfile`, then run reload from another terminal if needed. A foreground process is not a persistent service.

Anything else running on this machine can sign in as any family member. Run only the proxy and the Gateway here.

Before changing Gateway authentication, validate the saved file with `caddy validate --config ./Caddyfile`, start the proxy, and verify its certificate and login from a family device. Confirm an unauthenticated request is rejected and each expected username can authenticate. A successful HTTPS page alone does not establish Gateway user identity or role restrictions. Keep the pre-LAN backup and a host-local recovery route ready; do not apply the Gateway blocks if the proxy checks fail.

From a device that can reach the proxy, the read-only preflight below checks the public CA, an anonymous 401, and an authenticated HTTP 204 on `/__openclaw_family_proxy_check`. The generated Caddyfile serves that endpoint after authentication without forwarding it to the Gateway, so the check works before the Gateway's auth mode changes. Another proxy must implement the same authenticated endpoint, or be checked manually. Run it once per username. The secret is read from the environment, not a command-line flag; avoid recording it in shell history, logs or source control. Replace the origin, username and public certificate path with your own. This command does not set up the proxy or change Gateway configuration.

```sh
read -rs -p 'Proxy password: ' OPENCLAW_FAMILY_PROXY_PASSWORD; echo
export OPENCLAW_FAMILY_PROXY_PASSWORD
openclaw family access lan --verify-proxy --proxy-url https://LAN_ADDRESS --proxy-user alex --proxy-ca ./caddy-root.crt
unset OPENCLAW_FAMILY_PROXY_PASSWORD
```

In Windows PowerShell, use the same command after securely reading the password, and remove it from the environment afterward:

```powershell
$env:OPENCLAW_FAMILY_PROXY_PASSWORD = [System.Net.NetworkCredential]::new('', (Read-Host 'Proxy password' -AsSecureString)).Password
try { openclaw family access lan --verify-proxy --proxy-url https://LAN_ADDRESS --proxy-user alex --proxy-ca .\caddy-root.crt }
finally { Remove-Item Env:OPENCLAW_FAMILY_PROXY_PASSWORD -ErrorAction SilentlyContinue }
```

The check verifies only the selected device's TLS trust and HTTP login. It does **not** verify the Gateway's forwarded identity, browser pairing, roles, or another device's certificate trust. Those require the post-cutover checks below.

## 5. Config

Save the printed Gateway config block as `family-gateway.json` and the Roles block as `family-roles.json`, with `LAN_ADDRESS` replaced the same way. Apply both:

```sh
openclaw config patch --file ./family-gateway.json && openclaw config patch --file ./family-roles.json
```

Keep `gateway.auth.password` set, because `users.setRole` uses it. Run `openclaw family access` to check. It should list nothing left to do.

## 6. Restart

```sh
openclaw gateway restart
```

## 7. Root certificate on each device

Caddy signs its own certificate, so every family phone and laptop needs Caddy's root certificate installed once, or the Family page won't load. It's `pki/authorities/local/root.crt` in Caddy's data folder. For the Caddy package on Linux, copy it out with:

```sh
sudo cp /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt ./caddy-root.crt
```

Send `caddy-root.crt` to each device and install it as a trusted certificate.

On a typical Windows user installation, Caddy's data folder is `%AppData%\Caddy`; confirm its actual storage location before copying the **public** `pki\authorities\local\root.crt`. Never distribute the CA private key. Each client must trust the certificate separately.

## 8. First sign-in

Each person opens `https://LAN_ADDRESS` (your address, like `https://192.168.1.20`) and signs in with their own username and password. Until step 9 they can only read.

## 9. `setRole`

List the profiles to find each person's id:

```sh
openclaw gateway call users.list --json
```

Then set each role with the printed line, replacing the `PROFILE_` placeholder with that id:

```sh
openclaw gateway call users.setRole --params '{"profileId":"PROFILE_alex","role":"parent"}'
```

The person gets the new role the next time they load the page.

Verify a parent and a kid in separate browser profiles or devices. Confirm the names and role-limited calendar/People views, and deny contact details to the kid. If verification fails, restore the saved config and restart instead of leaving an unverified LAN cutover active. If the trusted-proxy Gateway will not accept the local CLI during recovery, stop it through its service owner before restoring the backup; do not delete or regenerate its original token.

`openclaw family access role alex=parent` previews a Family roster change only. The roster governs family data and calendar permissions. Page writes also need host permission. `openclaw family access check` reviews linked profiles, agent restrictions, scopes and session policy. Role names can differ. Check actual invitations in OpenClaw.

## 10. Calendar approvals

For a kid’s shared-calendar changes, review the `approvals.plugin` block from setup. Choose `discordAccount` when there are several bots. A multi-agent host requires an explicit `agentId`. The filter covers all plugins on that agent. Existing approval routes require manual review. Never replace work forwarding with household targets.

Review any existing `approvals.plugin` configuration before applying the block; it is a shared Gateway setting. If the household bot uses native Discord approvals, make its `execApprovals.approvers` list parent-only as well. Setup warns about Discord forwarding destinations outside the current parent roster, about non-parents on the household bot’s configured native list, and about roster kids or guests on other native lists. It does not change Gateway settings for you.

Enable writes for the proof window, then have a kid change a shared event and confirm a parent gets the approval and the kid cannot approve it. Turn writes back off until the household is ready.

### Optional: reset a proxy password from People

The LAN proxy owns these passwords. Family Pack ships a Caddy reset provider;
there is no separate script to build or install. Resets are off by default.
They do not affect OpenClaw invites, the Gateway password, or Google/Discord
sign-in. **No Caddy?** Keep resets off, or use the external-provider option
below. Solo mode, another proxy, and unmodified LAN installs keep working.

Run `openclaw family access caddy` for a read-only check; it never installs or
reconfigures Caddy. For a compatible existing Caddy installation, run one of
these from the Gateway host:

```sh
# Native Caddy, running under the Gateway user with its private reload address:
openclaw family access caddy --caddyfile /absolute/path/to/Caddyfile --enable-resets

# Existing local Docker Caddy, using a directory bind mount:
openclaw family access caddy --caddyfile /absolute/path/to/Caddyfile \
  --caddy-container household-proxy --container-caddyfile /etc/caddy/Caddyfile \
  --enable-resets
```

This checks the Caddyfile and roster and prints a reviewable Gateway config
patch. Apply the printed JSON through OpenClaw’s config workflow to actually
enable the provider. `openclaw family access caddy --disable-resets` prints how
to remove that setting. To install missing Caddy, use its official installation
guide (or the explicitly confirmed Windows install above). The bundled reset
provider needs a Unix host; an operator-provided adapter can cover other
arrangements.

Use a dedicated, standalone Household LAN Caddyfile, owned by the Gateway
user (mode `0600`), in a directory that user can write. Use inline `basic_auth`
entries without imports and keep the Caddy admin endpoint on private loopback.
The Caddyfile must match Caddy’s running config. **Do not use `caddy run --watch`
or automation that reloads the file whenever it changes.** A watcher can bypass
Caddy’s conditional update. Avoid concurrent changes to the file or proxy
during a reset. Docker needs
`curl` inside the Caddy container, and must already be locally accessible to the Gateway user;
do not add Docker access just to enable resets. Mount the **directory that
contains the Caddyfile** (e.g. `/path/to/caddy:/etc/caddy:ro`), not the file
itself. Docker pins single-file mounts to the old inode when a file is replaced.
If migrating, back up the existing config and recreate Caddy with the directory
mount during a maintenance window, preserving its image, network, data, and
config volumes. Verify all existing logins before opting in. Family Pack refuses
single-file mounts instead of editing credentials in place.

A host operator can also run `openclaw family access caddy --reset-login LOGIN
--confirm-reset` on the configured Gateway host, piping the new password on
stdin from a secure prompt. Never pass it as a command argument. The provider
accepts only existing roster accounts and rejects surrounding whitespace in
passwords. It compares the file to the running config and sends the checked
one-account change to Caddy with an `If-Match` condition. Only after verifying
activation does it atomically replace the file. A rejected conditional update
leaves the original file in place. If the result cannot be verified, the
provider keeps private recovery material under `Caddyfile.oc-family-pack-lock`.
Verify both the active config and the login before recovering; do not remove
the lock or recovery files blindly.

Only a named roster parent with the Gateway's `operator.admin` scope can reset
an existing saved proxy login. The parent opens **People → Sign-in & linked
accounts → Reset proxy password**, generates or enters a new password, saves
it in a password manager, and selects **Set new password**. Do this over your
trusted HTTPS Household LAN URL. A reset does not revoke existing OpenClaw
connections or device tokens; verify the next sign-in in a fresh browser
profile and handle device revocation separately if needed.

For another proxy, set `OPENCLAW_FAMILY_PASSWORD_HELPER` in the **Gateway
service environment** to the absolute path of an operator-installed trusted
adapter and restart the Gateway. This legacy option is used only when the
bundled Caddy provider is not configured. Family Pack does not grant proxy
admin or Docker access. The adapter is called without arguments and with a
minimal `PATH`. It receives a single JSON object (`login` and `password`)
on stdin, followed by a newline and EOF. It must enforce its own allowlist,
find exactly one existing account, hash the password according to the proxy's
configuration, validate the update, apply it, and return exit status 0 only
when the change is active. Do not put secrets in logs, argv, or temporary
files. stdout and stderr are ignored; arrange private diagnostics without
secrets. Nonzero exit, unavailability, or a 15-second timeout is reported as
**not confirmed**, not as a rollback. Serialize and make activation
transactional at the provider; do not leave background children on timeout.
Do not give the Gateway new proxy-admin or container privileges just to use
this feature. If your proxy is managed independently and has no such adapter,
keep the option off and reset passwords at the proxy as described above.
