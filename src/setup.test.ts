import assert from "node:assert/strict";
import { test } from "node:test";
import { planAccess } from "./access.ts";
import type { GogSetupPlan } from "./gog-setup.ts";
import { runGuide } from "./setup-guide.ts";
import { PATCH_INTRO, planSetup } from "./setup.ts";

const READY: GogSetupPlan = { status: "ready", command: "gog calendar calendars --json --no-input", message: "" };
const MISSING: GogSetupPlan = { status: "missing", command: "brew install openclaw/tap/gogcli", message: "" };
const SOLO = { bind: "loopback", controlUi: { experimental: { customPlugins: true } } };
const ALEX = {
  id: "alex",
  profileId: "alex",
  displayName: "Alex P.",
  role: "parent",
  color: "#3366ff",
  devices: [{ label: "Phone", primaryMac: "AA:BB:CC:DD:EE:01", source: "unifi" }],
};

function host(config: Record<string, unknown>, gateway: unknown = SOLO) {
  return { gateway, plugins: { entries: { "oc-family-pack": { enabled: true, config } } } };
}

const complete = {
  accessMode: "lan",
  timezone: "America/Halifax",
  location: { lat: 44.65, lon: -63.57 },
  members: [ALEX],
  calendars: [{ id: "family@group.calendar.google.com", label: "Family", kind: "shared" }],
};

function checklist(text: string): string[] {
  return text.split("\n").filter((line) => /^(Access mode|Timezone|Location|Members|Calendars): /.test(line));
}

function patchOf(text: string): { plugins: { entries: { "oc-family-pack": { config: Record<string, unknown> } } } } {
  const start = text.indexOf(`${PATCH_INTRO}\n`);
  assert.notEqual(start, -1, text);
  const body = text.slice(start + PATCH_INTRO.length + 1);
  return JSON.parse(body.slice(0, body.indexOf("\n}\n") + 2));
}

test("configured alerts, briefs, and the garbage feed stay done, and a different Discord listener is left alone", () => {
  const family = "222222222222222222";
  const listener = "333333333333333333";
  const config = {
    ...complete,
    channels: { family },
    summaryChannel: "family",
    morningTime: "07:00",
    weekendPreviewTime: "16:00",
    garbageIcsUrl: "https://example.com/collection.ics",
  };
  const result = planSetup(
    {
      ...host(config),
      channels: { discord: { enabled: true, guilds: { "100000000000000001": { channels: { [listener]: { enabled: true } } } } } },
    },
    {},
    READY,
    "UTC",
  );
  assert.equal(result.ok, true);
  assert.match(result.text, /^Alerts: Done$/m);
  assert.match(result.text, /^Morning brief: Done$/m);
  assert.match(result.text, /^After-school brief: To do$/m);
  assert.match(result.text, /^Weekend preview: Done$/m);
  assert.match(result.text, /^Garbage calendar: Done$/m);
  assert.match(result.text, /afterSchoolTime 15:30/);
  assert.equal(result.text.includes(family), false);
  assert.equal(result.text.includes(listener), false);
  assert.equal(result.text.split("\n").at(-1), "Everything is set up.");
});

test("one Discord channel already on the Gateway is the alerts channel to reuse", () => {
  const listener = "333333333333333333";
  const result = planSetup(
    {
      ...host(complete),
      channels: {
        discord: { enabled: true, guilds: { "100000000000000001": { channels: { [listener]: { enabled: true }, "444444444444444444": { enabled: false } } } } },
      },
    },
    {},
    READY,
    "UTC",
  );
  assert.match(result.text, /^Alerts: To do$/m);
  assert.match(result.text, /Reuse it as `family`/);
  assert.match(result.text, new RegExp(listener));
  assert.equal(result.text.includes("444444444444444444"), false);
  assert.match(result.text, /does not add a bot token/);
  assert.equal(result.ok, true);
  const steps = [
    { name: "Alerts", done: false, optional: true as const, next: `reuse ${listener}` },
    { name: "Morning brief", done: true, optional: true as const, next: "07:00" },
  ];
  const guided = runGuide({ steps, answers: ["yes"], dryRun: true, settled: { ok: true, text: "Everything is set up." } });
  assert.equal(JSON.stringify(guided.checkpoint).includes(listener), false);
});

test("a channels key without a summary channel is reused, and several keys are listed", () => {
  const one = planSetup(host({ ...complete, channels: { family: "222222222222222222" } }), {}, READY, "UTC");
  assert.match(one.text, /^Alerts: To do$/m);
  assert.match(one.text, /summaryChannel family/);
  assert.equal(one.text.includes("222222222222222222"), false);
  const two = planSetup(host({ ...complete, channels: { family: "222222222222222222", kids: "333333333333333333" } }), {}, READY, "UTC");
  assert.match(two.text, /family, kids/);
  assert.equal(two.text.includes("222222222222222222"), false);
});

test("a finished setup lists every part as Done and passes", () => {
  const result = planSetup(host(complete), {}, READY, "UTC");
  assert.equal(result.ok, true);
  assert.deepEqual(checklist(result.text), [
    "Access mode: Done",
    "Timezone: Done",
    "Location: Done",
    "Members: Done",
    "Calendars: Done",
  ]);
  assert.equal(result.text.split("\n").at(-1), "Everything is set up.");
});

test("an empty install lists every part as To do and names the first step", () => {
  const result = planSetup({}, {}, MISSING, "America/Halifax");
  assert.equal(result.ok, false);
  assert.deepEqual(checklist(result.text).map((line) => line.split(": ")[1]), ["To do", "To do", "To do", "To do", "To do"]);
  assert.equal(result.text.split("\n").at(-1), "Next: `openclaw family access`");
});

test("the next step is the first part still to do, in checklist order", () => {
  const cases: [Record<string, unknown>, GogSetupPlan, RegExp][] = [
    [{ ...complete, timezone: undefined }, READY, /^Next: Set `timezone`, like `America\/Halifax`\. Until then the week uses this machine's time zone\.\n`openclaw config set plugins\.entries\.oc-family-pack\.config\.timezone America\/Halifax`$/m],
    [{ ...complete, location: undefined }, READY, /^Next: Add location \{ lat, lon \} to the plugin config to show local weather\.\n`openclaw config set plugins\.entries\.oc-family-pack\.config\.location '\{"lat":LAT,"lon":LON\}' --strict-json`$/m],
    [{ ...complete, members: [] }, READY, /^Next: Add at least one parent with `--parent NAME`\.$/m],
    [{ ...complete, members: [{ ...ALEX, role: "kid" }] }, READY, /^Next: Add at least one parent with `--parent NAME`\.$/m],
    [{ ...complete, calendars: [] }, READY, /^Next: `openclaw family gog`$/m],
    [complete, MISSING, /^Next: `openclaw family gog`$/m],
  ];
  for (const [config, gog, next] of cases) {
    const result = planSetup(host(config), {}, gog, "America/Halifax");
    assert.equal(result.ok, false, JSON.stringify(config));
    assert.match(result.text, next);
    assert.equal(checklist(result.text).filter((line) => line.endsWith("To do")).length, 1, result.text);
  }
});

test("a timezone counts only when the config sets it, not when the machine's zone fills it in", () => {
  const { timezone: _unset, ...config } = complete;
  assert.match(planSetup(host(config), {}, READY, "UTC").text, /^Timezone: To do$/m);
});

test("access mode reuses the access checks, including a Gateway reachable from outside", () => {
  assert.match(planSetup(host(complete, { bind: "lan" }), {}, READY, "UTC").text, /^Access mode: To do$/m);
  const outside = { ...SOLO, tailscale: { mode: "funnel" } };
  assert.match(planSetup(host(complete, outside), {}, READY, "UTC").text, /^Access mode: To do$/m);
});

test("in LAN mode a member missing from allowUsers can't sign in, and the step names them", () => {
  const gateway = lanGateway();
  const riley = { id: "riley", profileId: "riley", displayName: "Riley", role: "kid" };
  const result = planSetup(host({ ...complete, members: [ALEX, riley] }, gateway), {}, READY, "UTC");
  assert.match(result.text, /^Access mode: Done$/m);
  assert.match(result.text, /^Members: To do$/m);
  assert.match(
    result.text,
    /^Next: riley isn't in `allowUsers` yet, so they can't sign in\. Run `openclaw family access lan` again with everyone in the family, so the new list includes riley\.\n`openclaw family access lan --parent alex --kid riley`$/m,
  );
  assert.match(planSetup(host({ ...complete, members: [ALEX] }, gateway), {}, READY, "UTC").text, /^Members: Done$/m);
});

test("adding riley keeps alex exactly as written and puts riley after him", () => {
  const result = planSetup(host(complete), { kid: ["riley"] }, READY, "UTC");
  const config = patchOf(result.text).plugins.entries["oc-family-pack"].config;
  assert.deepEqual(Object.keys(config), ["members"]);
  const members = config.members as Record<string, unknown>[];
  assert.equal(JSON.stringify(members[0]), JSON.stringify(ALEX));
  assert.deepEqual(members[1], { id: "riley", profileId: "riley", displayName: "Riley", role: "kid" });
  assert.equal(members.length, 2);
  assert.ok(result.text.indexOf(PATCH_INTRO) < result.text.indexOf("{"), "the dry-run line comes before the patch");
});

test("a name already in the family is skipped by name, and a second run has no changes", () => {
  const first = planSetup(host(complete), { parent: ["alex"], kid: ["riley"] }, READY, "UTC");
  assert.match(first.text, /^alex is already set up, so that entry was left as it is\.$/m);
  const members = patchOf(first.text).plugins.entries["oc-family-pack"].config.members as unknown[];
  assert.deepEqual(members.map((member) => (member as { profileId: string }).profileId), ["alex", "riley"]);

  const second = planSetup(host({ ...complete, members }), { parent: ["alex"], kid: ["riley"] }, READY, "UTC");
  assert.equal(second.text.includes(PATCH_INTRO), false);
  assert.match(second.text, /^riley is already set up, so that entry was left as it is\.\nNo changes to make\.$/m);
  assert.equal(second.ok, true);
});

test("setup and access share the username rule and its copy", () => {
  const setup = planSetup(host(complete), { parent: ["Alex Smith"] }, READY, "UTC");
  const access = planAccess("lan", { parent: ["Alex Smith"] }, {});
  assert.equal(setup.ok, false);
  assert.equal(setup.text, access.text);
  const twice = planSetup(host(complete), { parent: ["sam"], kid: ["sam"] }, READY, "UTC");
  assert.equal(twice.text, planAccess("lan", { parent: ["sam"], kid: ["sam"] }, {}).text);
});

test("the access command keeps everyone already in allowUsers, with the role their scopes give them", () => {
  const lan = JSON.parse(/^Gateway config:\n(\{[\s\S]*?^\})$/m.exec(planAccess("lan", { parent: ["alex", "sam"], names: ["pat"] }, {}).text)?.[1] ?? "{}").gateway;
  const identityScopes = { alex: ["operator.read", "operator.write", "operator.sessions.write"], sam: ["operator.sessions.write", "operator.write", "operator.read"] };
  const gateway = { ...lan, controlUi: { ...lan.controlUi, allowedOrigins: ["https://192.168.1.20"] }, auth: { ...lan.auth, password: "x", identityScopes } };
  const riley = { id: "riley", profileId: "riley", displayName: "Riley", role: "kid" };
  const result = planSetup(host({ ...complete, members: [ALEX, riley] }, gateway), {}, READY, "UTC");
  // sam keeps parent from his scopes; pat has none, so stays the guest access made him.
  assert.match(result.text, /^`openclaw family access lan --parent alex --guest pat --kid riley --parent sam`$/m);
});

const SNOWFLAKE = "100000000000000001";

function lanGateway(extra: Record<string, unknown> = {}) {
  const text = planAccess("lan", { parent: ["alex"] }, {}).text;
  const blocks = [...text.matchAll(/^\{\n[\s\S]*?^\}$/gm)].map((match) => JSON.parse(match[0]) as { gateway: Record<string, unknown> });
  const lan = blocks[0]?.gateway ?? {};
  const roles = blocks[1]?.gateway ?? {};
  const auth = { ...(lan.auth as object), ...(roles.auth as object), password: "x" };
  return { ...lan, ...roles, controlUi: { ...(lan.controlUi as object), allowedOrigins: ["https://192.168.1.20"] }, auth, ...extra };
}

test("setup says why a configured morning brief stays quiet", () => {
  const member = { ...ALEX, discordId: SNOWFLAKE };
  const configured = { ...complete, members: [member], morningTime: "07:00" };
  const hostWithApprovals = {
    ...host(configured, lanGateway()),
    approvals: { plugin: { enabled: true, mode: "targets", targets: [{ channel: "discord", to: `user:${SNOWFLAKE}` }] } },
  };
  const result = planSetup(hostWithApprovals, {}, READY, "UTC");
  assert.match(result.text, /no parent with a Discord ID has `reminders` set to `dm` or `channel`/);
  assert.equal(result.text.split("\n").at(-1), "The checklist is complete. The morning brief stays quiet until a parent sets `reminders`.");
});

test("an opted-in parent keeps the morning brief quiet warning away", () => {
  const member = { ...ALEX, discordId: SNOWFLAKE, reminders: "dm" };
  const configured = { ...complete, members: [member], morningTime: "07:00" };
  const hostWithApprovals = {
    ...host(configured, lanGateway()),
    approvals: { plugin: { enabled: true, mode: "targets", targets: [{ channel: "discord", to: `user:${SNOWFLAKE}` }] } },
  };
  const result = planSetup(hostWithApprovals, {}, READY, "UTC");
  assert.equal(result.text.includes("no parent with a Discord ID has `reminders` set"), false);
  assert.match(result.text, /^Everything is set up\.$/m);
});

test("a Discord ID changes only that person's discordId and keeps everything else as written", () => {
  const result = planSetup(host(complete), { discord: [`alex=${SNOWFLAKE}`] }, READY, "UTC");
  const config = patchOf(result.text).plugins.entries["oc-family-pack"].config;
  assert.deepEqual(Object.keys(config), ["members"]);
  const [alex, ...rest] = config.members as Record<string, unknown>[];
  assert.equal(rest.length, 0);
  assert.equal(JSON.stringify(alex), JSON.stringify({ ...ALEX, id: "alex", discordId: SNOWFLAKE }));
  // Solo has no per-person profiles, so there is nothing to link.
  assert.equal(result.text.includes("users.linkChannelIdentity"), false);
});

test("a placeholder or a mention is refused before any patch is printed", () => {
  for (const pair of ["alex=DISCORD_ID_alex", `alex=<@${SNOWFLAKE}>`, SNOWFLAKE, `=${SNOWFLAKE}`]) {
    const result = planSetup(host(complete), { discord: [pair] }, READY, "UTC");
    assert.equal(result.ok, false);
    assert.equal(result.text, "Give each Discord ID as `--discord NAME=ID`. The ID is the number Copy User ID gives you, 17 to 20 digits long.");
  }
});

test("a Discord ID needs a person in the family, which can be someone added in the same command", () => {
  const stranger = planSetup(host(complete), { discord: [`riley=${SNOWFLAKE}`] }, READY, "UTC");
  assert.equal(stranger.text, "`riley` isn't in the family yet. Add them with `--parent`, `--kid` or `--guest` in the same command.");
  const added = planSetup(host(complete), { kid: ["riley"], discord: [`riley=${SNOWFLAKE}`] }, READY, "UTC");
  const members = patchOf(added.text).plugins.entries["oc-family-pack"].config.members as Record<string, unknown>[];
  assert.equal(JSON.stringify(members[0]), JSON.stringify(ALEX));
  assert.deepEqual(members[1], { id: "riley", profileId: "riley", displayName: "Riley", role: "kid", discordId: SNOWFLAKE });
});

test("two people can't share a Discord ID, and an ID that's already set is no change", () => {
  const withId = { ...complete, members: [{ ...ALEX, id: "alex", discordId: SNOWFLAKE }] };
  const shared = planSetup(host(withId), { kid: ["riley"], discord: [`riley=${SNOWFLAKE}`] }, READY, "UTC");
  assert.equal(shared.text, "alex and riley have the same Discord ID. Each person needs their own.");
  const twice = planSetup(host(complete), { discord: [`alex=${SNOWFLAKE}`, `alex=100000000000000002`] }, READY, "UTC");
  assert.equal(twice.text, "`alex` has more than one Discord ID. Give each person one.");
  const same = planSetup(host(withId), { discord: [`alex=${SNOWFLAKE}`] }, READY, "UTC");
  assert.match(same.text, /^No changes to make\.$/m);
  assert.equal(same.text.includes(PATCH_INTRO), false);
});

test("in LAN mode the patch is followed by the link command, never a call", () => {
  const result = planSetup(host(complete, lanGateway()), { discord: [`alex=${SNOWFLAKE}`] }, READY, "UTC");
  assert.match(
    result.text,
    /^openclaw gateway call users\.linkChannelIdentity --params '\{"profileId":"PROFILE_alex","identity":\{"channelId":"discord","accountId":"default","senderId":"100000000000000001"\}\}'$/m,
  );
  assert.match(result.text, /^Replace each PROFILE_ placeholder with that person's profile id from `users\.list`\.$/m);
  assert.match(result.text, /^Run this after they've signed in once, so their profile exists\.\nopenclaw gateway call users\.linkChannelIdentity /m);
  assert.ok(result.text.indexOf("}\n\nThen link") > result.text.indexOf(PATCH_INTRO), "the link comes after the patch, outside it");

  const one = { ...host(complete, lanGateway()), channels: { discord: { accounts: { family: {} } } } };
  assert.match(planSetup(one, { discord: [`alex=${SNOWFLAKE}`] }, READY, "UTC").text, /"accountId":"family"/);
  const two = { ...host(complete, lanGateway()), channels: { discord: { accounts: { family: {}, work: {} } } } };
  const placeholder = planSetup(two, { discord: [`alex=${SNOWFLAKE}`] }, READY, "UTC").text;
  assert.match(placeholder, /"accountId":"ACCOUNT"/);
  assert.match(placeholder, /^Replace ACCOUNT with the `channels\.discord\.accounts` entry the family uses\.$/m);
});

test("people without a Discord ID get the optional command, which never holds up setup", () => {
  const riley = { id: "riley", profileId: "riley", displayName: "Riley", role: "kid" };
  const result = planSetup(host({ ...complete, members: [{ ...ALEX, discordId: SNOWFLAKE }, riley] }), {}, READY, "UTC");
  assert.equal(result.ok, true);
  assert.match(result.text, /^`openclaw family setup --discord riley=DISCORD_ID_riley`\nOptional\. In Discord, turn on Developer Mode, then right-click the person and pick Copy User ID\.$/m);
  assert.equal(checklist(result.text).length, 5, "Discord IDs are not a checklist line");
  const everyone = planSetup(host({ ...complete, members: [{ ...ALEX, discordId: SNOWFLAKE }] }), {}, READY, "UTC");
  assert.equal(everyone.text.includes("--discord"), false);
});

test("an email is stored on the card, a bad address is not repeated, and the lines above the patch leave it out", () => {
  const address = "riley@example.com";
  const added = planSetup(host(complete), { kid: ["riley"], email: [`riley=${address}`] }, READY, "UTC");
  const before = added.text.slice(0, added.text.indexOf(PATCH_INTRO));
  assert.equal(before.includes(address), false, before);
  assert.equal(before.includes("example.com"), false, before);
  const members = patchOf(added.text).plugins.entries["oc-family-pack"].config.members as Record<string, unknown>[];
  assert.equal(members[1]?.email, address);
  assert.deepEqual(members[0], ALEX);

  const bad = planSetup(host(complete), { kid: ["riley"], email: ["riley=not-an-email"] }, READY, "UTC");
  assert.equal(bad.ok, false);
  assert.equal(bad.text.includes("not-an-email"), false, bad.text);
  assert.match(bad.text, /riley's email doesn't look right/);

  const existing = planSetup(host({ ...complete, members: [{ ...ALEX, email: address }] }), { kid: ["riley"] }, READY, "UTC");
  const prose = existing.text.slice(0, existing.text.indexOf(PATCH_INTRO));
  assert.equal(prose.includes(address), false, prose);
  const kept = patchOf(existing.text).plugins.entries["oc-family-pack"].config.members as Record<string, unknown>[];
  assert.equal(kept[0]?.email, address);

  const stranger = planSetup(host(complete), { email: ["sam=sam@example.com"] }, READY, "UTC");
  assert.match(stranger.text, /`sam` isn't in the family yet/);
  assert.equal(stranger.text.includes("sam@example.com"), false, stranger.text);
  const twice = planSetup(host(complete), { email: ["alex=a@example.com", "alex=b@example.com"] }, READY, "UTC");
  assert.match(twice.text, /`alex` has more than one email/);
  assert.equal(twice.text.includes("example.com"), false, twice.text);
});

test("setup reads only pure modules: no Gateway, process, file or network imports", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("./setup.ts", import.meta.url), "utf8");
  const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]);
  assert.deepEqual(imports.sort(), ["./access.ts", "./config.ts", "./directory.ts", "./gog-setup.ts", "./weather-ec.ts"]);
  assert.match(source, /^import type \{ GogSetupPlan \} from "\.\/gog-setup\.ts";$/m);
});

test("the login alias is the same field as profileId in setup checks", () => {
  const member = { name: "Riley", login: "riley-home", role: "kid" };
  const result = planSetup(host({ ...complete, members: [ALEX, member] }, lanGateway()), {}, READY, "UTC");
  assert.match(result.text, /^Members: To do$/m);
  assert.match(result.text, /riley-home isn't in `allowUsers`/);
  const added = planSetup(host(complete, lanGateway()), { discord: [`riley-home=${SNOWFLAKE}`] }, READY, "UTC");
  assert.equal(added.ok, false);
  assert.match(added.text, /isn't in the family yet/);
});

test("setup refuses a config the plugin would reject", () => {
  const duplicate = planSetup(host({ ...complete, members: [ALEX, { ...ALEX }] }), {}, READY, "UTC");
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.text, /needs fixing/);
  assert.match(duplicate.text, /same Control UI login|share the ID/);
});

test("setup reports a Gateway scope that does not match the roster role", () => {
  const gateway = lanGateway();
  const auth = gateway.auth as Record<string, unknown>;
  const proxy = auth.trustedProxy as Record<string, unknown>;
  const scopes = auth.identityScopes as Record<string, unknown>;
  (proxy.allowUsers as string[]).push("riley-home");
  scopes["riley-home"] = ["operator.read", "operator.write", "operator.sessions.write", "operator.approvals"];
  const riley = { name: "Riley", login: "riley-home", role: "kid" };
  const result = planSetup(host({ ...complete, members: [ALEX, riley] }, gateway), {}, READY, "UTC");
  assert.match(result.text, /^Members: To do$/m);
  assert.match(result.text, /scopes for Riley \(kid\) don't match/);
  assert.match(result.text, /openclaw family access role riley-home=kid/);
  assert.match(result.text, /`identityScopes`, `users\.setRole`, and `members\[\]\.role`/);
});

test("a complete LAN roster passes the preflight, including roles and allowUsers", () => {
  const result = planSetup(host(complete, lanGateway()), {}, READY, "UTC");
  assert.equal(result.ok, true);
  assert.deepEqual(checklist(result.text), [
    "Access mode: Done",
    "Timezone: Done",
    "Location: Done",
    "Members: Done",
    "Calendars: Done",
  ]);
  assert.match(result.text, /^Everything is set up\.$/m);
});

test("LAN setup prints the parent Discord approval targets", () => {
  const result = planSetup(host(complete, lanGateway()), { discord: [`alex=${SNOWFLAKE}`] }, READY, "UTC");
  assert.match(result.text, /"approvals": \{/);
  assert.match(result.text, /"channel": "discord"/);
  assert.match(result.text, new RegExp(`"to": "user:${SNOWFLAKE}"`));
});

test("setup warns when a member id is still derived from a name or login", () => {
  const legacy = { ...complete, members: [{ profileId: "alex", displayName: "Alex P.", role: "parent" }] };
  const result = planSetup(host(legacy), {}, READY, "UTC");
  assert.match(result.text, /Alex P\. has no explicit member id/);
  assert.match(result.text, /--materialize-ids/);
  assert.match(result.text, /^The checklist is complete\. Run `openclaw family setup --materialize-ids`/m);
});

test("an email login gets a local-part id and display name, and the hint does not print the address", () => {
  const result = planSetup(host(complete), { parent: ["sam@example.com"] }, READY, "UTC");
  const members = patchOf(result.text).plugins.entries["oc-family-pack"].config.members as Record<string, unknown>[];
  const sam = members.find((member) => member.profileId === "sam@example.com");
  assert.equal(sam?.id, "sam");
  assert.equal(sam?.displayName, "Sam");
  assert.equal(result.text.includes("--discord sam@example.com="), false);
});

test("setup validates the member-id/channel-key namespace too", () => {
  const withChannel = { ...complete, channels: { alex: "222222222222222222" } };
  const result = planSetup(host(withChannel), { kid: ["alex"] }, READY, "UTC");
  assert.equal(result.ok, false);
  assert.match(result.text, /also a member id|channel key/);
});

test("a fresh LAN config prints approval targets for the parent added in the same run", () => {
  const result = planSetup(host({}, lanGateway()), { parent: ["alex"], discord: [`alex=${SNOWFLAKE}`] }, READY, "UTC");
  assert.match(result.text, /"approvals": \{/);
  assert.match(result.text, new RegExp(`"to": "user:${SNOWFLAKE}"`));
});

test("an extra operator.admin scope still counts as a parent", () => {
  const gateway = lanGateway();
  const scopes = (gateway.auth as Record<string, unknown>).identityScopes as Record<string, string[]>;
  scopes.alex = [...(scopes.alex ?? []), "operator.admin"];
  const result = planSetup(host(complete, gateway), {}, READY, "UTC");
  assert.match(result.text, /^Members: Done$/m);
});

test("setup refuses a malformed location through the plugin parser", () => {
  const result = planSetup(host({ ...complete, location: { lat: 44.65 } }), {}, READY, "UTC");
  assert.equal(result.ok, false);
  assert.match(result.text, /needs fixing/);
  assert.match(result.text, /location\.lon/);
});

test("calendar owners are checked against member ids, not logins", () => {
  const member = { id: "alex", login: "alex@example.com", name: "Alex", role: "parent" };
  const hostConfig = {
    ...complete,
    members: [member],
    calendars: [{ id: "alex@example.com", label: "Alex", kind: "personal", owners: ["alex"] }],
  };
  const result = planSetup(host(hostConfig, lanGateway()), {}, READY, "UTC");
  assert.match(result.text, /^Calendars: Done$/m);
});

test("setup recognizes an approvals block that is already applied", () => {
  const member = { ...ALEX, discordId: SNOWFLAKE };
  const configured = { ...complete, members: [member] };
  const hostWithApprovals = {
    ...host(configured, lanGateway()),
    approvals: { plugin: { enabled: true, mode: "targets", targets: [{ channel: "discord", to: `user:${SNOWFLAKE}` }] } },
  };
  const result = planSetup(hostWithApprovals, {}, READY, "UTC");
  assert.equal(result.ok, true);
  assert.equal(result.text.includes("Gateway plugin approvals:"), false);
  assert.match(result.text, /^Everything is set up\.$/m);
});

test("setup still prints the approvals block when a target or account is missing", () => {
  const member = { ...ALEX, discordId: SNOWFLAKE };
  const missingTarget = { ...complete, members: [member] };
  const noTargets = { ...host(missingTarget, lanGateway()), approvals: { plugin: { enabled: true, mode: "targets", targets: [] } } };
  assert.match(planSetup(noTargets, {}, READY, "UTC").text, /Gateway plugin approvals:/);
  const wrongAccount = { ...complete, discordAccount: "family", members: [member] };
  const wrongAccountHost = {
    ...host(wrongAccount, lanGateway()),
    approvals: { plugin: { enabled: true, mode: "targets", targets: [{ channel: "discord", to: `user:${SNOWFLAKE}` }] } },
  };
  assert.match(planSetup(wrongAccountHost, {}, READY, "UTC").text, /Gateway plugin approvals:/);
});

const MULTI_AGENTS = { list: [{ id: "coding", default: true }, { id: "household" }] };
const MULTI_BOTS = { discord: { accounts: { default: {}, family: {} } } };
const PARENT_WITH_DISCORD = { ...ALEX, discordId: SNOWFLAKE };
const PARENT_TARGET = { channel: "discord", to: `user:${SNOWFLAKE}`, accountId: "family" };

function approvalPatch(text: string) {
  const start = text.indexOf('{\n  "approvals":');
  assert.notEqual(start, -1, text);
  const body = text.slice(start);
  return JSON.parse(body.slice(0, body.indexOf("\n}\n") + 2)).approvals.plugin;
}

test("setup gives no plugin forwarding patch until the household Discord account is chosen", () => {
  const fixture = {
    ...host({ ...complete, agentId: "household", members: [PARENT_WITH_DISCORD] }, lanGateway()),
    agents: MULTI_AGENTS,
    channels: MULTI_BOTS,
    approvals: { plugin: { enabled: true, mode: "targets", targets: [{ channel: "discord", to: PARENT_TARGET.to }] } },
  };
  const result = planSetup(fixture, {}, READY, "UTC");
  assert.equal(result.ok, false);
  assert.match(result.text, /More than one Discord account is configured/);
  assert.match(result.text, /config\.discordAccount/);
  assert.doesNotMatch(result.text, /"approvals":/);
});

test("setup requires a household agent for multi-agent forwarding even if the host has a default agent", () => {
  const fixture = {
    ...host({ ...complete, discordAccount: "family", members: [PARENT_WITH_DISCORD] }, lanGateway()),
    agents: MULTI_AGENTS,
    channels: MULTI_BOTS,
  };
  const missing = planSetup(fixture, {}, READY, "UTC");
  assert.equal(missing.ok, false);
  assert.match(missing.text, /setup --agent AGENT_ID/);
  assert.doesNotMatch(missing.text, /"approvals":/);

  const chosen = planSetup(fixture, { agent: "household" }, READY, "UTC");
  assert.equal(patchOf(chosen.text).plugins.entries["oc-family-pack"].config.agentId, "household");
  assert.deepEqual(approvalPatch(chosen.text), {
    enabled: true, mode: "targets", agentFilter: ["household"], targets: [PARENT_TARGET],
  });
});

test("a single named Discord account is explicit in the patch, even when named default", () => {
  const fixture = {
    ...host({ ...complete, members: [PARENT_WITH_DISCORD] }, lanGateway()),
    channels: { discord: { accounts: { default: {} } } },
  };
  const result = planSetup(fixture, {}, READY, "UTC");
  assert.deepEqual(approvalPatch(result.text).targets, [{ ...PARENT_TARGET, accountId: "default" }]);
});

test("setup can use one account-wide binding but won't infer an agent from a room or conflicting bindings", () => {
  const fixture = {
    ...host({ ...complete, discordAccount: "family", members: [PARENT_WITH_DISCORD] }, lanGateway()),
    agents: { list: [{ id: "coding" }, { id: "household" }] },
    channels: MULTI_BOTS,
  };
  const match = { channel: "discord", accountId: "family" };
  const binding = { agentId: "household", match };
  const exact = planSetup({ ...fixture, bindings: [binding] }, {}, READY, "UTC");
  assert.match(exact.text, /^Agent: Done$/m);
  assert.deepEqual(approvalPatch(exact.text).agentFilter, ["household"]);

  for (const bindings of [
    [{ ...binding, match: { ...match, guildId: SNOWFLAKE } }],
    [binding, { agentId: "coding", match }],
    [binding, { agentId: "coding", match: { ...match, guildId: SNOWFLAKE } }],
    [binding, { agentId: "coding", match: { ...match, accountId: "*", guildId: SNOWFLAKE } }],
    [{ ...binding, type: "acp" }],
  ]) {
    const result = planSetup({ ...fixture, bindings }, {}, READY, "UTC");
    assert.doesNotMatch(result.text, /"approvals":/);
    assert.match(result.text, /setup --agent AGENT_ID/);
  }
});

test("a binding for an inferred Discord account does not choose the runtime household agent", () => {
  const fixture = {
    ...host({ ...complete, members: [PARENT_WITH_DISCORD] }, lanGateway()),
    agents: { list: [{ id: "coding" }, { id: "household" }] },
    channels: { discord: { accounts: { family: {} } } },
    bindings: [{ agentId: "household", match: { channel: "discord", accountId: "family" } }],
  };
  const result = planSetup(fixture, {}, READY, "UTC");
  assert.match(result.text, /^Agent: To do$/m);
  assert.doesNotMatch(result.text, /"approvals":/);
});

test("setup flags stale Discord recipients in forwarding and the household bot's inherited native list", () => {
  const oldId = "100000000000000004";
  const fixture = {
    ...host({ ...complete, discordAccount: "family", members: [PARENT_WITH_DISCORD] }, lanGateway()),
    channels: { discord: {
      execApprovals: { approvers: [SNOWFLAKE, oldId] },
      accounts: { family: {}, coding: { execApprovals: { approvers: [oldId] } } },
    } },
    approvals: { plugin: { enabled: true, mode: "targets", targets: [PARENT_TARGET, { ...PARENT_TARGET, to: `user:${oldId}` }] } },
  };
  const result = planSetup(fixture, {}, READY, "UTC");
  assert.match(result.text, /channels\.discord\.execApprovals\.approvers.*not on the current parent roster/);
  assert.match(result.text, /approvals\.plugin\.targets.*outside the current parent roster/);
  assert.doesNotMatch(result.text, /accounts\.coding\.execApprovals/);
  assert.ok(!result.text.includes(oldId));
});

test("setup only treats the exact household agent filter as applied on shared Gateways", () => {
  const fixture = {
    ...host({ ...complete, discordAccount: "family", agentId: "household", members: [PARENT_WITH_DISCORD] }, lanGateway()),
    agents: MULTI_AGENTS,
    channels: MULTI_BOTS,
  };
  const exact = { enabled: true, mode: "targets", targets: [PARENT_TARGET], agentFilter: ["household"] };
  for (const agentFilter of [undefined, [], ["coding"], ["household", "coding"]]) {
    const result = planSetup({ ...fixture, approvals: { plugin: { ...exact, agentFilter } } }, {}, READY, "UTC");
    assert.equal(result.ok, false);
    assert.deepEqual(approvalPatch(result.text), exact);
  }
  const result = planSetup({ ...fixture, approvals: { plugin: exact } }, {}, READY, "UTC");
  assert.equal(result.ok, true);
  assert.doesNotMatch(result.text, /Gateway plugin approvals:/);
});

test("setup uses the updated Discord ID for approvals when a parent's ID changes", () => {
  const fixture = host({ ...complete, members: [PARENT_WITH_DISCORD] }, lanGateway());
  const replacement = "100000000000000002";
  const result = planSetup(fixture, { discord: [`alex=${replacement}`] }, READY, "UTC");
  assert.deepEqual(approvalPatch(result.text).targets, [{ channel: "discord", accountId: "default", to: `user:${replacement}` }]);
});

test("setup flags kids and guests in active native approver lists without adding them to plugin targets", () => {
  const kidId = "100000000000000002";
  const guestId = "100000000000000003";
  const members = [
    PARENT_WITH_DISCORD,
    { id: "riley", displayName: "Riley", role: "kid", discordId: kidId },
    { id: "casey", displayName: "Casey", role: "guest", discordId: guestId },
  ];
  const fixture = {
    ...host({ ...complete, discordAccount: "family", members }, lanGateway()),
    channels: { discord: {
      execApprovals: { approvers: [`discord:<@!${kidId}>`] },
      accounts: {
        default: { execApprovals: { approvers: [SNOWFLAKE] } },
        family: { execApprovals: { enabled: true, approvers: [`user:${guestId}`] } },
        disabled: { execApprovals: { enabled: false, approvers: [kidId] } },
      },
    } },
  };
  const result = planSetup(fixture, {}, READY, "UTC");
  const warnings = result.text.split("\n").filter((line) => line.startsWith("Warning:"));
  assert.equal(warnings.length, 2);
  assert.match(warnings[0] ?? "", /channels\.discord\.execApprovals\.approvers/);
  assert.match(warnings[1] ?? "", /channels\.discord\.accounts\.family\.execApprovals\.approvers/);
  assert.deepEqual(approvalPatch(result.text).targets, [PARENT_TARGET]);
  assert.ok(!result.text.includes(kidId) && !result.text.includes(guestId));
});

test("a trusted-proxy Gateway that omits accessMode is treated as LAN", () => {
  const { accessMode: _ignored, ...withoutMode } = complete;
  const result = planSetup(host(withoutMode, lanGateway()), {}, READY, "UTC");
  assert.equal(result.ok, true);
  assert.equal(result.text.includes("accessMode"), false);
});

test("when multiple agents exist without a default, setup asks for agentId and --agent prints the patch", () => {
  const multiHost = {
    ...host(complete, lanGateway()),
    agents: { list: [{ id: "coding" }, { id: "household" }] },
  };
  const missing = planSetup(multiHost, {}, READY, "UTC");
  assert.equal(missing.ok, false);
  assert.match(missing.text, /^Agent: To do$/m);
  assert.match(missing.text, /OpenClaw has more than one agent \(coding, household\)/);
  assert.match(missing.text, /openclaw config set plugins\.entries\.oc-family-pack\.config\.agentId coding/);

  const bad = planSetup(multiHost, { agent: "unknown" }, READY, "UTC");
  assert.equal(bad.ok, false);
  assert.match(bad.text, /`unknown` is not one of the configured agents \(coding, household\)\./);

  const patched = planSetup(multiHost, { agent: "household" }, READY, "UTC");
  assert.equal(patched.ok, false);
  assert.equal(patchOf(patched.text).plugins.entries["oc-family-pack"].config.agentId, "household");

  const configured = {
    ...host({ ...complete, agentId: "household" }, lanGateway()),
    agents: { list: [{ id: "coding" }, { id: "household" }] },
  };
  const done = planSetup(configured, {}, READY, "UTC");
  assert.equal(done.ok, true);
  assert.match(done.text, /^Agent: Done$/m);

  const explicit = {
    ...host(complete, lanGateway()),
    agents: {
      ownership: "explicit",
      defaults: { systemAgent: { agentId: "hopper" } },
      list: [{ id: "coding" }, { id: "hopper" }],
    },
  };
  assert.match(planSetup(explicit, {}, READY, "UTC").text, /^Agent: Done$/m);

  const emptyRoster = { ...host(complete, lanGateway()), agents: { entries: {} } };
  const rejected = planSetup(emptyRoster, { agent: "hopper" }, READY, "UTC");
  assert.equal(rejected.ok, false);
  assert.match(rejected.text, /not one of the configured agents \(none\)/);
});
