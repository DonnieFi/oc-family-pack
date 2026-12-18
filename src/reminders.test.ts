import assert from "node:assert/strict";
import { freshStore } from "../scripts/test-store.ts";
import { test } from "node:test";
import type { DeliveryOutcome, DeliveryTarget, DiscordMessage } from "./discord-delivery.ts";
import { parseConfig } from "./config.ts";
import { reminderRequester, reminderTick, reminderTool, setReminderMode } from "./reminders.ts";
import type { ReadEvent } from "./schedule.ts";
import type { FamilyStore } from "./store.ts";
import type { Config } from "./types.ts";
import { localTime } from "./week.ts";

const TZ = "America/Halifax";
const at = (date: string, hours: number) => localTime(date, hours, TZ);
const CONFIG: Config = {
  timezone: TZ,
  demo: false,
  gogPath: "gog",
  writes: "off",
  calendars: [{ key: "c0", id: "demo-alex", label: "Alex", kind: "personal", owners: ["alex", "riley"] }],
  channels: { family: "222222222222222222" },
  summaryChannel: "family",
  reminderLeadMinutes: [15],
  quietHours: { startHour: 22, endHour: 7 },
  members: [
    { id: "alex", profileId: "alex", displayName: "Alex", role: "parent", discordId: "333333333333333333", devices: [], reminders: "dm" },
    { id: "sam", profileId: "sam", displayName: "Sam", role: "parent", discordId: "444444444444444444", devices: [], reminders: "dm" },
    { id: "riley", profileId: "riley", displayName: "Riley", role: "kid", discordId: "555555555555555555", devices: [], reminders: "channel" },
    { id: "jordan", profileId: "jordan", displayName: "Jordan", role: "kid", devices: [], reminders: "off" },
  ],
};

const START = new Date(at("2026-10-14", 10)).toISOString();
const EVENT: ReadEvent = {
  id: "c0/evt-1",
  title: "Dentist",
  start: START,
  end: new Date(Date.parse(START) + 30 * 60_000).toISOString(),
  allDay: false,
  calendarKey: "c0",
  google: { eventId: "evt-1", updated: "2026-10-01T12:00:00.000Z" },
};

type Call = { target: DeliveryTarget; key: string; text?: string };
const SENT: DeliveryOutcome = { status: "sent", receipt: { messageIds: ["1"], sentAt: 1 } };

function rig(store: FamilyStore, answer: (key: string) => DeliveryOutcome = () => SENT) {
  const calls: Call[] = [];
  const deps = {
    config: CONFIG,
    store: () => store,
    deliver: async (target: DeliveryTarget, messages: readonly DiscordMessage[], key: string) => {
      calls.push({ target, key, ...(messages[0]?.text ? { text: messages[0].text } : {}) });
      return answer(key);
    },
    readCalendars: async () => ({ status: "ok" as const, data: [EVENT], warnings: [] }),
    log: () => {},
  };
  return { deps, calls };
}

test("a member with no reminder mode does not receive a reminder", async () => {
  const store = await freshStore();
  const { deps, calls } = rig(store);
  deps.config = { ...CONFIG, members: CONFIG.members.map(({ reminders: _reminders, ...member }) => member) };
  await reminderTick(deps, at("2026-10-14", 9.75));
  assert.deepEqual(calls, []);
});

test("one reminder per owner, and a restart does not send it again", async () => {
  const store = await freshStore();
  const first = rig(store);
  await reminderTick(first.deps, at("2026-10-14", 9.75));
  const restarted = rig(store);
  await reminderTick(restarted.deps, at("2026-10-14", 9.76));
  assert.deepEqual(
    first.calls.map((call) => [call.key, call.target]),
    [
      [`reminder:c0/evt-1:15:${EVENT.google!.updated}:alex`, { member: "alex" }],
      [`reminder:c0/evt-1:15:${EVENT.google!.updated}:riley`, { channel: "family" }],
    ],
  );
  assert.equal(first.calls[1]!.text, "<@555555555555555555> — You have something scheduled in 15 minutes. Check your calendar for details.");
  assert.equal(restarted.calls.length, 0);
  assert.equal(first.calls.some((call) => call.key.includes("jordan")), false);
});

test("a quiet-hours reminder is delivered at the end of the window and not before", async () => {
  const store = await freshStore();
  const earlyStart = new Date(at("2026-10-14", 7.25)).toISOString();
  const early: ReadEvent = { ...EVENT, start: earlyStart, end: new Date(Date.parse(earlyStart) + 30 * 60_000).toISOString() };
  const held = rig(store);
  held.deps.config = { ...CONFIG, reminderLeadMinutes: [30] };
  held.deps.readCalendars = async () => ({ status: "ok", data: [early], warnings: [] });
  await reminderTick(held.deps, at("2026-10-14", 6.75));
  assert.equal(held.calls.length, 0);
  await reminderTick(held.deps, at("2026-10-14", 7));
  assert.equal(held.calls.length, 2);
  const again = rig(store);
  again.deps.config = held.deps.config;
  again.deps.readCalendars = held.deps.readCalendars;
  await reminderTick(again.deps, at("2026-10-14", 7.1));
  assert.equal(again.calls.length, 0);
});

test("a person can change their own mode, a parent can change a kid's, and a kid cannot change a parent", async () => {
  const store = await freshStore();
  const alex = CONFIG.members[0]!;
  const riley = CONFIG.members[2]!;
  const self = await setReminderMode(store, CONFIG.members, { from: "discord", member: riley }, "me", "off");
  assert.equal(self.ok, true);
  assert.match(self.text, /Riley/);
  const parent = await setReminderMode(store, CONFIG.members, { from: "discord", member: alex }, "riley", "dm");
  assert.equal(parent.ok, true);
  const kid = await setReminderMode(store, CONFIG.members, { from: "discord", member: riley }, "alex", "off");
  assert.equal(kid.ok, false);
  assert.equal((await store.reminderModes()).riley, "dm");
  assert.equal((await store.reminderModes()).alex, undefined);
});

test("a member with no Discord is skipped, not retried every tick", async () => {
  const store = await freshStore();
  const jordan = { id: "jordan", profileId: "jordan", displayName: "Jordan", role: "kid" as const, devices: [], reminders: "dm" as const };
  const config: Config = {
    ...CONFIG,
    members: [...CONFIG.members.filter((member) => member.id !== "jordan"), jordan],
    calendars: [{ ...CONFIG.calendars[0]!, owners: ["jordan"] }],
  };
  const rigged = rig(store);
  rigged.deps.config = config;
  await reminderTick(rigged.deps, at("2026-10-14", 9.75));
  await reminderTick(rigged.deps, at("2026-10-14", 9.76));
  assert.deepEqual(rigged.calls, []);
  assert.deepEqual(await store.latestDelivery(), undefined);
});

test("channel mode still works for a member with no Discord id, as a plain name", async () => {
  const store = await freshStore();
  const jordan = { id: "jordan", profileId: "jordan", displayName: "Jordan", role: "kid" as const, devices: [], reminders: "channel" as const };
  const config: Config = {
    ...CONFIG,
    members: [...CONFIG.members.filter((member) => member.id !== "jordan"), jordan],
    calendars: [{ ...CONFIG.calendars[0]!, owners: ["jordan"] }],
  };
  const rigged = rig(store);
  rigged.deps.config = config;
  await reminderTick(rigged.deps, at("2026-10-14", 9.75));
  assert.equal(rigged.calls.length, 1);
  assert.deepEqual(rigged.calls[0]?.target, { channel: "family" });
  assert.match(rigged.calls[0]?.text ?? "", /Jordan/);
});

test("a reminder mode that cannot deliver is refused instead of confirmed", async () => {
  const store = await freshStore();
  const parent = { from: "tool" as const, senderIsOwner: true };
  const dm = await setReminderMode(store, CONFIG.members, parent, "jordan", "dm");
  assert.equal(dm.ok, false);
  assert.match(dm.text, /no Discord id/);
  const channel = await setReminderMode(store, CONFIG.members, parent, "jordan", "channel", { summaryChannel: false });
  assert.equal(channel.ok, false);
  assert.match(channel.text, /No brief channel/);
  assert.deepEqual(await store.reminderModes(), {});
  assert.equal((await setReminderMode(store, CONFIG.members, parent, "jordan", "channel")).ok, true);
  assert.equal((await setReminderMode(store, CONFIG.members, parent, "jordan", "off")).ok, true);
});

test("a reminder already sent under an older wire id is not sent again after the copies merge", async () => {
  const store = await freshStore();
  const updated = EVENT.google!.updated;
  assert.ok(updated);
  const later: ReadEvent = { ...EVENT, id: "c1/evt-later", calendarKey: "c1", google: { eventId: "evt-later", updated } };
  const earlier: ReadEvent = { ...EVENT, id: "c0/evt-earlier", calendarKey: "c0", google: { eventId: "evt-earlier", updated } };
  const config: Config = {
    ...CONFIG,
    calendars: [
      { key: "c0", id: "demo-alex", label: "Alex", kind: "personal", owners: ["alex", "sam"] },
      { key: "c1", id: "demo-sam", label: "Sam", kind: "personal", owners: ["alex", "sam"] },
    ],
  };
  const first = rig(store);
  first.deps.config = config;
  first.deps.readCalendars = async () => ({ status: "ok", data: [later], warnings: [] });
  await reminderTick(first.deps, at("2026-10-14", 9.75));
  assert.deepEqual(
    first.calls.map((call) => call.key),
    [`reminder:c1/evt-later:15:${updated}:alex`, `reminder:c1/evt-later:15:${updated}:sam`],
  );
  const merged = rig(store);
  merged.deps.config = config;
  merged.deps.readCalendars = async () => ({ status: "ok", data: [earlier, later], warnings: [] });
  await reminderTick(merged.deps, at("2026-10-14", 9.76));
  assert.deepEqual(merged.calls, []);
});

test("a legacy email-login member keeps the reminder rows saved under that id", async () => {
  const store = await freshStore();
  const config = parseConfig({
    timezone: "America/Halifax",
    members: [{ name: "Alex", login: "alex@example.com", role: "parent", discordId: "333333333333333333", reminders: "dm" }],
    calendars: [{ id: "alex@example.com", label: "Alex", kind: "personal", owners: ["alex@example.com"] }],
  });
  assert.equal(config.members[0]?.id, "alex@example.com");
  await store.appendReminderMode("alex@example.com", "off");
  const rigged = rig(store);
  rigged.deps.config = config;
  await reminderTick(rigged.deps, at("2026-10-14", 9.75));
  assert.deepEqual(rigged.calls, []);
});

test("Home Assistant voice callers cannot change reminder delivery even with senderIsOwner or stripped messageChannel", async () => {
  const store = await freshStore();
  const config = parseConfig({
    timezone: TZ,
    members: [
      { id: "alex", name: "Alex", role: "parent", discordId: "111111111111111111", haUserId: "ha-alex-1", speakerId: "alex", reminders: "off" },
      { id: "riley", name: "Riley", role: "kid", discordId: "222222222222222222", haUserId: "ha-riley-2", speakerId: "riley", reminders: "off" },
    ],
  });
  const haSessionKey = "agent:family:openclaw-home-assistant:" + "c".repeat(64);
  for (const facts of [
    { channel: "openclaw-home-assistant", senderId: "ha_user:ha-alex-1", senderIsOwner: true },
    { channel: undefined, sessionKey: haSessionKey, senderId: "ha_user:ha-alex-1", senderIsOwner: true },
    { channel: "   ", sessionKey: haSessionKey, senderId: "speaker:riley", senderIsOwner: true },
  ]) {
    assert.equal(reminderRequester(config.members, facts).from, "voice");
    const tool = reminderTool(config, () => store, facts);
    const out = await tool.execute("call", { member: "alex", mode: "dm" });
    assert.equal(out.details.status, "refused");
    const selfOut = await tool.execute("call", { member: "me", mode: "dm" });
    assert.equal(selfOut.details.status, "refused");
  }
  assert.deepEqual(await store.reminderModes(), {});
});

test("an all-off roster skips reads until a stored preference opts in", async () => {
  const store = await freshStore();
  const { deps, calls } = rig(store);
  deps.config = { ...CONFIG, members: CONFIG.members.map(member => ({ ...member, reminders: "off" })) };
  const read = deps.readCalendars;
  let reads = 0;
  deps.readCalendars = () => { reads++; return read(); };
  const now = at("2026-10-14", 9.75);
  await reminderTick(deps, now);
  assert.equal(reads, 0);
  await store.appendReminderMode("alex", "dm");
  await reminderTick(deps, now);
  assert.equal(reads, 1);
  assert.deepEqual(calls.map(call => call.target), [{ member: "alex" }]);
});

test("turning off reminders during calendar I/O cancels pending delivery", async () => {
  const store = await freshStore();
  const { deps, calls } = rig(store);
  const read = deps.readCalendars;
  deps.readCalendars = async () => {
    await store.appendReminderMode("alex", "off");
    await store.appendReminderMode("riley", "off");
    return read();
  };
  await reminderTick(deps, at("2026-10-14", 9.75));
  assert.deepEqual(calls, []);
});

test("two parent entries remind each parent once without tagging a sibling", async () => {
  const { deps, calls } = rig(await freshStore());
  deps.config = { ...CONFIG, calendars: ["alex","sam"].map((id,i) => ({
    id, key:"c"+i, label:id, kind:"personal", owners:[id],
  })) };
  deps.readCalendars = async () => ({ status:"ok", warnings:[], data: deps.config.calendars.map(({key}) => ({
    ...EVENT, id:key+"/visit", calendarKey:key, google:{eventId:"visit",iCalUID:key},
  })) });
  await reminderTick(deps, at("2026-10-14",9.75));
  assert.deepEqual(calls.map(c=>c.target), [{member:"alex"},{member:"sam"}]);
});

test("a DM uses only the recipient's permitted copy in either source order", async () => {
  for (const reverse of [false, true]) {
    const store = await freshStore();
    const { deps } = rig(store);
    const members = CONFIG.members.map(m => m.id === "riley" ? { ...m, reminders: "dm" as const } : m);
    const calendars = [
      { ...CONFIG.calendars[0]!, kind: "school" as const, owners: ["jordan", "riley"] },
      { ...CONFIG.calendars[0]!, id: "personal", key: "c1", owners: ["riley"] },
    ];
    const google = { ...EVENT.google!, iCalUID: "workshop" };
    const data = [{ ...EVENT, google, title: "Workshop", location: "Studio" },
      { ...EVENT, google, id: "c1/busy", calendarKey: "c1", title: "Busy" }];
    if (reverse) data.reverse();
    const sent: DiscordMessage[] = [];
    const config = { ...CONFIG, members, calendars, audienceRules: [
      { title: "Workshop", audience: "student" as const, students: ["jordan"] },
    ] };
    await reminderTick({ ...deps, config, readCalendars: async () => ({ status: "ok", data, warnings: [] }),
      deliver: async (_, messages) => { sent.push(...messages); return SENT; } }, Date.parse(START) - 900_000);
    assert.equal(sent.length, 1);
    assert.match(JSON.stringify(sent), /Busy/);
    assert.doesNotMatch(JSON.stringify(sent), /Workshop|Studio|Jordan/);
  }
});

test("a guest loses private reminders and a shared destination gets no private details", async () => {
  const { deps } = rig(await freshStore());
  const members = CONFIG.members.map(m => m.id === "alex" ? { ...m, role: "guest" as const } : m);
  const sent: DiscordMessage[] = [];
  await reminderTick({ ...deps, config: { ...CONFIG, members }, deliver: async (target, messages) => {
    assert.deepEqual(target, { channel: "family" });
    sent.push(...messages);
    return SENT;
  } }, Date.parse(START) - 900_000);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.embed, undefined);
  assert.doesNotMatch(JSON.stringify(sent), /Dentist|Alex/);
});

test("a seven-day lead covers the local event date across a clock change", async () => {
  const { deps, calls } = rig(await freshStore());
  const start = at("2026-11-04", 10);
  const now = start - 10_080 * 60_000;
  const event = { ...EVENT, start: new Date(start).toISOString(), end: new Date(start + 60_000).toISOString() };
  const tick = () => reminderTick({ ...deps, config: { ...CONFIG, reminderLeadMinutes: [15, 10_080] },
    readCalendars: async (_, { range }) => {
      assert.equal(range.end, "2026-11-04");
      return { status: "ok", data: [event], warnings: [] };
    } }, now);
  await tick();
  await tick();
  assert.equal(calls.length, 2);
});

test("a confirmed participant can receive a DM for an otherwise hidden calendar", async () => {
  const { deps, calls } = rig(await freshStore());
  deps.config = { ...CONFIG, calendars: [{ ...CONFIG.calendars[0]!, owners: ["jordan"] }],
    members: CONFIG.members.map(m => m.id === "riley" ? { ...m, reminders: "dm" } : m),
    participantOverrides: [{ calendarKey: "c0", eventId: "evt-1", memberId: "riley", decision: "confirm" }] };
  await reminderTick(deps, Date.parse(START) - 900_000);
  assert.deepEqual(calls.map(c => c.target), [{ member: "riley" }]);
});

test("simultaneous private records share one channel notice across polls", async () => {
  const store = await freshStore();
  const { deps, calls } = rig(store);
  const other = { ...EVENT, id: "evt-2", title: "Private lesson" };
  deps.readCalendars = async () => ({ status: "ok", data: [EVENT, other], warnings: [] });
  await reminderTick(deps, at("2026-10-14", 9.75));
  await reminderTick(deps, at("2026-10-14", 9.76));
  assert.equal(calls.filter(c => "channel" in c.target).length, 1);
  assert.equal(calls.filter(c => "member" in c.target).length, 2);
});
