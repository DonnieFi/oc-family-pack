import { checkProperty, gen } from "@anomaly/tear/pbt";
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveWireId } from "./calendar-change.ts";
import { reconcile, resolveWriteSource, type IdentityBook, type IdentityEvent } from "./identity.ts";
import { mergeCopies } from "./merge.ts";

const at = "2026-09-30T13:00:00.000Z";
const later = (minutes: number) => new Date(Date.parse(at) + minutes * 60_000).toISOString();

function event(id: string, calendarKey: string, title: string, start: string, extra: IdentityEvent["google"] = {}, fields: Partial<IdentityEvent> = {}): IdentityEvent {
  return {
    id: `${calendarKey}/${id}`,
    title,
    start,
    end: later(60),
    allDay: false,
    calendarKey,
    ...(Object.keys(extra).length > 0 ? { google: { eventId: id, ...extra } } : { google: { eventId: id } }),
    ...fields,
  };
}

const ids = (book: IdentityBook | undefined, events: IdentityEvent[]) =>
  reconcile(events, book).groups.map((group) => [group.fpId, group.copies.map((copy) => copy.id)]);

test("provider identity merges copies and keeps each recurring occurrence distinct", () => {
  const first = reconcile([
    event("a", "c0", "Swim", at, { iCalUID: "swim-uid" }),
    event("b", "c1", "Swim practice", later(40), { iCalUID: "swim-uid" }),
  ]);
  assert.equal(first.groups.length, 1);
  const moved = reconcile([
    event("a", "c0", "Renamed swim", later(90), { iCalUID: "swim-uid" }),
    event("b", "c1", "Renamed swim", later(90), { iCalUID: "swim-uid" }),
  ], { sources: first.patch.sources, overrides: [], legacy: first.patch.legacy });
  assert.equal(moved.groups.length, 1);
  assert.equal(moved.groups[0]!.fpId, first.groups[0]!.fpId);
  const occurrences = reconcile([
    event("a_1", "c0", "Swim", at, { iCalUID: "series", recurringEventId: "series", originalStart: at }),
    event("a_2", "c0", "Swim", later(24 * 60), { iCalUID: "series", recurringEventId: "series", originalStart: later(24 * 60) }),
    event("b_1", "c1", "Swim", at, { iCalUID: "series", recurringEventId: "series", originalStart: at }),
  ]);
  assert.deepEqual(occurrences.groups.map((group) => group.copies.map((copy) => copy.id).sort()), [["c0/a_1", "c1/b_1"], ["c0/a_2"]]);
});

test("different provider ids and same-calendar appointments stay apart, and an uncertain copy stays apart", () => {
  const different = reconcile([
    event("a", "c0", "Swim", at, { iCalUID: "one" }),
    event("b", "c1", "Swim", at, { iCalUID: "two" }),
  ]);
  assert.equal(different.groups.length, 2);
  const sameCalendar = mergeCopies([
    { id: "c0/a", title: "Swim", start: at, end: later(60), allDay: false, calendarKey: "c0" },
    { id: "c0/b", title: "Swim", start: later(5), end: later(60), allDay: false, calendarKey: "c0" },
  ]);
  assert.deepEqual(sameCalendar.map((item) => item.id), ["c0/a", "c0/b"]);
  const uncertain = reconcile([
    event("a", "c0", "Swim", at, { iCalUID: "one" }),
    event("b", "c1", "Swim", at, { iCalUID: "two" }),
    event("c", "c2", "Swim", later(5)),
  ]);
  assert.equal(uncertain.groups.length, 3);
});

test("an imported copy merges across calendars, interleaved matches do not chain, and a hidden source is not projected", () => {
  const imported = reconcile([
    event("a", "c0", "Soccer practice", at),
    { id: "c2/b", title: " soccer   PRACTICE ", start: later(10), end: later(60), allDay: false, calendarKey: "c2" },
    event("d", "c1", "Dentist", later(5)),
    event("e", "c3", "Soccer practice", later(12)),
  ]);
  assert.deepEqual(imported.groups.map((group) => group.copies.map((copy) => copy.id)), [
    ["c0/a", "c2/b", "c3/e"],
    ["c1/d"],
  ]);
  const chained = reconcile([
    event("a", "c0", "Swim", at),
    event("b", "c1", "Swim", later(14)),
    event("c", "c2", "Swim", later(28)),
  ]);
  assert.deepEqual(chained.groups.map((group) => group.copies.map((copy) => copy.id)), [["c0/a", "c1/b"], ["c2/c"]]);
  const saved = reconcile([
    event("a", "c0", "Soccer", at, { iCalUID: "shared" }),
    event("hidden", "c9", "Soccer", at, { iCalUID: "shared" }),
  ]);
  const visible = reconcile([event("a", "c0", "Soccer", at, { iCalUID: "shared" })], {
    sources: saved.patch.sources,
    overrides: [],
    legacy: saved.patch.legacy,
  });
  assert.deepEqual(visible.groups[0]!.copies.map((copy) => copy.calendarKey), ["c0"]);
  assert.equal(visible.groups[0]!.fpId, saved.groups[0]!.fpId);
});

test("a title edit keeps the stored fp-id, a manual merge joins different ids, and a split wins", () => {
  const first = reconcile([event("a", "c0", "Dentist", at), event("b", "c1", "Dentist", later(5))]);
  const book: IdentityBook = { sources: first.patch.sources, overrides: [], legacy: first.patch.legacy };
  const renamed = reconcile([event("a", "c0", "Riley dentist", later(30)), event("b", "c1", "Checkup", later(30))], book);
  assert.equal(renamed.groups.length, 1);
  assert.equal(renamed.groups[0]!.fpId, first.groups[0]!.fpId);
  const apart = reconcile([
    event("a", "c0", "Math", at, { iCalUID: "math" }),
    event("b", "c1", "Art", later(120), { iCalUID: "art" }),
  ]);
  const merged = reconcile(
    [event("a", "c0", "Math", at, { iCalUID: "math" }), event("b", "c1", "Art", later(120), { iCalUID: "art" })],
    { sources: apart.patch.sources, overrides: [{ kind: "merge", sources: [{ calendarKey: "c0", eventId: "a" }, { calendarKey: "c1", eventId: "b" }] }], legacy: apart.patch.legacy },
  );
  assert.equal(merged.groups.length, 1);
  const split = reconcile(
    [event("a", "c0", "Swim", at, { iCalUID: "swim-uid" }), event("b", "c1", "Swim", at, { iCalUID: "swim-uid" })],
    { sources: [], overrides: [{ kind: "split", sources: [{ calendarKey: "c0", eventId: "a" }, { calendarKey: "c1", eventId: "b" }] }], legacy: [] },
  );
  assert.equal(split.groups.length, 2);
});

test("a cancelled copy leaves no stale calendar, and a write resolves to one authorized Google event", () => {
  const both = reconcile([
    event("a", "c0", "Soccer", at, { iCalUID: "shared" }),
    event("b", "c1", "Soccer", at, { iCalUID: "shared" }),
  ]);
  const book: IdentityBook = { sources: both.patch.sources, overrides: [], legacy: both.patch.legacy };
  const remaining = reconcile([event("a", "c0", "Soccer", at, { iCalUID: "shared" })], book);
  assert.equal(remaining.groups.length, 1);
  assert.equal(remaining.groups[0]!.copies.length, 1);
  assert.equal("calendarKeys" in mergeCopies([event("a", "c0", "Soccer", at) as never])[0]!, false);
  const sources = [
    { calendarKey: "c0", eventId: "a" },
    { calendarKey: "c1", eventId: "b" },
  ];
  assert.deepEqual(resolveWriteSource({ calendarKey: "c0", eventId: "a" }, sources, new Set(["c0", "c1"])), { calendarKey: "c0", eventId: "a" });
  assert.deepEqual(resolveWriteSource({ calendarKey: "c9", eventId: "gone" }, sources, new Set(["c1"])), { calendarKey: "c1", eventId: "b" });
  assert.equal(resolveWriteSource({ calendarKey: "c0", eventId: "fp_" + "ab".repeat(16) }, sources, new Set(["c0"])), undefined);
  assert.equal(resolveWriteSource({ calendarKey: "c0", eventId: "a" }, sources, new Set()), undefined);
  const calendars = [{ key: "c0", id: "cal-alex", label: "Alex", kind: "personal" as const, owners: ["alex"] }];
  assert.equal(resolveWireId(calendars, "c0/evt-1")?.eventId, "evt-1");
  assert.equal(resolveWireId(calendars, `c0/${"fp_" + "ab".repeat(16)}`), undefined);
});

test("all-day copies share a date and do not merge with a timed event", () => {
  const day = (id: string, calendarKey: string, start: string): IdentityEvent => ({
    id: `${calendarKey}/${id}`,
    title: "PD day",
    start,
    end: "2026-10-01",
    allDay: true,
    calendarKey,
    google: { eventId: id },
  });
  const grouped = reconcile([day("a", "c0", "2026-09-30"), day("b", "c1", "2026-09-30"), day("c", "c2", "2026-10-01"), event("d", "c3", "PD day", at)]);
  assert.deepEqual(grouped.groups.map((group) => group.copies.map((copy) => copy.id)), [["c0/a", "c1/b"], ["c2/c"], ["c3/d"]]);
});

test("an imported copy merges on either side of its provider copy's start", () => {
  for (const offset of [-5, 5]) {
    assert.equal(reconcile([
      event("import", "c0", "Math", later(offset)),
      event("provider", "c1", "Math", at, { iCalUID: "math-uid" }),
    ]).groups.length, 1);
  }
});

test("conflicting places and later provider evidence undo weak matches", () => {
  const a = event("a","c0","Visit",at);
  const b = event("b","c1","Visit",at);
  const { sources, legacy } = reconcile([a,b]).patch;
  const book = { sources, legacy, overrides: [] };
  for (const memory of [undefined, book]) {
    assert.equal(reconcile([{...a,location:"North"}, {...b,location:"South"}], memory).groups.length, 2);
    assert.equal(reconcile([{...a,google:{iCalUID:"a"}}, {...b,google:{iCalUID:"b"}}], memory).groups.length, 2);
  }
  assert.equal(reconcile([{...a,title:"Visit – clinic"}, {...b,title:"Visit - clinic"}]).groups.length, 1);
});

test("separately entered parent appointments combine only when the pairing is unambiguous", () => {
  const parents = new Map([["c0","alex"], ["c1","sam"]]);
  const a = event("a","c0","Check-up",at,{iCalUID:"one"});
  const b = event("b","c1","Check–up",at,{iCalUID:"two"});
  const both = reconcile([a,b], undefined, parents);
  assert.deepEqual(both.groups.map(g=>g.copies.map(c=>c.calendarKey)), [["c0","c1"]]);
  const book = {sources:both.patch.sources, legacy:both.patch.legacy, overrides:[]};
  assert.equal(reconcile([a,{...b,start:later(5)}],book,parents).groups.length,2);
  assert.equal(reconcile([a,{...b,end:later(90)}],undefined,parents).groups.length,2);
  assert.equal(reconcile([a,b,event("c","c0","Check-up",at,{iCalUID:"three"})], undefined,parents).groups.length,3);
  assert.equal(reconcile([a,b],{...book, overrides:[{kind:"split",sources:book.sources}]},parents).groups.length,2);
});

test("a recurring copy missing series metadata matches only its own time slot", () => {
  const group = reconcile([
    event("a","c0","Class",at,{iCalUID:"weekly",originalStart:at}),
    event("b","c1","Class",at,{iCalUID:"weekly"}),
    event("c","c1","Class",later(1440),{iCalUID:"weekly"}),
  ]);
  assert.deepEqual(group.groups.map(g => g.copies.map(c => c.id)), [["c0/a","c1/b"],["c1/c"]]);
});

test("a missing UID never bypasses the stricter parent checks", () => {
  const parents = new Map([["c0","alex"], ["c1","sam"]]);
  const a = event("a","c0","Visit",at);
  const b = event("b","c1","Visit",at);
  assert.equal(reconcile([a,b], undefined, parents).groups.length, 1);
  assert.equal(reconcile([a,{...b,end:later(90)}],undefined,parents).groups.length,2);
  assert.equal(reconcile([a,b,{...b,id:"c1/c"}],undefined,parents).groups.length,3);
});

test("a shared copy supplies the missing venue before comparing parent appointments", () => {
  const parents = new Map([["c0","alex"], ["c1","sam"]]);
  const a = event("a","c0","Visit",at,{iCalUID:"home"});
  const b = event("b","c1","Visit",at,{iCalUID:"other"},{location:"South"});
  const shared = event("s","c2","Visit",at,{iCalUID:"home"},{location:"North"});
  assert.equal(reconcile([a,b,shared],undefined,parents).groups.length,2);
});

test("an import cannot bridge incompatible venues before both parent copies have been visited", () => {
  const parents = new Map([["c0","alex"], ["c2","sam"]]);
  const copies = [
    event("a","c0","Visit",at),
    event("s","c1","Visit",at,{}, {location:"South"}),
    event("b","c2","Visit",at,{}, {location:"North"}),
  ];
  for (const order of [copies,[...copies].reverse()]) {
    assert.equal(reconcile(order,undefined,parents).groups.length,2);
  }
});

const tear = { seed: 43, maxRuns: 256, testCommand: "node --import ./scripts/css-test-register.ts src/identity.test.ts" };
const parentKeys = new Map([["c0", "alex"], ["c1", "sam"]]);

test("Tear keeps unnamed appointments separate without provider evidence", (t) => {
  checkProperty({ ...tear, testId: t.name }, gen.constantFrom("", "  ", "(No title)", " (NO TITLE) "), gen.bool(), gen.bool(),
    (title, personal, reverse) => {
      const pair = [event("a", "c0", title, at), event("b", "c1", title, at)];
      if (reverse) pair.reverse();
      assert.equal(reconcile(pair, undefined, personal ? parentKeys : undefined).groups.length, 2);
    });
});

test("Tear rechecks the time window when a remembered import moves", (t) => {
  checkProperty({ ...tear, testId: t.name }, gen.int({ min: 0, max: 180 }), gen.bool(), (minutes, reverse) => {
    const a = event("a", "c0", "Practice", at);
    const b = event("b", "c1", "Practice", at);
    const { patch } = reconcile([a, b]);
    const pair = [a, { ...b, start: later(minutes), end: later(minutes + 60) }];
    if (reverse) pair.reverse();
    assert.equal(reconcile(pair, { ...patch, overrides: [] }).groups.length, minutes <= 15 ? 1 : 2);
  });
});

test("Tear combines matching parent copies only when venues agree", (t) => {
  const venue = gen.constantFrom("", "Pool", " pool ", "Gym");
  checkProperty({ ...tear, testId: t.name }, venue, venue, gen.bool(), (left, right, reverse) => {
    const pair = [event("a", "c0", "Swim", at, { iCalUID: "one" }, { location: left }),
      event("b", "c1", "Swim", at, { iCalUID: "two" }, { location: right })];
    if (reverse) pair.reverse();
    const conflict = left && right && left.trim().toLowerCase() !== right.trim().toLowerCase();
    assert.equal(reconcile(pair, undefined, parentKeys).groups.length, conflict ? 2 : 1);
  });
});

test("agenda groups strong title variants only for display and preserves conflicting appointments", async () => {
  const { agendaEvents } = await import("./identity.ts");
  const rows = [
    event("a","kids","School winter concert dress rehearsal",at,{iCalUID:"a"}),
    event("b","child","Winter concert dress rehearsal",at,{iCalUID:"b"}),
    event("c","parent","Appointment with Dr. Taylor Example",at,{iCalUID:"c"},{location:"100-123 Sample St"}),
    event("d","kids","Doctor Appointment with Dr Taylor Example",at,{iCalUID:"d"},{location:"Example Clinic, 123 Sample St, Suite 100"}),
    event("e","shared","Doctor Appointment with Dr Taylor Example",at,{iCalUID:"e"},{location:"Teams"}),
  ];
  const result = await agendaEvents(rows, undefined);
  assert.deepEqual(result.groups.map(g => g.copies.map(e => e.id).sort()).sort(),
    [["child/b","kids/a"],["kids/d","parent/c"],["shared/e"]]);
  assert.equal(new Set(result.patch.sources.map(s => s.fpId)).size, 5);
  const split: IdentityBook = {sources:[], legacy:[], overrides:[{kind:"split", sources:[
    {calendarKey:"kids",eventId:"a"},{calendarKey:"child",eventId:"b"}
  ]}]};
  assert.equal((await agendaEvents(rows.slice(0,2), {identityBook:async()=>split,rememberIdentity:async()=>{}})).groups.length,2);
});
