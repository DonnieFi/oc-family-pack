import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "./config.ts";
import { familyWeek } from "./handlers.ts";
import type { WeekPayload } from "./types.ts";
import { canEditFor, canEditOf, viewerOf, weekMethod } from "./week-method.ts";
import { grantHolder } from "./grant.ts";

type Client = NonNullable<Parameters<typeof viewerOf>[0]>;
const client = (fields: Record<string, unknown>) => fields as unknown as Client;
// Shapes as the published 2026.9.7 host builds them: authPolicy carries only
// generation and verifiedIdentity, never an authMethod.
const proxied = (username: string) =>
  client({ usesSharedGatewayAuth: true, authenticatedUserId: username, authPolicy: { generation: "g", verifiedIdentity: username } });
const TOKEN = client({ usesSharedGatewayAuth: true, authPolicy: { generation: "g" } });

test("the shared secret with no signed-in user is the owner; an attested user is that person", () => {
  assert.deepEqual(viewerOf(TOKEN), { kind: "owner" });
  assert.deepEqual(viewerOf(client({ usesSharedGatewayAuth: true, isDeviceTokenAuth: true, authPolicy: { generation: "g" } })), { kind: "owner" });
  assert.deepEqual(viewerOf(proxied("alex")), { kind: "person", username: "alex" });
  assert.deepEqual(viewerOf(proxied("Alex")), { kind: "person", username: "alex" });
  assert.deepEqual(viewerOf(proxied("  Alex  ")), { kind: "person", username: "alex" });
  assert.deepEqual(viewerOf(client({ usesSharedGatewayAuth: false, authenticatedUserId: "alex" })), { kind: "person", username: "alex" });
  assert.deepEqual(
    viewerOf(client({ authenticatedUserId: "alex", authenticatedUserProfile: { profileId: " profile-alex " } })),
    { kind: "person", username: "alex", gatewayProfileId: "profile-alex" },
  );
  assert.deepEqual(viewerOf(client({ authenticatedUserProfile: { profileId: "profile-alex" } })), {
    kind: "person",
    username: undefined,
  });
  assert.deepEqual(viewerOf(client({ usesSharedGatewayAuth: true, isDeviceTokenAuth: true }), "lan"), {
    kind: "person",
    username: undefined,
  });
  // This host attaches gateway-owner to a device token that has no login.
  assert.deepEqual(
    viewerOf(client({
      usesSharedGatewayAuth: true,
      isDeviceTokenAuth: true,
      authenticatedUserProfile: { profileId: "gateway-owner", displayName: "Gateway owner", hasAvatar: false, updatedAt: 1 },
    })),
    { kind: "owner" },
  );
  assert.deepEqual(
    viewerOf(client({ usesSharedGatewayAuth: true, authenticatedUserId: "alex", authenticatedUserProfile: { profileId: "profile-alex" } })),
    { kind: "person", username: "alex", gatewayProfileId: "profile-alex" },
  );
  // preparedSessionProfile is a lifecycle recipient, not a sign-in identity.
  assert.deepEqual(viewerOf(client({ usesSharedGatewayAuth: true, preparedSessionProfile: { profileId: "alex" } })), { kind: "owner" });
  for (const other of [
    client({ usesSharedGatewayAuth: false, authPolicy: { generation: "g" } }),
    // A CLI-paired device token is not shared auth, so it is a guest.
    client({ usesSharedGatewayAuth: false, isDeviceTokenAuth: true, authPolicy: { generation: "g" } }),
    client({ usesSharedGatewayAuth: true, authenticatedUserId: "" }),
    client({ usesSharedGatewayAuth: true, authenticatedUserId: "  " }),
    // An authMethod is not part of the published client; it never makes an owner.
    client({ usesSharedGatewayAuth: false, authPolicy: { generation: "g", authMethod: "token" } }),
    client({}),
    null,
  ]) {
    assert.deepEqual(viewerOf(other), { kind: "person", username: undefined }, JSON.stringify(other));
  }
});

const config = parseConfig({ demo: true, timezone: "America/Toronto" });
const method = weekMethod(
  familyWeek(config, { now: () => Date.parse("2026-09-30T16:00:00Z"), fetchWeather: async () => new Response("", { status: 503 }) }),
  config,
);

async function call(params: Record<string, unknown>, who: Client) {
  let reply: { ok: boolean; payload: unknown; error: { code?: string } | undefined } | undefined;
  await method({ params, client: who, respond: (ok, payload, error) => (reply = { ok, payload, error }) });
  assert.ok(reply, "the method never responded");
  return reply;
}
const labels = async (who: Client) => {
  const reply = await call({ start: "2026-10-01" }, who);
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  return (reply.payload as WeekPayload).calendars.map((calendar) => calendar.label).sort();
};
const EVERYTHING = ["Alex", "Family", "Jordan", "Riley", "Sam", "School"];

test("a kid's family.week has shared, school and their own calendars only", async () => {
  assert.deepEqual(await labels(proxied("riley")), ["Family", "Riley", "School"]);
});

test("a parent and the token owner get the whole household", async () => {
  assert.deepEqual(await labels(proxied("alex")), EVERYTHING);
  assert.deepEqual(await labels(TOKEN), EVERYTHING);
  assert.deepEqual(
    await labels(client({
      usesSharedGatewayAuth: true,
      isDeviceTokenAuth: true,
      authenticatedUserProfile: { profileId: "gateway-owner", displayName: "Gateway owner", hasAvatar: false, updatedAt: 1 },
    })),
    EVERYTHING,
  );
});

test("a session with neither the shared secret nor a signed-in user sees shared calendars only", async () => {
  assert.deepEqual(await labels(client({ usesSharedGatewayAuth: false, authPolicy: { generation: "g" } })), ["Family"]);
});

test("a forged member id in the params is refused, not used", async () => {
  for (const forged of [{ profileId: "alex" }, { viewer: { kind: "owner" } }, { start: "2026-10-01", username: "alex" }]) {
    const reply = await call(forged, proxied("riley"));
    assert.equal(reply.ok, false, JSON.stringify(forged));
    assert.equal(reply.error?.code, "INVALID_REQUEST");
  }
});

test("a start outside what Family can show is a request error", async () => {
  const reply = await call({ start: "9999-12-31" }, TOKEN);
  assert.equal(reply.ok, false);
  assert.equal(reply.error?.code, "INVALID_REQUEST");
});

test("edit controls follow the connection's granted scopes only; the read-only notice needs both edit rights and a read-only grant", async () => {
  assert.equal(canEditOf(client({ connect: { scopes: ["operator.read", "operator.write"] } })), true);
  assert.equal(canEditOf(client({ connect: { scopes: ["operator.admin"] } })), true);
  for (const other of [client({ connect: { scopes: ["operator.read"] } }), client({ connect: {} }), client({}), null as unknown as Client]) {
    assert.equal(canEditOf(other), false, JSON.stringify(other));
  }
  const live = parseConfig({ timezone: "America/Toronto", calendars: [] });
  const flags = async (canEdit: boolean, grant: "read-only" | "read-write", demo = false) => {
    const week = await familyWeek(demo ? config : live, { now: () => Date.parse("2026-09-30T16:00:00Z"), fetchWeather: async () => new Response("", { status: 503 }), grant: grantHolder(grant) })(
      {},
      { kind: "owner" },
      canEdit,
    );
    return [week.canEdit, week.calendarsReadOnly];
  };
  assert.deepEqual(await flags(true, "read-write"), [true, false]);
  assert.deepEqual(await flags(true, "read-only"), [true, true]);
  assert.deepEqual(await flags(false, "read-only"), [false, false]);
  assert.deepEqual(await flags(true, "read-only", true), [false, false]);
});

test("edit controls require the roster parent role, not only operator.write", () => {
  const demo = parseConfig({ demo: true, timezone: "UTC" });
  const alex = client({ authenticatedUserId: "alex", connect: { scopes: ["operator.write"] } });
  const riley = client({ authenticatedUserId: "riley", connect: { scopes: ["operator.write"] } });
  assert.equal(canEditFor(demo, alex), true);
  assert.equal(canEditFor(demo, riley), false);
});

test("a stale host login or profile cannot retain parent editing rights", () => {
  const config = parseConfig({ accessMode: "lan", members: [
    { id: "alex", name: "Alex", role: "parent", profileId: "alex", gatewayProfileId: "profile-alex" },
    { id: "riley", name: "Riley", role: "kid", profileId: "riley", gatewayProfileId: "profile-riley" },
  ] });
  const edit = (authenticatedUserId: string, profileId: string) => canEditFor(config,
    client({ authenticatedUserId, authenticatedUserProfile: { profileId }, connect: { scopes: ["operator.write"] } }));
  assert.equal(edit("alex", "profile-alex"), true);
  assert.equal(edit("unknown", "profile-alex"), false);
  assert.equal(edit(" ", "profile-alex"), false);
  assert.equal(edit("alex", "stale"), false);
  assert.equal(edit("riley", "profile-alex"), false);
});
