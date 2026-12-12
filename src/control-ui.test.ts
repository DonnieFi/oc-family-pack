import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, mock, test } from "node:test";
import { parseHTML } from "linkedom";
import type { ControlUiHost, ControlUiSessionListSnapshot, ControlUiViewContext } from "openclaw/plugin-sdk/control-ui";
import familyUi, { mountFamilyPage, mountTodayWidget, observedText, READ_ONLY_HERE, staleText } from "./control-ui.ts";
import type { WeekPayload } from "./types.ts";
import { boundWeekStart } from "./week.ts";

const DATES = ["2026-09-28", "2026-09-29", "2026-09-30", "2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04"];

function week(): WeekPayload {
  return {
    mode: "demo",
    householdAgentId: "guide",
    range: { start: DATES[0] ?? "", end: DATES[6] ?? "", timezone: "UTC" },
    today: "2026-09-30",
    days: DATES.map((date) => ({
      date,
      isToday: date === "2026-09-30",
      eventIds: date === "2026-09-30" ? ["e-alex", "e-family"] : [],
    })),
    members: [
      { memberId: "alex", displayName: "Alex", role: "parent", color: "oklch(0.72 0.14 245)" },
      { memberId: "sam", displayName: "Sam", role: "parent", color: "oklch(0.72 0.16 55)" },
    ],
    calendars: [
      { key: "c0", label: "Alex", kind: "personal", ownerIds: ["alex"] },
      { key: "c4", label: "Family", kind: "shared", ownerIds: ["alex", "sam"] },
    ],
    calendar: {
      status: "ok",
      warnings: [],
      data: [
        {
          id: "e-alex",
          title: "Dentist",
          start: "2026-09-30T13:30:00.000Z",
          end: "2026-09-30T14:30:00.000Z",
          allDay: false,
          calendarKey: "c0",
        },
        {
          id: "e-family",
          title: "Movie night",
          start: "2026-09-30T23:00:00.000Z",
          end: "2026-10-01T01:00:00.000Z",
          allDay: false,
          calendarKey: "c4",
        },
      ],
    },
    weather: { status: "unconfigured", hint: "Weather is not set up." },
    canEdit: false,
    calendarsReadOnly: false,
  };
}

type Listen = (snapshot: ControlUiSessionListSnapshot) => void;

/** Every page a test mounts is disposed afterwards, so its clock never outlives the test. */
const mounted: AbortController[] = [];
afterEach(() => {
  for (const controller of mounted.splice(0)) controller.abort();
});

function installDom(mode: "light" | "dark") {
  const window = parseHTML("<!doctype html><html><body></body></html>");
  const { document, HTMLButtonElement, HTMLElement, Event } = window;
  document.documentElement.setAttribute("data-theme-mode", mode);
  globalThis.document = document;
  globalThis.HTMLButtonElement = HTMLButtonElement;
  globalThis.HTMLElement = HTMLElement;
  const tokens =
    mode === "light"
      ? { "--text-strong": "#211e1a", "--card": "#fff" }
      : { "--text-strong": "#f4f4f5", "--card": "#161920" };
  globalThis.getComputedStyle = (() => ({
    getPropertyValue(name: string) {
      return tokens[name as keyof typeof tokens] ?? "";
    },
  })) as unknown as typeof getComputedStyle;
  return { document, Event };
}

async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function mountPage(options: {
  mode?: "light" | "dark";
  canRead?: boolean;
  canWrite?: boolean;
  props?: Record<string, unknown>;
  /** What the family.week Gateway method answers: the week, or an error it rejects with. */
  result?: WeekPayload | Error;
  request?: (...args: unknown[]) => Promise<unknown>;
  observe?: (listener: Listen) => void;
  create?: () => Promise<string | null>;
  agents?: { id: string; kind: string; name: string; identity?: { name: string } }[];
  defaultAgentId?: string | null;
  normalizeSessionKey?: (key: string) => string;
}) {
  const { document, Event } = installDom(options.mode ?? "dark");
  const container = document.createElement("div");
  document.body.append(container);
  const signal = new AbortController();
  mounted.push(signal);
  const listeners = new Map<string, (payload: unknown) => void>();
  const hostListeners = new Set<() => void>();
  let requests = 0;
  let creates = 0;
  let opens: string[] = [];
  let sessionDisposes = 0;
  const calls: unknown[][] = [];
  const dialogs: { content: HTMLElement }[] = [];
  const host = {
    apiVersion: 1,
    pluginId: "oc-family-pack",
    signal: new AbortController().signal,
    basePath: "",
    locale: "en-US",
    redact: (text: string) => text,
    connection: {
      connected: true,
      canRead: options.canRead ?? true,
      canWrite: options.canWrite ?? true,
      canGrant: false,
      canAdmin: false,
      assistantAgentId: null,
    },
    components: {
      mountAgentAvatar: () => ({ dispose() {}, update() {} }),
      mountDialog: (_holder: unknown, props: { content: HTMLElement }) => {
        dialogs.push(props);
        return { dispose() {}, update() {} };
      },
    },
    request: (...args: unknown[]) => {
      requests += 1;
      calls.push(args);
      if (options.request) return options.request(...args);
      const result = options.result ?? week();
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
    onEvent: (event: string, listener: (payload: unknown) => void) => {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
    subscribe: (listener: () => void) => {
      hostListeners.add(listener);
      return () => hostListeners.delete(listener);
    },
    sessions: {
      rows: [],
      selectedKey: "",
      normalizeKey: options.normalizeSessionKey ?? ((key: string) => key),
      refresh: async () => {},
      observe: (_query: unknown, listener: Listen) => {
        options.observe?.(listener);
        return {
          dispose() {
            sessionDisposes += 1;
          },
          refresh: async () => {},
        };
      },
      open: (session: { sessionKey: string }) => {
        opens.push(session.sessionKey);
      },
      create: () => {
        creates += 1;
        return options.create ? options.create() : Promise.resolve("created-session");
      },
      patch: async () => {},
    },
    agents: {
      rows: options.agents ?? [{ id: "guide", kind: "assistant", name: "Guide", identity: { name: "Guide" } }],
      selectedId: null,
      defaultId: options.defaultAgentId ?? null,
      scopeId: null,
      select: () => {},
      setScope: () => {},
      refresh: async () => {},
    },
    navigation: {
      openPage: () => {},
      pageHref: () => "/family",
    },
    ui: {},
  };
  const view = mountFamilyPage(container, {
    host: host as unknown as ControlUiHost,
    signal: signal.signal,
    props: options.props ?? {},
    presented: true,
    mountDefault: () => () => {},
  } as ControlUiViewContext);
  return {
    document,
    Event,
    container,
    signal,
    view,
    host: host as unknown as ControlUiHost,
    notifyHost: () => { for (const listener of hostListeners) listener(); },
    counts: () => ({ requests, creates, opens, sessionDisposes }),
    calls,
    dialogs,
    listeners,
    /** Delivers a Gateway event the way the host does, by its full wire name. */
    fire: (event: string, payload: unknown = {}) => {
      const listener = listeners.get(event);
      assert.ok(listener, `the page should listen for ${event}`);
      listener(payload);
    },
  };
}

function dayTabs(container: ParentNode) {
  return [...container.querySelectorAll<HTMLButtonElement>(".ocfp-day-tab")];
}

function declaredColor(css: string, selector: string): string | undefined {
  for (const block of css.split("}")) {
    const [head, body] = block.split("{");
    if (!head || !body) continue;
    const selectors = head.split(",").map((part) => part.trim());
    if (!selectors.includes(selector)) continue;
    return /color:\s*([^;]+)/.exec(body)?.[1]?.trim();
  }
  return undefined;
}

describe("family page", { concurrency: 1 }, () => {
  test("parents see family events, with uniforms above and homework collapsed", async () => {
    const base = week();
    const page = mountPage({
      result: {
        ...base,
        viewer: { role: "parent", memberId: "alex" },
        calendars: [...base.calendars, { key: "cschool", label: "School", kind: "school", ownerIds: ["riley"] }],
        days: base.days.map((day) => (day.date === "2026-09-30" ? { ...day, eventIds: ["e-alex", "e-class", "e-hw", "e-uniform"] } : day)),
        calendar: {
          status: "ok",
          warnings: [],
          data: [
            ...(base.calendar.status === "ok" ? base.calendar.data.filter((event) => event.id === "e-alex") : []),
            {
              id: "e-class",
              title: "Math",
              start: "2026-09-30T12:00:00.000Z",
              end: "2026-09-30T13:00:00.000Z",
              allDay: false,
              calendarKey: "cschool",
              calendarKeys: ["cschool", "c0"],
            },
            {
              id: "e-hw",
              title: "Math worksheet",
              start: "2026-09-30",
              end: "2026-10-01",
              allDay: true,
              calendarKey: "cschool",
            },
            {
              id: "e-uniform",
              title: "PE uniform",
              start: "2026-09-30",
              end: "2026-10-01",
              allDay: true,
              calendarKey: "cschool",
            },
          ],
        },
      },
    });
    await flush();
    const day = page.container.querySelector("#ocfp-day-2026-09-30");
    assert.equal(day?.querySelector(".ocfp-day-events")?.textContent?.includes("Dentist"), true);
    assert.equal(day?.querySelector(".ocfp-day-events")?.textContent?.includes("Math"), false);
    assert.equal(day?.querySelector(".ocfp-uniform"), null);
    assert.equal(day?.querySelector('[data-event-id="e-uniform"]'), null);
    assert.equal(page.container.querySelector('.ocfp-uniform-strip .ocfp-uniform-cell[data-date="2026-09-30"]')?.textContent?.includes("PE uniform"), true);
    const homework = day?.querySelector<HTMLDetailsElement>("details.ocfp-homework");
    assert.equal(homework?.querySelector("summary")?.textContent, "Homework · 1");
    assert.equal(homework?.hasAttribute("open"), false);
    assert.equal(homework?.textContent?.includes("Math worksheet"), true);
    const hwToggle = page.container.querySelector<HTMLButtonElement>("button.ocfp-homework-toggle");
    assert.equal(hwToggle?.textContent, "Show homework");
    assert.equal(hwToggle?.getAttribute("aria-pressed"), "false");
    hwToggle?.click();
    assert.equal(homework?.open, true);
    assert.equal(hwToggle?.textContent, "Hide homework");
    assert.equal(hwToggle?.getAttribute("aria-pressed"), "true");
    hwToggle?.click();
    assert.equal(homework?.open, false);
    assert.equal(hwToggle?.textContent, "Show homework");
    const alex = [...page.container.querySelectorAll<HTMLButtonElement>("button.ocfp-chip")].find((chip) => chip.textContent?.startsWith("Alex"));
    alex?.click();
    assert.equal(page.container.querySelector("#ocfp-day-2026-09-30 .ocfp-day-events")?.textContent?.includes("Math"), true);
  });

  test("a named appointment stays on that person's chip without listing its calendar", async () => {
    const base = week();
    const page = mountPage({
      result: {
        ...base,
        viewer: { role: "kid", memberId: "riley" },
        members: [...base.members, { memberId: "riley", displayName: "Riley", role: "kid", color: "oklch(0.7 0.12 200)" }],
        days: base.days.map((day) => (day.date === "2026-09-30" ? { ...day, eventIds: ["e-alex", "e-named"] } : day)),
        calendar: {
          status: "ok",
          warnings: [],
          data: [
            ...(base.calendar.status === "ok" ? base.calendar.data : []),
            {
              id: "e-named",
              title: "Riley dentist",
              start: "2026-09-30T14:00:00.000Z",
              end: "2026-09-30T15:00:00.000Z",
              allDay: false,
              calendarKey: "c-hidden",
              participantIds: ["riley"],
            },
          ],
        },
      },
    });
    await flush();
    const text = () => page.container.querySelector("#ocfp-day-2026-09-30")?.textContent ?? "";
    assert.equal(text().includes("Riley dentist"), true);
    assert.equal(page.container.textContent?.includes("c-hidden"), false);
    const chip = (name: string) => [...page.container.querySelectorAll<HTMLButtonElement>("button.ocfp-chip")].find((button) => button.textContent?.startsWith(name));
    chip("Riley")?.click();
    assert.equal(text().includes("Riley dentist"), true);
    chip("Alex")?.click();
    assert.equal(text().includes("Riley dentist"), false);
  });

  test("jordan does not see riley's classes, and both see a school-wide notice", async () => {
    const base = week();
    const sharedSchool = {
      key: "cboth",
      label: "Example School",
      kind: "school" as const,
      ownerIds: ["riley", "jordan"],
    };
    const rileyFeed = { key: "cfeed", label: "Riley classes", kind: "school" as const, ownerIds: ["riley"] };
    const result = {
      ...base,
      viewer: { role: "parent" as const, memberId: "alex" },
      members: [
        ...base.members.filter((member) => !["riley", "jordan"].includes(member.memberId)),
        { memberId: "riley", displayName: "Riley", role: "kid" as const, color: "oklch(0.7 0.1 300)" },
        { memberId: "jordan", displayName: "Jordan", role: "kid" as const, color: "oklch(0.7 0.1 140)" },
      ],
      calendars: [...base.calendars, rileyFeed, sharedSchool, { key: "cjunior", label: "Jordan activities", kind: "school" as const, ownerIds: ["jordan"] }],
      days: base.days.map((day) =>
        day.date === "2026-09-30" ? { ...day, eventIds: ["e-math", "e-closed", "e-choir"] } : { ...day, eventIds: [] },
      ),
      calendar: {
        status: "ok" as const,
        warnings: [],
        data: [
          {
            id: "e-math",
            title: "Mathematics 10",
            start: "2026-09-30T13:00:00.000Z",
            end: "2026-09-30T14:00:00.000Z",
            allDay: false,
            calendarKey: "cfeed",
          },
          {
            id: "e-closed",
            title: "Remembrance Day — No School",
            start: "2026-09-30",
            end: "2026-10-01",
            allDay: true,
            calendarKey: "cboth",
          },
          {
            id: "e-choir",
            title: "Elementary School Choir",
            start: "2026-09-30T20:00:00.000Z",
            end: "2026-09-30T21:00:00.000Z",
            allDay: false,
            calendarKey: "cjunior",
          },
        ],
      },
    };
    const page = mountPage({ result });
    await flush();
    assert.equal(page.container.querySelector("#ocfp-day-2026-09-30 .ocfp-day-events")?.textContent?.includes("No School"), true);
    assert.equal(page.container.querySelector("#ocfp-day-2026-09-30 details.ocfp-homework")?.textContent?.includes("No School") ?? false, false);
    const jordan = [...page.container.querySelectorAll<HTMLButtonElement>("button.ocfp-chip")].find((chip) => chip.textContent?.startsWith("Jordan"));
    jordan?.click();
    const day = () => page.container.querySelector("#ocfp-day-2026-09-30")?.textContent ?? "";
    assert.equal(day().includes("Mathematics 10"), false);
    assert.equal(day().includes("No School"), true);
    assert.equal(day().includes("Elementary"), true);
    const riley = [...page.container.querySelectorAll<HTMLButtonElement>("button.ocfp-chip")].find((chip) => chip.textContent?.startsWith("Riley"));
    riley?.click();
    const rileyDay = page.container.querySelector("#ocfp-day-2026-09-30")?.textContent ?? "";
    assert.equal(rileyDay.includes("Mathematics 10"), true);
    assert.equal(rileyDay.includes("No School"), true);
    assert.equal(rileyDay.includes("Elementary"), false);
  });

  test("a shared school calendar keeps each class on the student the rule names", async () => {
    const base = week();
    const sharedSchool = { key: "cboth", label: "School", kind: "school" as const, ownerIds: ["riley", "jordan"] };
    const result = {
      ...base,
      viewer: { role: "parent" as const, memberId: "alex" },
      members: [
        ...base.members.filter((member) => !["riley", "jordan"].includes(member.memberId)),
        { memberId: "riley", displayName: "Riley", role: "kid" as const, color: "oklch(0.7 0.1 300)" },
        { memberId: "jordan", displayName: "Jordan", role: "kid" as const, color: "oklch(0.7 0.1 140)" },
      ],
      calendars: [...base.calendars, sharedSchool],
      days: base.days.map((day) => (day.date === "2026-09-30" ? { ...day, eventIds: ["e-math", "e-choir", "e-closed"] } : { ...day, eventIds: [] })),
      calendar: {
        status: "ok" as const,
        warnings: [],
        data: [
          {
            id: "e-math",
            title: "Mathematics 10",
            start: "2026-09-30T13:00:00.000Z",
            end: "2026-09-30T14:00:00.000Z",
            allDay: false,
            calendarKey: "cboth",
            audienceIds: ["riley"],
          },
          {
            id: "e-choir",
            title: "Choir rehearsal",
            start: "2026-09-30T20:00:00.000Z",
            end: "2026-09-30T21:00:00.000Z",
            allDay: false,
            calendarKey: "cboth",
            audienceIds: ["jordan"],
          },
          {
            id: "e-closed",
            title: "No school",
            start: "2026-09-30",
            end: "2026-10-01",
            allDay: true,
            calendarKey: "cboth",
          },
        ],
      },
    };
    const page = mountPage({ result });
    await flush();
    const day = () => page.container.querySelector("#ocfp-day-2026-09-30")?.textContent ?? "";
    assert.equal(day().includes("No school"), true);
    const chip = (name: string) => [...page.container.querySelectorAll<HTMLButtonElement>("button.ocfp-chip")].find((button) => button.textContent?.startsWith(name));
    chip("Jordan")?.click();
    assert.equal(day().includes("Mathematics 10"), false);
    assert.equal(day().includes("Choir"), true);
    assert.equal(day().includes("No school"), true);
    chip("Riley")?.click();
    assert.equal(day().includes("Mathematics 10"), true);
    assert.equal(day().includes("Choir"), false);
    assert.equal(day().includes("No school"), true);
  });

  test("a multi-day homework item appears only on its due day", async () => {
    const base = week();
    const event = { id: "e-homework-span", title: "Worksheet", start: "2026-09-28", end: "2026-10-01", allDay: true, calendarKey: "cschool" };
    const page = mountPage({ result: { ...base, viewer: { role: "parent", memberId: "alex" }, calendars: [...base.calendars, { key: "cschool", label: "School", kind: "school", ownerIds: ["riley"] }], days: base.days.map((day) => ({ ...day, eventIds: day.date >= "2026-09-28" && day.date <= "2026-09-30" ? [event.id] : [] })), calendar: { status: "ok", warnings: [], data: [event] } } });
    await flush();
    assert.equal(page.container.querySelector("#ocfp-day-2026-09-28")?.textContent?.includes("Worksheet"), false);
    assert.equal(page.container.querySelector("#ocfp-day-2026-09-29")?.textContent?.includes("Worksheet"), false);
    assert.equal(page.container.querySelector("#ocfp-day-2026-09-30")?.textContent?.includes("Worksheet"), true);
  });

  test("a same-day uniform note stays on that day in the uniform strip without duplicating in the schedule grid", async () => {
    const base = week();
    const event = { id: "e-uniform-same", title: "Red Dress Day", start: "2026-09-30", end: "2026-09-30", allDay: true, calendarKey: "cschool" };
    const page = mountPage({ result: { ...base, viewer: { role: "parent", memberId: "alex" }, calendars: [...base.calendars, { key: "cschool", label: "School", kind: "school", ownerIds: ["riley"] }], days: base.days.map((day) => ({ ...day, eventIds: day.date === "2026-09-30" ? [event.id] : [] })), calendar: { status: "ok", warnings: [], data: [event] } } });
    await flush();
    const cell = page.container.querySelector('.ocfp-uniform-strip .ocfp-uniform-cell[data-date="2026-09-30"]');
    assert.match(cell?.textContent ?? "", /Red Dress Day/);
    assert.equal(cell?.classList.contains("is-special"), true);
    const today = page.container.querySelector("#ocfp-day-2026-09-30");
    assert.equal(today?.querySelector(".ocfp-uniform"), null);
    assert.equal(today?.textContent?.includes("Red Dress Day"), false);
    assert.equal(today?.querySelector(".ocfp-day-empty")?.textContent, "Nothing planned");
  });

  test("a kid still sees classes on a school calendar they own", async () => {
    const base = week();
    const page = mountPage({
      result: {
        ...base,
        viewer: { role: "kid", memberId: "riley" },
        calendars: [...base.calendars, { key: "cschool", label: "School", kind: "school", ownerIds: ["riley"] }],
        days: base.days.map((day) => (day.date === "2026-09-30" ? { ...day, eventIds: ["e-class"] } : { ...day, eventIds: [] })),
        calendar: {
          status: "ok",
          warnings: [],
          data: [
            {
              id: "e-class",
              title: "Math",
              start: "2026-09-30T12:00:00.000Z",
              end: "2026-09-30T13:00:00.000Z",
              allDay: false,
              calendarKey: "cschool",
            },
          ],
        },
      },
    });
    await flush();
    assert.equal(page.container.querySelector("#ocfp-day-2026-09-30 .ocfp-day-events")?.textContent?.includes("Math"), true);
  });

  test("uniform notes stay visible, name the child, and leave notices on the day", async () => {
    const base = week();
    const page = mountPage({
      result: {
        ...base,
        viewer: { role: "parent", memberId: "alex" },
        members: [...base.members, { memberId: "riley", displayName: "Riley", role: "kid" as const, color: "oklch(0.7 0.1 300)" }],
        calendars: [...base.calendars, { key: "cschool", label: "School", kind: "school", ownerIds: ["riley"] }],
        days: base.days.map((day) => {
          if (day.date === "2026-09-30") return { ...day, eventIds: ["e-exam", "e-uniform", "e-dress"] };
          if (day.date === "2026-10-01") return { ...day, eventIds: ["e-hw"] };
          if (day.date === "2026-10-02") return { ...day, eventIds: ["e-class"] };
          return { ...day, eventIds: [] };
        }),
        calendar: {
          status: "ok",
          warnings: [],
          data: [
            { id: "e-exam", title: "PE exam", start: "2026-09-30", end: "2026-10-01", allDay: true, calendarKey: "cschool" },
            { id: "e-uniform", title: "PE uniform", start: "2026-09-30", end: "2026-10-01", allDay: true, calendarKey: "cschool" },
            { id: "e-dress", title: "Red Dress Day", start: "2026-09-30", end: "2026-10-01", allDay: true, calendarKey: "cschool" },
            { id: "e-hw", title: "Math worksheet", start: "2026-10-01", end: "2026-10-02", allDay: true, calendarKey: "cschool" },
            {
              id: "e-class",
              title: "Math",
              start: "2026-10-02T12:00:00.000Z",
              end: "2026-10-02T13:00:00.000Z",
              allDay: false,
              calendarKey: "cschool",
            },
          ],
        },
      },
    });
    await flush();
    const strip = page.container.querySelector(".ocfp-uniform-strip");
    const grid = page.container.querySelector(".ocfp-week-grid");
    assert.ok(strip);
    assert.equal(strip?.nextElementSibling, grid);
    const stripWed = strip?.querySelector('.ocfp-uniform-cell[data-date="2026-09-30"]');
    assert.equal(stripWed?.classList.contains("is-special"), true);
    assert.equal(stripWed?.textContent?.includes("PE uniform"), true);
    assert.equal(stripWed?.textContent?.includes("Red Dress Day"), true);
    assert.equal(stripWed?.querySelector('[data-event-id="e-uniform"]')?.classList.contains("is-special"), false);
    assert.equal(stripWed?.querySelector('[data-event-id="e-dress"]')?.classList.contains("is-special"), true);
    assert.equal(stripWed?.querySelector('[data-event-id="e-dress"] .ocfp-highlight-tag')?.textContent, "Special");
    assert.equal(stripWed?.textContent?.includes("Riley"), true);
    assert.equal(stripWed?.textContent?.includes("PE exam"), false);
    const wednesday = page.container.querySelector("#ocfp-day-2026-09-30");
    assert.equal(wednesday?.querySelector(".ocfp-uniform"), null);
    assert.equal(wednesday?.querySelector('[data-event-id="e-uniform"]'), null);
    assert.equal(wednesday?.querySelector('[data-event-id="e-dress"]'), null);
    assert.equal(wednesday?.querySelector(".ocfp-day-events")?.textContent?.includes("PE exam"), true);
    assert.equal(wednesday?.querySelector('[data-event-id="e-exam"]')?.classList.contains("is-signal"), true);
    assert.equal(wednesday?.querySelector('[data-event-id="e-exam"] .ocfp-highlight-tag')?.textContent, "Special");
    assert.equal(wednesday?.textContent?.includes("Nothing planned"), false);
    const thursday = page.container.querySelector("#ocfp-day-2026-10-01");
    assert.equal(thursday?.textContent?.includes("Math worksheet"), true);
    assert.equal(thursday?.textContent?.includes("Nothing planned"), false);
    assert.equal(page.container.querySelector("#ocfp-day-2026-10-02 .ocfp-day-empty")?.textContent, "Classes are under each person's chip");
    assert.equal(page.container.querySelector("#ocfp-day-2026-10-03 .ocfp-day-empty")?.textContent, "Nothing planned");
  });

  test("phone today tab says Today and marks the date", async () => {
    const page = mountPage({});
    await flush();
    const today = page.container.querySelector(".ocfp-day-tab.is-today");
    assert.ok(today);
    assert.equal(today.childNodes[0]?.nodeValue, "Today");
    assert.equal(today.getAttribute("aria-current"), "date");
    const wednesday = dayTabs(page.container).find((tab) => tab !== today);
    assert.ok(wednesday);
    assert.equal(wednesday.getAttribute("aria-current"), null);
    assert.equal(wednesday.childNodes[0]?.nodeValue, "Mon");
  });

  test("day buttons use aria-pressed and days are labelled regions", async () => {
    const page = mountPage({});
    await flush();
    assert.equal(page.container.querySelector("[role='tablist']")?.getAttribute("role") ?? "none", "none");
    assert.equal(page.container.querySelector("[role='tab']")?.getAttribute("role") ?? "none", "none");
    assert.equal(page.container.querySelector("[role='tabpanel']")?.getAttribute("role") ?? "none", "none");
    assert.equal(page.container.querySelectorAll("[role='region']").length, 7);
    const today = page.container.querySelector(".ocfp-day-tab.is-today");
    assert.equal(today?.getAttribute("aria-pressed"), "true");
    const region = page.container.querySelector("#ocfp-day-2026-09-30");
    assert.equal(region?.getAttribute("role"), "region");
    assert.equal(region?.getAttribute("aria-label"), "Wednesday, September 30");
    const event = new page.Event("keydown");
    Object.defineProperty(event, "key", { value: "ArrowRight" });
    today?.dispatchEvent(event);
    const pressed = dayTabs(page.container).find((tab) => tab.getAttribute("aria-pressed") === "true");
    assert.equal(pressed?.querySelector("b")?.textContent, "1");
    assert.equal(today?.getAttribute("aria-pressed"), "false");
  });

  test("light mode mixes a member colour toward ink until it clears 3.1:1", async () => {
    const page = mountPage({ mode: "light" });
    await flush();
    const alex = page.container.querySelector<HTMLElement>("[data-event-id='e-alex']");
    const shared = page.container.querySelector<HTMLElement>("[data-event-id='e-family']");
    assert.equal(alex?.style.getPropertyValue("--ocfp-event"), "oklch(0.6509 0.1212 220.72)");
    assert.equal(shared?.style.getPropertyValue("--ocfp-event"), "var(--family-neutral)");
  });

  test("choosing a person hides the others instead of dimming them", async () => {
    const page = mountPage({});
    await flush();
    const sam = [...page.container.querySelectorAll<HTMLButtonElement>("button.ocfp-chip")].find((chip) => chip.textContent?.startsWith("Sam"));
    assert.ok(sam);
    sam.click();
    assert.equal(page.container.querySelector("[data-event-id='e-alex']"), null);
    assert.ok(page.container.querySelector("[data-event-id='e-family']"));
  });

  test("dark mode keeps a member colour that already clears 3:1", async () => {
    const page = mountPage({ mode: "dark" });
    await flush();
    const alex = page.container.querySelector<HTMLElement>("[data-event-id='e-alex']");
    assert.equal(alex?.style.getPropertyValue("--ocfp-event"), "oklch(0.72 0.14 245)");
  });

  test("missing read access shows the plain sentence and does not load", async () => {
    const page = mountPage({ canRead: false });
    await flush();
    assert.equal(page.container.textContent?.includes("You need read access to see the family week."), true);
    assert.equal([...page.container.querySelectorAll("button")].some((button) => button.textContent === "Try again"), false);
    assert.equal(page.counts().requests, 0);
    assert.equal(page.container.textContent?.includes("Pin Today on Home"), false);
  });

  test("someone who cannot write is not asked to pin Today and does not read the seed", async () => {
    const methods: unknown[] = [];
    const page = mountPage({
      defaultAgentId: "guide",
      canWrite: false,
      request: (method: unknown) => {
        methods.push(method);
        return Promise.resolve(week());
      },
    });
    await flush();
    assert.equal(methods.includes("sessions.resolve"), false);
    assert.equal(methods.includes("family.todayHome"), false);
    assert.equal(methods.includes("board.widget.put"), false);
    assert.equal(page.container.textContent?.includes("Pin Today on Home"), false);
  });

  test("a fresh Home gets Today once", async () => {
    const calls: unknown[][] = [];
    const page = mountPage({
      defaultAgentId: "guide",
      request: (method: unknown, params: unknown) => {
        calls.push([method, params]);
        if (method === "sessions.resolve") return Promise.resolve({ ok: true, key: "agent:guide:main", agentId: "guide" });
        if (method === "family.todayHome") return Promise.resolve({ seeded: false });
        if (method === "board.get") return Promise.resolve({ widgets: [] });
        return Promise.resolve(week());
      },
    });
    await flush();
    assert.equal(calls.some((call) => call[0] === "board.widget.put"), true);
    assert.equal(
      calls.some((call) => call[0] === "family.todayHome" && (call[1] as { claim?: boolean } | undefined)?.claim === true),
      true,
    );
    assert.equal(page.container.textContent?.includes("Pin Today on Home"), false);
  });

  test("a Home that already had Today, then lost it, offers to pin it again", async () => {
    const calls: unknown[][] = [];
    const page = mountPage({
      defaultAgentId: "guide",
      normalizeSessionKey: () => "agent:guide:home",
      request: (method: unknown, params: unknown) => {
        calls.push([method, params]);
        if (method === "sessions.resolve") return Promise.resolve({ ok: true, key: "agent:guide:home", agentId: "guide" });
        if (method === "family.todayHome") return Promise.resolve({ seeded: true });
        if (method === "board.get") return Promise.resolve({ widgets: [] });
        return Promise.resolve(week());
      },
    });
    await flush();
    const button = [...page.container.querySelectorAll("button")].find((item) => item.textContent === "Pin Today on Home");
    assert.ok(button);
    assert.equal(page.container.textContent?.includes("Today isn't on Home."), true);
    // The prompt owns its target even if the default agent changes before the click.
    Object.defineProperty(page.host.agents, "defaultId", { value: "another-agent" });
    button.click();
    await flush();
    assert.equal(calls.some((call) => call[0] === "board.widget.put"), true);
    assert.equal(page.container.textContent?.includes("Pin Today on Home"), false);
    assert.deepEqual(calls.find(([method]) => method === "sessions.resolve"), [
      "sessions.resolve", { key: "agent:guide:home", agentId: "guide", allowMissing: true },
    ]);
    assert.deepEqual(calls.find(([method]) => method === "board.get")?.[1], {
      sessionKey: "agent:guide:home", agentId: "guide",
    });
    assert.equal((calls.find(([method]) => method === "board.widget.put")?.[1] as { sessionKey: string }).sessionKey, "agent:guide:home");
  });

  test("an inaccessible Home does not read its board or consume the shared seed", async () => {
    const calls: unknown[][] = [];
    const page = mountPage({
      defaultAgentId: "guide",
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === "sessions.resolve") return { ok: false };
        if (method === "family.todayHome") return { seeded: false };
        if (method === "board.get") return { widgets: [] };
        return week();
      },
    });
    await flush();
    assert.equal(calls.some(([method]) => ["board.get", "board.widget.put", "family.todayHome"].includes(String(method))), false);
    assert.equal(page.container.textContent?.includes("Pin Today on Home"), false);
  });

  test("a resolved Home for another agent never receives household data", async () => {
    const page = mountPage({
      defaultAgentId: "guide",
      request: async method => {
        if (method === "sessions.resolve") return { ok: true, key: "agent:work:main", agentId: "work" };
        if (method === "family.todayHome") return { seeded: false };
        if (method === "board.get") return { widgets: [] };
        return week();
      },
    });
    await flush();
    assert.equal(page.calls.filter(([method]) => method === "sessions.resolve").length, 1);
    assert.equal(page.calls.some(([method]) => ["family.todayHome", "board.get", "board.widget.put"].includes(String(method))), false);
  });

  test("a new household or a closed page cancels a pending Home read", async () => {
    for (const change of ["household", "dispose"]) {
      const board = Promise.withResolvers<unknown>();
      let householdAgentId = "guide";
      const page = mountPage({
        defaultAgentId: "guide",
        request: async method => {
          if (method === "sessions.resolve") return { ok: true, key: "agent:guide:main", agentId: "guide" };
          if (method === "family.todayHome") return { seeded: false };
          if (method === "board.get") return board.promise;
          return { ...week(), householdAgentId };
        },
      });
      await flush();
      assert.ok(page.calls.some(([method]) => method === "board.get"));
      if (change === "dispose") page.view.dispose();
      else {
        householdAgentId = "other";
        page.fire("plugin.oc-family-pack.calendar-changed");
        await flush();
      }
      board.resolve({ widgets: [] });
      await flush();
      assert.equal(page.calls.some(([method]) => method === "board.widget.put"), false);
      assert.equal(page.calls.filter(([method]) => method === "family.todayHome").length, 1);
    }
  });

  test("reconnect checks Home only after a fresh week and write access hides or restores the prompt", async () => {
    const first = Promise.withResolvers<unknown>();
    const reload = Promise.withResolvers<unknown>();
    let reads = 0;
    let resolves = 0;
    const page = mountPage({
      defaultAgentId: "guide",
      request: async method => {
        if (method === "family.week") return ++reads === 1 ? week() : reload.promise;
        if (method === "sessions.resolve") return ++resolves === 1 ? first.promise : { ok: true, key: "agent:guide:main", agentId: "guide" };
        if (method === "family.todayHome") return { seeded: true };
        if (method === "board.get") return { widgets: [] };
        return {};
      },
    });
    await flush();
    assert.equal(resolves, 1);
    Object.assign(page.host.connection, { connected: false });
    page.notifyHost();
    first.reject(new Error("disconnected"));
    await flush();
    Object.assign(page.host.connection, { connected: true });
    page.notifyHost();
    await flush();
    assert.equal(reads, 2);
    assert.equal(resolves, 1);
    reload.resolve(week());
    await flush();
    assert.equal(resolves, 2);
    const prompt = () => page.container.textContent?.includes("Pin Today on Home");
    assert.equal(prompt(), true);
    Object.assign(page.host.connection, { canWrite: false });
    page.notifyHost();
    assert.equal(prompt(), false);
    Object.assign(page.host.connection, { canWrite: true });
    page.notifyHost();
    await flush();
    assert.equal(prompt(), true);
    assert.equal(resolves, 3);
  });

  test("a successful placement finishes recording the seed after the page closes, unless authority changed", async () => {
    for (const revoke of [false, true]) {
      const put = Promise.withResolvers<unknown>();
      const page = mountPage({
        defaultAgentId: "guide",
        request: async method => {
          if (method === "sessions.resolve") return { ok: true, key: "agent:guide:main", agentId: "guide" };
          if (method === "family.todayHome") return { seeded: false };
          if (method === "board.get") return { widgets: [] };
          if (method === "board.widget.put") return put.promise;
          return week();
        },
      });
      await flush();
      assert.ok(page.calls.some(([method]) => method === "board.widget.put"));
      page.view.dispose();
      if (revoke) Object.assign(page.host.connection, { canWrite: false });
      put.resolve({});
      await flush();
      const claims = page.calls.filter(([method, args]) => method === "family.todayHome" && (args as { claim?: boolean }).claim);
      assert.equal(claims.length, revoke ? 0 : 1);
    }
  });

  test("an unknown default agent does not invent a main Home", async () => {
    const calls: unknown[][] = [];
    mountPage({
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === "family.todayHome") return { seeded: false };
        if (method === "board.get") return { widgets: [] };
        return week();
      },
    });
    await flush();
    assert.equal(calls.some(([method]) => ["sessions.resolve", "board.get", "board.widget.put", "family.todayHome"].includes(String(method))), false);
  });

  test("Home placement waits for the default agent and settles once", async () => {
    const page = mountPage({
      request: async (method) => {
        if (method === "sessions.resolve") return { ok: true, key: "agent:guide:main", agentId: "guide" };
        if (method === "family.todayHome") return { seeded: false };
        if (method === "board.get") return { widgets: [] };
        return week();
      },
    });
    await flush();
    assert.equal(page.calls.some(([method]) => method === "sessions.resolve"), false);
    Object.defineProperty(page.host.agents, "defaultId", { value: "guide" });
    page.notifyHost();
    await flush();
    page.notifyHost();
    await flush();
    assert.equal(page.calls.filter(([method]) => method === "sessions.resolve").length, 1);
    assert.equal(page.calls.filter(([method]) => method === "board.widget.put").length, 1);
  });

  test("leaving the Family page cancels waiting for its Home target", async () => {
    const page = mountPage({});
    await flush();
    page.view.dispose();
    Object.defineProperty(page.host.agents, "defaultId", { value: "guide" });
    page.notifyHost();
    await flush();
    assert.equal(page.calls.some(([method]) => method === "sessions.resolve"), false);
  });

  test("a failed load names the failure, offers Try again, and shows the raw error", async () => {
    const page = mountPage({ result: new Error("calendar backend down") });
    await flush();
    assert.equal(page.container.querySelector(".ocfp-empty-title")?.textContent, "Couldn't load the week.");
    assert.equal(page.container.querySelector(".ocfp-muted-reason")?.textContent, "calendar backend down");
    assert.equal([...page.container.querySelectorAll("button")].some((button) => button.textContent === "Try again"), true);
  });

  test("aborting the page signal drops a late week render", async () => {
    let release: (value: unknown) => void = () => {};
    const page = mountPage({
      request: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    await flush();
    page.signal.abort();
    release(week());
    await flush();
    assert.equal(page.container.querySelector(".ocfp-title")?.textContent?.includes("September 28") ?? false, false);
    assert.equal(page.container.querySelector(".ocfp-day-tab")?.className ?? "none", "none");
  });

  test("dispose drops a chat open that resolves afterwards", async () => {
    let listener: Listen = () => {};
    let release: (value: string | null) => void = () => {};
    const page = mountPage({
      observe: (next) => {
        listener = next;
        next({ result: { sessions: [] }, loading: false, error: null });
      },
      create: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    await flush();
    const button = page.container.querySelector<HTMLButtonElement>("button.ocfp-agent");
    assert.ok(button);
    button.click();
    await flush();
    assert.equal(page.counts().creates, 1);
    page.view?.dispose();
    listener({
      result: { sessions: [{ key: "late-session", agentId: "guide", isMain: true } as never] },
      loading: false,
      error: null,
    });
    release("created-session");
    await flush();
    assert.deepEqual(page.counts().opens, []);
    assert.equal(page.container.querySelector(".ocfp-chat-error"), null);
  });

  test("a session list that never answers times out and re-enables the chat button", async (t) => {
    mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => mock.timers.reset());
    const page = mountPage({});
    await flush();
    const button = page.container.querySelector<HTMLButtonElement>("button.ocfp-agent");
    assert.ok(button);
    button.click();
    assert.equal(button.disabled, true);
    assert.equal(button.getAttribute("aria-busy"), "true");
    assert.equal(page.container.querySelector(".ocfp-chat-status")?.textContent, "Opening chat…");
    mock.timers.tick(9_999);
    await flush();
    assert.equal(button.disabled, true);
    assert.equal(page.container.querySelector(".ocfp-chat-error"), null);
    mock.timers.tick(1);
    await flush();
    assert.equal(button.disabled, false);
    assert.equal(button.hasAttribute("aria-busy"), false);
    assert.equal(page.container.querySelector(".ocfp-chat-status"), null);
    assert.equal(page.container.querySelector(".ocfp-chat-error-title")?.textContent, "Couldn't open the chat.");
    assert.equal(page.container.querySelector(".ocfp-muted-reason")?.textContent, "timed out");
    assert.deepEqual(page.counts().opens, []);
    assert.equal(page.counts().creates, 0);
  });

  test("a session list answer after the timeout does not open a chat or change the error", async (t) => {
    mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => mock.timers.reset());
    let listener: Listen = () => {};
    const page = mountPage({
      observe: (next) => {
        listener = next;
      },
    });
    await flush();
    const button = page.container.querySelector<HTMLButtonElement>("button.ocfp-agent");
    assert.ok(button);
    button.click();
    mock.timers.tick(10_000);
    await flush();
    assert.equal(page.container.querySelector(".ocfp-muted-reason")?.textContent, "timed out");
    assert.equal(button.disabled, false);
    listener({
      result: { sessions: [{ key: "late-session", agentId: "guide", isMain: true } as never] },
      loading: false,
      error: null,
    });
    await flush();
    assert.deepEqual(page.counts().opens, []);
    assert.equal(page.counts().creates, 0);
    assert.equal(page.counts().sessionDisposes, 1);
    assert.equal(button.disabled, false);
    assert.equal(page.container.querySelector(".ocfp-chat-error-title")?.textContent, "Couldn't open the chat.");
    assert.equal(page.container.querySelector(".ocfp-muted-reason")?.textContent, "timed out");
  });

  test("a synchronous observe result settles the lookup once and a later callback does nothing", async () => {
    const finals = [
      {
        first: { result: { sessions: [{ key: "main-session", agentId: "guide", isMain: true } as never] }, loading: false, error: null },
        opens: ["main-session"],
        reason: null,
      },
      {
        first: { result: null, loading: false, error: "session list failed" },
        opens: [],
        reason: "session list failed",
      },
    ] as const;
    for (const final of finals) {
      let listener: Listen = () => {};
      const page = mountPage({
        observe: (next) => {
          listener = next;
          next(final.first);
        },
      });
      await flush();
      const button = page.container.querySelector<HTMLButtonElement>("button.ocfp-agent");
      assert.ok(button);
      button.click();
      await flush();
      assert.deepEqual(page.counts().opens, [...final.opens]);
      assert.equal(page.counts().creates, 0);
      assert.equal(page.counts().sessionDisposes, 1);
      assert.equal(page.container.querySelector(".ocfp-muted-reason")?.textContent ?? null, final.reason);
      listener({
        result: { sessions: [{ key: "late-session", agentId: "guide", isMain: true } as never] },
        loading: false,
        error: null,
      });
      await flush();
      assert.deepEqual(page.counts().opens, [...final.opens]);
      assert.equal(page.counts().creates, 0);
      assert.equal(page.counts().sessionDisposes, 1);
      assert.equal(page.container.querySelector(".ocfp-muted-reason")?.textContent ?? null, final.reason);
      assert.equal(button.disabled, false);
    }
  });

  test("the phone day list does not repeat the event gap", () => {
    const css = readFileSync(new URL("./control-ui.css", import.meta.url), "utf8");
    const phone = css.slice(css.indexOf("@container ocfp (max-width: 760px)"));
    const start = phone.indexOf(".ocfp-day-events {");
    const block = phone.slice(start, phone.indexOf("}", start));
    assert.equal(block.includes("gap"), false);
    assert.equal(phone.includes("nth-child(n + 3)"), false);
    assert.equal(phone.includes("mask-image"), true);
    const filtersHidden = css.slice(css.indexOf(".ocfp-filters[hidden]"));
    const hiddenBody = filtersHidden.slice(0, filtersHidden.indexOf("}"));
    assert.equal(hiddenBody.includes("display: none"), true);
    const disabled = css.slice(css.indexOf(".ocfp-agent:disabled"));
    const disabledBody = disabled.slice(0, disabled.indexOf("}"));
    assert.equal(disabledBody.includes("opacity"), false);
    assert.equal(disabledBody.includes("var(--muted)"), true);
  });

  test("person chips keep focus, filter the week, and name the owner", async () => {
    const page = mountPage({ mode: "light" });
    await flush();
    assert.equal(page.container.querySelector(".ocfp-filters")?.getAttribute("aria-label"), "Show one person's week");
    const chips = () => [...page.container.querySelectorAll<HTMLButtonElement>("button.ocfp-chip")];
    const everyone = chips().find((chip) => chip.textContent?.startsWith("Everyone"));
    const sam = chips().find((chip) => chip.textContent?.startsWith("Sam"));
    const alexChip = chips().find((chip) => chip.textContent?.startsWith("Alex"));
    assert.equal(everyone?.getAttribute("aria-pressed"), "true");
    assert.equal(sam?.getAttribute("aria-pressed"), "false");
    assert.equal(alexChip?.style.getPropertyValue("--ocfp-chip"), "oklch(0.6509 0.1212 220.72)");
    const alex = page.container.querySelector<HTMLElement>("[data-event-id='e-alex']");
    assert.equal(alex?.querySelector(".ocfp-owner-name")?.textContent, "Alex");
    alex?.click();
    const dot = page.dialogs[0]?.content.querySelector<HTMLElement>(".ocfp-owner-dot");
    assert.equal(dot?.style.getPropertyValue("--ocfp-dot"), "oklch(0.6509 0.1212 220.72)");
    sam?.click();
    const samNow = chips().find((chip) => chip.textContent?.startsWith("Sam"));
    assert.equal(samNow?.getAttribute("aria-pressed"), "true");
    assert.equal(chips().find((chip) => chip.textContent?.startsWith("Everyone"))?.getAttribute("aria-pressed"), "false");
    assert.equal(page.container.querySelector("[data-event-id='e-alex']"), null);
    assert.ok(page.container.querySelector("[data-event-id='e-family']"));
  });

  test("a school restriction applies to labels, the dialog and the sibling filter", async () => {
    const payload = week();
    payload.calendars[0] = { key:"c0", label:"School", kind:"school", ownerIds:["alex","sam"] };
    assert.ok(payload.calendar.status === "ok");
    Object.assign(payload.calendar.data[0]!, {title:"Field trip", audienceIds:["sam"]});
    const page = mountPage({ result: payload });
    await flush();
    const card = page.container.querySelector<HTMLElement>("[data-event-id='e-alex']");
    assert.ok(card);
    assert.equal(card.querySelectorAll(".ocfp-owner-dot").length, 1);
    assert.doesNotMatch(card.getAttribute("aria-label") ?? "", /Alex/);
    card.click();
    assert.equal(page.dialogs[0]?.content.querySelector(".ocfp-who-list")?.textContent, "Sam");
    page.container.querySelector<HTMLElement>("[data-member='alex']")?.click();
    assert.equal(page.container.querySelector("[data-event-id='e-alex']"), null);
  });

  test("a merged event is one card with every owner's dot, a neutral stripe, and any owner's chip keeps it shown", async () => {
    const payload = week();
    payload.calendars.push({ key: "c1", label: "Sam", kind: "personal", ownerIds: ["sam"] });
    const alexEvent = payload.calendar.status === "ok" ? payload.calendar.data[0] : undefined;
    assert.ok(alexEvent);
    alexEvent.calendarKeys = ["c0", "c1"];
    const page = mountPage({ mode: "light", result: payload });
    await flush();
    const card = page.container.querySelector<HTMLElement>("[data-event-id='e-alex']");
    assert.equal(page.container.querySelectorAll("[data-event-id='e-alex']").length, 1);
    assert.equal(card?.style.getPropertyValue("--ocfp-event"), "var(--family-neutral)");
    assert.equal(card?.querySelector(".ocfp-owner-name")?.textContent, "Alex, Sam");
    assert.equal(card?.querySelectorAll(".ocfp-owner-dot").length, 2);
    assert.match(card?.getAttribute("aria-label") ?? "", /Alex, Sam$/);
    const sam = [...page.container.querySelectorAll<HTMLButtonElement>("button.ocfp-chip")].find((chip) => chip.textContent?.startsWith("Sam"));
    sam?.click();
    assert.ok(page.container.querySelector("[data-event-id='e-alex']"));
    page.container.querySelector<HTMLElement>("[data-event-id='e-alex']")?.click();
    const dialog = page.dialogs[0]?.content;
    assert.deepEqual([...(dialog?.querySelectorAll<HTMLElement>(".ocfp-owner-dot") ?? [])].map((dot) => dot.style.getPropertyValue("--ocfp-dot")), [
      "oklch(0.6509 0.1212 220.72)",
      card?.querySelectorAll<HTMLElement>(".ocfp-owner-dot")[1]?.style.getPropertyValue("--ocfp-dot"),
    ]);
  });

  test("a copy from a shared calendar turns a one-owner merged card neutral", async () => {
    const payload = week();
    const alexEvent = payload.calendar.status === "ok" ? payload.calendar.data[0] : undefined;
    assert.ok(alexEvent);
    payload.calendars[1] = { key: "c4", label: "Family", kind: "shared", ownerIds: [] };
    alexEvent.calendarKeys = ["c0", "c4"];
    const page = mountPage({ mode: "light", result: payload });
    await flush();
    const card = page.container.querySelector<HTMLElement>("[data-event-id='e-alex']");
    assert.equal(card?.style.getPropertyValue("--ocfp-event"), "var(--family-neutral)");
    assert.equal(card?.querySelector(".ocfp-owner-name")?.textContent, "Alex");
  });

  test("a named colour still paints the week in light mode", async () => {
    const payload = week();
    const alexMember = payload.members[0];
    assert.ok(alexMember);
    alexMember.color = "blue";
    const page = mountPage({ mode: "light", result: payload });
    await flush();
    assert.equal(page.container.querySelector(".ocfp-title")?.textContent, "Sep 28 – Oct 4");
    const alex = page.container.querySelector<HTMLElement>("[data-event-id='e-alex']");
    assert.equal(alex?.style.getPropertyValue("--ocfp-event"), "blue");
    alexMember.color = "not-a-color";
    const fallback = mountPage({ mode: "light", result: payload });
    await flush();
    assert.equal(fallback.container.querySelector(".ocfp-title")?.textContent, "Sep 28 – Oct 4");
    assert.equal(fallback.container.querySelector<HTMLElement>("[data-event-id='e-alex']")?.style.getPropertyValue("--ocfp-event"), "#211e1a");
  });

  test("previous and next are disabled when the week cannot move", async () => {
    const early = week();
    early.range = { start: "2026-08-03", end: "2026-08-09", timezone: "UTC" };
    const earlyPage = mountPage({ result: early });
    await flush();
    const earlyPrev = earlyPage.container.querySelector<HTMLButtonElement>("[aria-label='Previous week']");
    const earlyNext = earlyPage.container.querySelector("[aria-label='Next week']");
    assert.equal(earlyPrev?.tagName, "BUTTON");
    assert.equal(earlyPrev?.disabled, true);
    assert.equal(earlyNext?.tagName, "A");
    const late = week();
    late.range = { start: "2027-09-27", end: "2027-10-03", timezone: "UTC" };
    const latePage = mountPage({ result: late });
    await flush();
    const latePrev = latePage.container.querySelector("[aria-label='Previous week']");
    const lateNext = latePage.container.querySelector<HTMLButtonElement>("[aria-label='Next week']");
    assert.equal(latePrev?.tagName, "A");
    assert.equal(lateNext?.tagName, "BUTTON");
    assert.equal(lateNext?.disabled, true);
  });

  test("a start clamped to the browser date is reclamped once to the family today", async () => {
    const browser = browserToday();
    const first = boundWeekStart("2020-01-01", browser);
    const second = boundWeekStart("2020-01-01", "2026-09-30");
    const page = mountPage({ props: { start: "2020-01-01" } });
    await flush();
    const weekCalls = page.calls.filter((call) => call[0] === "family.week");
    assert.deepEqual(new Set(weekCalls.map((call) => call[0])), new Set(["family.week"]));
    const starts = weekCalls.map((call) => (call[1] as { start?: string } | undefined)?.start);
    assert.deepEqual(starts, first === second ? [first] : [first, second]);
    assert.equal(page.container.querySelector(".ocfp-title")?.textContent, "Sep 28 – Oct 4");
  });

  test("with no members, one setup state replaces the calendar and weather hints", async () => {
    const empty: WeekPayload = {
      ...week(),
      members: [],
      calendars: [],
      calendar: { status: "unconfigured", hint: "Add a calendar." },
    };
    const page = mountPage({ result: empty });
    await flush();
    const text = page.container.textContent ?? "";
    assert.equal(text.includes("Set up your family"), true);
    assert.equal(text.includes("openclaw family setup"), true);
    assert.equal(text.includes("Connect your family calendars"), false);
    assert.equal(text.includes("Weather is not set up."), false);
    assert.equal(page.container.querySelectorAll(".ocfp-notice").length, 1);
    assert.equal(page.container.querySelector(".ocfp-weather"), null);
    assert.equal(page.container.querySelector(".ocfp-layout")?.classList.contains("is-single"), true);
  });

  test("once members exist, the calendar and weather hints come back", async () => {
    const page = mountPage({ result: { ...week(), calendar: { status: "unconfigured", hint: "Add a calendar." } } });
    await flush();
    const text = page.container.textContent ?? "";
    assert.equal(text.includes("Set up your family"), false);
    assert.equal(text.includes("Connect your family calendars"), true);
    assert.equal(text.includes("Weather is not set up."), true);
  });

  test("the Family chat strip stays on the household agent for kids and parents", async () => {
    const fleet = [
      { id: "household", kind: "assistant", name: "Household", identity: { name: "Household" } },
      { id: "coding", kind: "assistant", name: "Coding", identity: { name: "Coding" } },
    ];
    const kidPage = mountPage({
      canWrite: false,
      agents: fleet,
      defaultAgentId: "household",
      result: { ...week(), viewer: { role: "kid", memberId: "riley" }, householdAgentId: "household" },
    });
    await flush();
    const kidButtons = [...kidPage.container.querySelectorAll<HTMLButtonElement>("button.ocfp-agent")].map((btn) => btn.textContent);
    assert.deepEqual(kidButtons, ["Household"]);

    const parentPage = mountPage({
      canWrite: true,
      agents: fleet,
      defaultAgentId: "household",
      result: { ...week(), viewer: { role: "parent", memberId: "alex" }, householdAgentId: "household" },
    });
    await flush();
    const parentButtons = [...parentPage.container.querySelectorAll<HTMLButtonElement>("button.ocfp-agent")].map((btn) => btn.textContent);
    assert.deepEqual(parentButtons, ["Household"]);
    assert.equal(parentPage.calls.some(([method]) => method === "sessions.resolve" || method === "board.get" || method === "board.widget.put"), false);
    const { householdAgentId, ...unassigned } = week();
    const unset = mountPage({ agents: [fleet[1]!], defaultAgentId: "coding", result: unassigned });
    await flush();
    assert.equal(unset.container.querySelector("button.ocfp-agent"), null);
    assert.equal(unset.calls.some(([method]) => method === "sessions.resolve"), false);
  });
});

test("the latest brief is one quiet line at the end of the stack, above the chat strip", async () => {
  let releaseWeek: (value: unknown) => void = () => {};
  const weekGate = new Promise((resolve) => {
    releaseWeek = resolve;
  });
  const waiting = mountPage({
    request: (method) => (method === "family.deliveryStatus" ? Promise.resolve({ line: "Daily brief sent to Alex.", failed: false }) : weekGate),
  });
  await flush();
  assert.equal(waiting.container.querySelector(".ocfp-delivery"), null, "hidden while the week is still loading");
  assert.equal(waiting.container.textContent?.includes("Loading the week"), true);
  releaseWeek(week());
  await flush();
  const line = waiting.container.querySelector<HTMLElement>(".ocfp-delivery");
  const strip = waiting.container.querySelector(".ocfp-chat-strip");
  assert.ok(line);
  assert.equal(line.getAttribute("role"), "status");
  assert.equal(line.classList.contains("is-failed"), false);
  assert.equal(line.textContent, "Daily brief sent to Alex.");
  assert.equal(line.parentElement?.classList.contains("ocfp-stack"), true);
  assert.equal(line.nextElementSibling, null);
  assert.equal(line.parentElement?.nextElementSibling, strip);
  assert.equal(waiting.container.querySelector(".ocfp-today"), null);
  assert.equal(waiting.container.querySelector<HTMLElement>(".ocfp-stale")?.hidden, true);

  const missed = mountPage({
    request: (method) => Promise.resolve(method === "family.deliveryStatus" ? { line: "Daily brief did not send to Alex.", failed: true } : week()),
  });
  await flush();
  const failedLine = missed.container.querySelector<HTMLElement>(".ocfp-delivery");
  assert.equal(failedLine?.getAttribute("role"), "alert");
  assert.equal(failedLine?.classList.contains("is-failed"), true);
  assert.equal(failedLine?.querySelector("svg")?.getAttribute("aria-hidden"), "true");
  assert.equal(failedLine?.textContent?.includes("Daily brief did not send to Alex."), true);
  assert.equal(failedLine?.textContent?.includes("discord"), false);

  const empty = mountPage({
    request: (method) => Promise.resolve(method === "family.deliveryStatus" ? { line: "No brief has been sent yet.", failed: false } : week()),
  });
  await flush();
  assert.equal(empty.container.querySelector(".ocfp-delivery")?.textContent, "No brief has been sent yet.");

  const unread = mountPage({
    request: (method) => (method === "family.deliveryStatus" ? Promise.reject(new Error("disk")) : Promise.resolve(week())),
  });
  await flush();
  const unreadLine = unread.container.querySelector(".ocfp-delivery");
  assert.equal(unreadLine?.textContent, "Couldn't check the last brief.");
  assert.equal(unreadLine?.textContent?.includes("disk"), false);

  const weekDown = mountPage({
    request: (method) => (method === "family.deliveryStatus" ? Promise.resolve({ line: "Weekly brief sent.", failed: false }) : Promise.reject(new Error("calendar down"))),
  });
  await flush();
  assert.equal(weekDown.container.textContent?.includes("Couldn't load the week."), true);
  assert.equal(weekDown.container.querySelector(".ocfp-delivery")?.textContent, "Weekly brief sent.");

  const denied = mountPage({ canRead: false });
  await flush();
  assert.equal(denied.container.querySelector(".ocfp-delivery"), null);
});

test("the today widget is a second surface and renders only the highlight lines", async () => {
  const widgets: { id: string; label: string }[] = [];
  familyUi.activate({
    signal: AbortSignal.abort(),
    ui: {
      registerNavigation() {},
      registerPage() {},
      registerWidget(widget: { id: string; label: string }) {
        widgets.push({ id: widget.id, label: widget.label });
      },
    },
  } as unknown as ControlUiHost);
  assert.deepEqual(widgets, [{ id: "family-today", label: "Today" }]);

  const mountWidget = (page: ReturnType<typeof mountPage>) => {
    const signal = new AbortController();
    mounted.push(signal);
    const holder = page.document.createElement("div");
    const handle = mountTodayWidget(holder, {
      host: page.host,
      signal: signal.signal,
      props: {},
      presented: true,
      mountDefault: () => () => {},
    } as ControlUiViewContext);
    return { holder, signal, handle };
  };

  const page = mountPage({
    request: (method, params) => {
      if (method === "family.todayView") {
        return Promise.resolve({ date: "2026-09-30", highlights: ["⏰ Dentist in 90 min"], exceptions: [{ title: "Secret trip" }] });
      }
      return Promise.resolve(week());
    },
  });
  const shown = mountWidget(page);
  assert.equal(shown.holder.querySelector(".ocfp-today-title")?.textContent, "Today");
  assert.equal(shown.holder.querySelector("[role=status]")?.textContent, "Loading today");
  assert.equal(shown.holder.querySelector(".ocfp-today")?.getAttribute("aria-busy"), "true");
  await flush();
  assert.equal(shown.holder.querySelector(".ocfp-today")?.getAttribute("aria-busy"), null);
  assert.deepEqual(
    [...shown.holder.querySelectorAll(".ocfp-today p")].map((node) => node.textContent),
    ["⏰ Dentist in 90 min"],
  );
  assert.equal(shown.holder.textContent?.includes("Secret trip"), false);
  assert.equal(page.container.querySelector(".ocfp-today"), null);
  shown.signal.abort();
  assert.equal(shown.holder.querySelector(".ocfp-today"), null);

  const quiet = mountWidget(
    mountPage({
      request: (method) => {
        if (method === "family.todayView") {
          return Promise.resolve({ date: "2026-09-30", highlights: ["Looks like a quiet day — nothing urgent."], exceptions: [] });
        }
        return Promise.resolve(week());
      },
    }),
  );
  await flush();
  assert.equal(quiet.holder.querySelector(".ocfp-today p")?.textContent, "Looks like a quiet day — nothing urgent.");
  assert.equal(quiet.holder.querySelector(".ocfp-today p")?.classList.contains("is-muted"), true);
  quiet.signal.abort();

  const broken = mountWidget(
    mountPage({
      request: (method) => {
        if (method === "family.todayView") return Promise.reject(new Error("disk"));
        return Promise.resolve(week());
      },
    }),
  );
  await flush();
  const error = broken.holder.querySelector(".ocfp-today p");
  assert.equal(error?.textContent, "Couldn't load today.");
  assert.equal(error?.getAttribute("role"), "alert");
  assert.equal(broken.holder.textContent?.includes("disk"), false);
  broken.signal.abort();

  const denied = mountWidget(mountPage({ canRead: false }));
  assert.equal(denied.holder.querySelector(".ocfp-today p")?.textContent, "You need read access to see today.");
  denied.signal.abort();
});

test("the weather card says how old the station's reading is", () => {
  const now = Date.parse("2026-10-04T12:00:00Z");
  assert.equal(observedText("2026-10-04T11:59:30Z", now), "observed just now");
  assert.equal(observedText("2026-10-04T11:48:00Z", now), "observed 12 min ago");
  assert.equal(observedText("2026-10-04T10:15:00Z", now), "observed 1 h 45 min ago");
  assert.equal(observedText("2026-10-04T12:05:00Z", now), "observed just now", "a clock a little behind the station's");
  assert.equal(observedText(undefined, now), "");
  assert.equal(observedText("not a time", now), "");
});

test("the weather card shows the advice line, the first alert, and the reading's age", async () => {
  const observedAt = new Date(Date.now() - 12 * 60_000).toISOString();
  const page = mountPage({
    result: {
      ...week(),
      weather: {
        status: "ok",
        data: {
          stationName: "Halifax",
          observedAt,
          tempC: 14.5,
          condition: "Mostly Cloudy",
          forecast: [],
          sourceUrl: "https://weather.gc.ca/",
          recommendation: { summary: "Mostly Cloudy · 14°C. Bring a light jacket or layer.", clothing: ["light jacket or layer"], alerts: ["Rain likely this evening (6pm) (~61% chance)"], severity: "low" },
        },
      },
    },
  });
  await flush();
  const advice = [...page.container.querySelectorAll(".ocfp-weather-advice")].map((node) => node.textContent);
  assert.deepEqual(advice, ["Mostly Cloudy · 14°C. Bring a light jacket or layer.", "Rain likely this evening (6pm) (~61% chance)"]);
  assert.equal(page.container.querySelector(".ocfp-weather-temp")?.textContent, "14°", "rounded as the advice line rounds it");
  assert.equal(page.container.querySelector(".ocfp-weather .ocfp-source-note")?.textContent, "Environment Canada · observed 12 min ago");
});

test("someone with no calendars of their own gets one notice and blank days", async () => {
  const page = mountPage({ result: { ...week(), calendars: [], calendar: { status: "hidden" } } });
  await flush();
  const text = page.container.textContent ?? "";
  assert.equal(page.container.querySelectorAll(".ocfp-notice").length, 1);
  assert.equal(text.includes("No calendars for you yet"), true);
  assert.equal(text.includes("Ask a parent to share a calendar with you."), true);
  assert.equal(text.includes("Nothing planned"), false);
  assert.equal(text.includes("Connect your family calendars"), false);
  assert.equal(text.includes("Calendar not connected"), false);
  assert.ok(page.container.querySelector(".ocfp-weather"));
});

function browserToday(now = new Date()) {
  return `${String(now.getFullYear()).padStart(4, "0")}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

test("the stale line names the day by the family's midnight, not UTC's", () => {
  const timezone = "America/Halifax";
  const clock = {
    time: new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "numeric", minute: "2-digit" }),
    weekday: new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short" }),
    timezone,
  };
  const lastGood = Date.parse("2026-10-02T23:30:00.000Z"); // Fri 8:30 PM in Halifax
  assert.equal(staleText(lastGood, Date.parse("2026-10-03T02:59:00.000Z"), clock), "Last updated at 8:30 PM", "a new UTC day, still Friday at home");
  assert.equal(staleText(lastGood, Date.parse("2026-10-03T03:01:00.000Z"), clock), "Last updated Fri 8:30 PM");
});

describe("calendar freshness", { concurrency: 1 }, () => {
  const CHANGED = "plugin.oc-family-pack.calendar-changed";
  const CHECKED = "plugin.oc-family-pack.calendar-checked";

  test("calendar-changed refetches the week in place and keeps focus on the same event", async () => {
    let answer = week();
    let weekReads = 0;
    const page = mountPage({ request: (method) => {
      if (method === "family.week") weekReads += 1;
      return Promise.resolve(answer);
    } });
    await flush();
    let active: Element | null = null;
    Object.defineProperty(page.document, "activeElement", { get: () => active, configurable: true });
    const focus = Object.getOwnPropertyDescriptor(globalThis.HTMLElement.prototype, "focus");
    globalThis.HTMLElement.prototype.focus = function (this: HTMLElement) {
      active = this;
    };
    try {
      page.container.querySelector<HTMLElement>("[data-event-id='e-alex']")?.focus();
      answer = week();
      if (answer.calendar.status === "ok") answer.calendar.data[0]!.title = "Dentist (moved)";
      page.fire(CHANGED, { reason: "external", calendarKeys: [], at: "2026-09-30T14:00:00.000Z" });
      await flush();
      assert.equal(weekReads, 2);
      const card = page.container.querySelector<HTMLElement>("[data-event-id='e-alex']");
      assert.equal(card?.querySelector(".ocfp-event-title")?.textContent, "Dentist (moved)");
      assert.ok(active !== null && active === card, "focus moves to the re-rendered card");
      assert.equal(page.container.querySelector(".ocfp-week-grid")?.classList.contains("is-entering"), false);
    } finally {
      if (focus) Object.defineProperty(globalThis.HTMLElement.prototype, "focus", focus);
    }
  });

  test("the stale line stays hidden while fresh, counts minutes after 6, and shows the clock after an hour", async (t) => {
    mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.parse("2026-09-30T13:40:00.000Z") });
    t.after(() => mock.timers.reset());
    const page = mountPage({});
    await flush();
    const line = () => page.container.querySelector<HTMLElement>(".ocfp-stale");
    const shown = () => (line()?.hidden ? "" : (line()?.textContent ?? ""));
    assert.equal(shown(), "");
    mock.timers.tick(6 * 60_000);
    assert.equal(shown(), "", "exactly six minutes is still fresh");
    mock.timers.tick(30_000);
    assert.equal(shown(), "Last updated 6 min ago");
    mock.timers.tick(6 * 60_000);
    assert.equal(shown(), "Last updated 12 min ago");
    page.fire(CHECKED);
    assert.equal(shown(), "", "a successful poll makes the week fresh again");
    mock.timers.tick(60 * 60_000);
    assert.equal(shown(), "Last updated at 1:52 PM");
    mock.timers.tick(9 * 60 * 60_000 + 7 * 60_000);
    assert.equal(shown(), "Last updated at 1:52 PM", "11:59 PM is still the same day");
    mock.timers.tick(60_000);
    assert.equal(shown(), "Last updated Wed 1:52 PM", "after midnight the line names the day");
    assert.doesNotMatch(page.container.textContent ?? "", /error|failed/i);
  });

  test("leaving the page drops both event listeners", async () => {
    const page = mountPage({});
    await flush();
    assert.deepEqual([...page.listeners.keys()].sort(), [CHANGED, CHECKED]);
    page.signal.abort();
    assert.equal(page.listeners.size, 0);
  });
});

describe("editing from the event dialog", { concurrency: 1 }, () => {
  /** A page whose writes wait until the test answers them. */
  function editPage(flags: Partial<Pick<WeekPayload, "canEdit" | "calendarsReadOnly">>) {
    const writes: { payload: Record<string, unknown>; answer: (value: unknown) => void; fail: (error: Error) => void }[] = [];
    const page = mountPage({
      result: { ...week(), ...flags },
      request: (method, params) => {
        if (method !== "family.pageWrite") return Promise.resolve({ ...week(), ...flags });
        return new Promise((resolve, reject) => {
          writes.push({ payload: params as Record<string, unknown>, answer: (result) => resolve(result), fail: reject });
        });
      },
    });
    return { page, writes };
  }
  async function openDentist(page: ReturnType<typeof mountPage>) {
    await flush();
    page.container.querySelector<HTMLElement>("[data-event-id='e-alex']")?.click();
    const dialog = page.dialogs.at(-1)?.content;
    assert.ok(dialog);
    const buttons = () => Object.fromEntries([...dialog.querySelectorAll<HTMLButtonElement>("button")].map((button) => [button.textContent ?? "", button]));
    return { dialog, buttons };
  }

  test("no edit controls without operator.write, and the read-only notice instead of them while the grant is read-only", async () => {
    const guest = await openDentist(editPage({ canEdit: false, calendarsReadOnly: false }).page);
    assert.deepEqual(Object.keys(guest.buttons()).filter((name) => name), []);
    assert.equal(guest.dialog.querySelector("input"), null);
    const readOnly = await openDentist(editPage({ canEdit: true, calendarsReadOnly: true }).page);
    assert.equal(readOnly.dialog.querySelector(".ocfp-dialog-note")?.textContent, READ_ONLY_HERE);
    assert.deepEqual(Object.keys(readOnly.buttons()).filter((name) => name), []);
  });

  test("Delete sends one write with a fresh requestId, no confirm, and both buttons stay disabled until the reply shows inline", async () => {
    const { page, writes } = editPage({ canEdit: true, calendarsReadOnly: false });
    const { dialog, buttons } = await openDentist(page);
    assert.equal(buttons().Save?.disabled, true);
    assert.notEqual(buttons().Save?.parentElement, buttons().Delete?.parentElement);
    buttons().Delete?.click();
    await flush();
    assert.equal(writes.length, 1);
    assert.deepEqual(Object.keys(writes[0]!.payload).sort(), ["id", "op", "requestId"]);
    assert.equal(writes[0]!.payload.op, "delete");
    assert.equal(writes[0]!.payload.id, "e-alex");
    assert.match(String(writes[0]!.payload.requestId), /^[0-9a-f]{32}$/);
    assert.deepEqual([buttons().Save?.disabled, buttons().Delete?.disabled], [true, true]);
    buttons().Delete?.click();
    await flush();
    assert.equal(writes.length, 1);
    writes[0]!.answer({ ok: true, message: "Deleted **Dentist** from Alex's calendar. It was Wednesday September 30 at 1:30 PM." });
    await flush();
    const status = dialog.querySelector(".ocfp-dialog-status");
    assert.equal(status?.textContent, "Deleted Dentist from Alex's calendar. It was Wednesday September 30 at 1:30 PM.");
    assert.equal(status?.querySelector("strong")?.textContent, "Dentist");
    assert.equal(buttons().Delete?.disabled, false);
  });

  test("Save sends only what changed, and a failed request shows ux's line instead of the host's text", async () => {
    const { page, writes } = editPage({ canEdit: true, calendarsReadOnly: false });
    const { dialog, buttons } = await openDentist(page);
    const title = dialog.querySelector<HTMLInputElement>("input[aria-label='Title']");
    assert.ok(title);
    title.value = "Dentist (Sam)";
    title.dispatchEvent(new page.Event("input"));
    assert.equal(buttons().Save?.disabled, false);
    buttons().Save?.click();
    await flush();
    assert.deepEqual({ ...writes[0]!.payload, requestId: "x" }, { op: "update", title: "Dentist (Sam)", id: "e-alex", requestId: "x" });
    writes[0]!.fail(new Error("tool execution failed: SQLITE_IOERR"));
    await flush();
    assert.equal(dialog.querySelector(".ocfp-dialog-status")?.textContent, "Something went wrong checking that, so I didn't change Dentist.");
    buttons().Save?.click();
    await flush();
    assert.notEqual(writes[1]?.payload.requestId, writes[0]?.payload.requestId);
  });
});
