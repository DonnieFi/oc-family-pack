import {
  defineControlUiPlugin,
  type ControlUiAgent,
  type ControlUiComponentHandle,
  type ControlUiDialogProps,
  type ControlUiHost,
  type ControlUiSessionListSubscription,
  type ControlUiViewContext,
  type ControlUiWidget,
} from "openclaw/plugin-sdk/control-ui";
import { createFeatureClient } from "openclaw/plugin-sdk/feature-contract";
import { contract, PAGE_WRITE_METHOD, TODAY_VIEW_METHOD, TODAY_WIDGET_ID, WEEK_METHOD } from "./contract.ts";
import { homeSessionKey, seededFlag, todayHomeDecision, todayPutParams, widgetsOf, TODAY_HOME_METHOD } from "./today-home.ts";
import { DELIVERY_STATUS_METHOD } from "./delivery-status.ts";
import { DEFAULT_VOCABULARY } from "./classify.ts";
import { mixTowardInk } from "./contrast.ts";
import { roundHalfEven } from "./recommendation.ts";
import type { CalendarRef, FamilyEvent, Member, TodayPayload, WeekPayload } from "./types.ts";
import { addDays, boundWeekStart, localDate, pageWeekStart } from "./week.ts";
import { somethingWrongLine } from "./write-lines.ts";

type PageWriteResult = { ok: boolean; message: string };
import { PEOPLE_PAGE_ID } from "./directory-contract.ts";
import { mountPeoplePage } from "./directory-ui.ts";
import "./control-ui.css";

const PAGE_ID = "family";
/** ux: say nothing while the week is fresh; after this long without a good read, one quiet line. */
const STALE_AFTER_MS = 6 * 60_000;
const STALE_TICK_MS = 30_000;
/** ux: what a parent or the owner sees in place of edit controls while the Google grant is read-only. */
export const READ_ONLY_HERE = "Calendars are read-only here.";

/** A fresh id per submit. crypto.randomUUID needs a secure context; a LAN Control UI may not be one. */
function newRequestId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** ux's lines bold the event name with **; everything else is plain text. */
function lineNodes(text: string): (Node | string)[] {
  return text.split("**").map((part, index) => (index % 2 === 1 ? h("strong", {}, part) : part));
}

type Load =
  | { kind: "loading" }
  | { kind: "denied" }
  | { kind: "ready"; week: WeekPayload }
  | { kind: "failed"; message: string };
type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | boolean | undefined>;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value !== undefined && value !== false) node.setAttribute(name, value === true ? "" : value);
  }
  node.append(...children.filter((child): child is Node | string => child !== null && child !== undefined && child !== false));
  return node;
}

function on<T extends HTMLElement, E extends keyof HTMLElementEventMap>(node: T, type: E, listener: (event: HTMLElementEventMap[E]) => void): T {
  node.addEventListener(type, listener);
  return node;
}

function paint<T extends HTMLElement>(node: T, vars: Record<string, string>): T {
  for (const [name, value] of Object.entries(vars)) node.style.setProperty(name, value);
  return node;
}

const ICONS = {
  calendar: ["M8 2v4M16 2v4", "M3 10h18", "M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"],
  cloud: ["M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9z"],
  alert: ["M12 9v4M12 17h.01", "M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"],
  prev: ["m15 18-6-6 6-6"],
  next: ["m9 18 6-6-6-6"],
  close: ["M18 6 6 18M6 6l12 12"],
  external: ["M15 3h6v6", "M10 14 21 3", "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"],
} as const;

function icon(name: keyof typeof ICONS): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ICONS[name]) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

/** Setup hints mark commands with backticks. */
const richText = (text: string) => text.split("`").map((part, index) => (index % 2 ? h("code", {}, part) : part));

const emptyState = (iconName: keyof typeof ICONS, title: string, text: string) =>
  h("div", { class: "ocfp-empty" }, h("div", { class: "ocfp-empty-title" }, icon(iconName), title), h("p", {}, ...richText(text)));

function formats(timezone: string, locale: string) {
  const utc = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...options });
  return {
    weekday: utc({ weekday: "short" }),
    day: utc({ day: "numeric" }),
    month: utc({ month: "long" }),
    monthDay: utc({ month: "short", day: "numeric" }),
    long: utc({ weekday: "long", month: "long", day: "numeric" }),
    year: utc({ year: "numeric" }),
    time: new Intl.DateTimeFormat(locale, { timeZone: timezone, hour: "numeric", minute: "2-digit" }),
    localWeekday: new Intl.DateTimeFormat(locale, { timeZone: timezone, weekday: "short" }),
    when: new Intl.DateTimeFormat(locale, { timeZone: timezone, weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" }),
  };
}

const noon = (date: string) => new Date(`${date}T12:00:00Z`);

const isWeekend = (date: string) => [0, 6].includes(noon(date).getUTCDay());

/** Only shared calendars fed this event, so it belongs to the whole family. */
const isFamilyOnly = (sources: readonly CalendarRef[]) => sources.length > 0 && sources.every((calendar) => calendar.kind === "shared");

/** Owners of every source calendar, once each, in roster order. */
const rosterOwners = (week: WeekPayload, sources: readonly CalendarRef[]) => {
  const ids = new Set(sources.flatMap((calendar) => calendar.ownerIds));
  return week.members.flatMap((member) => (ids.has(member.memberId) ? [member.memberId] : []));
};

/** Attributes that name the same control across a re-render, most specific first. */
const FOCUS_KEYS = ["data-event-id", "data-member", "data-date", "aria-label", "class"];

/**
 * Remembers which control inside `root` has focus, by an attribute that survives
 * a re-render, and returns a function that focuses its replacement. A control
 * that is gone (a deleted event) leaves focus where the browser puts it.
 */
function focusTarget(root: HTMLElement): ((root: HTMLElement) => void) | undefined {
  const active = root.ownerDocument.activeElement;
  if (!(active instanceof HTMLElement) || active === root || !root.contains(active)) return undefined;
  const name = FOCUS_KEYS.find((key) => active.hasAttribute(key));
  if (!name) return undefined;
  const value = active.getAttribute(name);
  return (next) => {
    const match = [...next.querySelectorAll<HTMLElement>(`[${name}]`)].find((node) => node.getAttribute(name) === value);
    match?.focus({ preventScroll: true });
  };
}

export type StaleClock = { time: Intl.DateTimeFormat; weekday: Intl.DateTimeFormat; timezone: string };

/**
 * "Last updated 12 min ago", then the clock time once it is an hour old, with
 * the weekday once the read was on an earlier local day; nothing while fresh.
 */
/**
 * How old the station's reading is, for the card's source line. The card can come from a cache up to
 * 30 minutes old, so the time of the reading alone would not say how stale it is.
 */
export function observedText(observedAt: string | undefined, now: number): string {
  const time = observedAt === undefined ? Number.NaN : Date.parse(observedAt);
  if (Number.isNaN(time)) return "";
  const minutes = Math.max(0, Math.floor((now - time) / 60_000));
  if (minutes < 1) return "observed just now";
  if (minutes < 60) return `observed ${minutes} min ago`;
  return `observed ${Math.floor(minutes / 60)} h ${minutes % 60} min ago`;
}

export function staleText(lastGood: number, now: number, clock: StaleClock): string {
  const age = now - lastGood;
  if (age <= STALE_AFTER_MS) return "";
  if (age < 60 * 60_000) return `Last updated ${Math.floor(age / 60_000)} min ago`;
  const at = new Date(lastGood);
  if (localDate(lastGood, clock.timezone) !== localDate(now, clock.timezone)) {
    return `Last updated ${clock.weekday.format(at)} ${clock.time.format(at)}`;
  }
  return `Last updated at ${clock.time.format(at)}`;
}

/**
 * Runs `load` now, again on every reconnect, and whenever `refresh` is called.
 * An answer that a newer load or the returned stop overtook is dropped.
 */
function watchRequest<T>(
  host: ControlUiHost,
  load: () => Promise<T>,
  onChange: (value: T) => void,
  onError: (error: Error) => void,
): { stop: () => void; refresh: () => void } {
  let stopped = false;
  let generation = 0;
  let connected = host.connection.connected;
  const refresh = () => {
    const current = ++generation;
    if (stopped || !host.connection.connected) return;
    load().then(
      (value) => {
        if (!stopped && current === generation) onChange(value);
      },
      (error: unknown) => {
        if (!stopped && current === generation) onError(error instanceof Error ? error : new Error(String(error)));
      },
    );
  };
  const stopHost = host.subscribe(() => {
    if (connected === host.connection.connected) return;
    connected = host.connection.connected;
    refresh();
  });
  refresh();
  return {
    stop: () => {
      stopped = true;
      stopHost();
    },
    refresh,
  };
}

/**
 * Place Today on a fresh Home once. A week payload is not a board, so a
 * request that does not answer `{ seeded }` does nothing. A kid, who cannot
 * write, is not asked and does not consume the seed.
 */
type TodayHomeTarget = { sessionKey: string; agentId: string };

/** Plugin activation can precede agents.list. Wait for its target instead of guessing main. */
function startTodayHome(host: ControlUiHost, onPrompt: (target: TodayHomeTarget | null) => void, signal = host.signal): () => void {
  let started = false;
  let unsubscribe: (() => void) | undefined;
  const stop = () => {
    unsubscribe?.();
    unsubscribe = undefined;
    signal.removeEventListener("abort", stop);
  };
  const ready = () => {
    if (started || signal.aborted || !host.connection.connected || !host.agents.defaultId?.trim()) return;
    started = true;
    stop();
    void settleTodayHome(host, onPrompt, signal);
  };
  if (!signal.aborted) {
    signal.addEventListener("abort", stop, { once: true });
    unsubscribe = host.subscribe(ready);
    // A host may notify synchronously while subscribing.
    if (started) stop();
    else ready();
  }
  return stop;
}

export async function settleTodayHome(host: ControlUiHost, onPrompt: (target: TodayHomeTarget | null) => void, signal = host.signal): Promise<void> {
  try {
    if (signal.aborted) return;
    if (!host.connection?.canRead || !host.connection.canWrite || typeof host.request !== "function") {
      onPrompt(null);
      return;
    }
    const agentId = host.agents.defaultId?.trim();
    const alias = homeSessionKey(agentId);
    if (!agentId || !alias) {
      onPrompt(null);
      return;
    }
    // Home may belong to another operator. Resolve visibility before reading its board
    // or consuming the shared seed; never substitute the currently selected chat.
    const resolved = await host.request<{ ok: boolean; key?: string; agentId?: string }>("sessions.resolve", {
      key: host.sessions.normalizeKey(alias), agentId, allowMissing: true,
    });
    if (signal.aborted || !resolved.ok || !resolved.key || !resolved.agentId) {
      onPrompt(null);
      return;
    }
    const target = { sessionKey: resolved.key, agentId: resolved.agentId };
    const seeded = seededFlag(await host.request(TODAY_HOME_METHOD, {}));
    if (signal.aborted || seeded === undefined) {
      onPrompt(null);
      return;
    }
    const widgets = widgetsOf(await host.request("board.get", target));
    if (signal.aborted || widgets === undefined) {
      onPrompt(null);
      return;
    }
    const decision = todayHomeDecision({ canWrite: true, seeded, widgets });
    if (decision === "place") {
      await host.request("board.widget.put", { ...todayPutParams(target.sessionKey), agentId: target.agentId });
      if (signal.aborted) return;
      await host.request(TODAY_HOME_METHOD, { claim: true });
      onPrompt(null);
      return;
    }
    onPrompt(decision === "prompt" ? target : null);
  } catch {
    onPrompt(null);
  }
}

export function mountFamilyPage(container: HTMLElement, initial: ControlUiViewContext) {
  const host: ControlUiHost = initial.host;
  const content = h("div", { class: "ocfp-stack" });
  const chatStrip = h("section", { class: "ocfp-chat-strip ocfp-panel", "aria-label": "Chat with an agent" });
  const deliveryLine = h("p", { class: "ocfp-delivery" });
  const dialogHolder = h("div");
  const root = h("div", { class: "oc-family-pack" }, h("div", { class: "ocfp-app" }, content, chatStrip), dialogHolder);
  container.append(root);

  const browserToday = (now = new Date()) =>
    `${String(now.getFullYear()).padStart(4, "0")}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  /** `?start=` is clamped to 8 weeks back through 52 weeks ahead of the family's today, not the browser's. */
  let rawStart = typeof initial.props.start === "string" ? initial.props.start : undefined;
  let todayAnchor = browserToday();
  let start = boundWeekStart(rawStart, todayAnchor);
  const syncAnchor = (serverToday: string) => {
    if (serverToday === todayAnchor) return false;
    todayAnchor = serverToday;
    const next = boundWeekStart(rawStart, todayAnchor);
    if (next === start) return false;
    start = next;
    return true;
  };
  /** Light mode mixes a member colour toward ink. An unreadable colour becomes ink instead of throwing. */
  const accentOnCard = (color: string) => {
    const theme = getComputedStyle(document.documentElement);
    const ink = theme.getPropertyValue("--text-strong").trim() || "#211e1a";
    const card = theme.getPropertyValue("--card").trim() || "#ffffff";
    const light = document.documentElement.getAttribute("data-theme-mode") === "light";
    if (!light || color.startsWith("var(")) return color;
    return mixTowardInk(color, ink, card).color;
  };
  let person: string | null = null;
  /** Homework stays under the day, collapsed, until someone opens it. */
  let homeworkOpen = false;
  let selectedDay = "";
  let dialog: ControlUiComponentHandle<ControlUiDialogProps> | undefined;
  let stopWatching: () => void = () => {};
  let refreshWeek: () => void = () => {};
  /** The page's own clock at the last good read: a family.week answer or a calendar-checked. */
  let lastGood: number | undefined;
  let staleClock: StaleClock | undefined;
  let shownStart = "";
  const staleLine = h("p", { class: "ocfp-stale", hidden: true });
  const updateStale = () => {
    const text = lastGood === undefined || !staleClock ? "" : staleText(lastGood, Date.now(), staleClock);
    if (staleLine.textContent !== text) staleLine.textContent = text;
    staleLine.hidden = text === "";
  };
  let agentHandles: ControlUiComponentHandle<{ agentId: string; label: string }>[] = [];
  let agentSignature = "";
  let viewerRole: "parent" | "kid" | "guest" | undefined;
  let householdAgentId: string | undefined;
  let weekLoaded = false;
  const allowedHouseholdAgent = () => householdAgentId ?? host.agents?.defaultId ?? "main";
  const restrictAgents = () => viewerRole === "kid" || viewerRole === "guest" || (viewerRole === undefined && !host.connection.canWrite);
  const sameAgent = (agentId: string, allowedId: string) => agentId.trim().toLowerCase() === allowedId.trim().toLowerCase();
  let disposed = false;
  const pageAbort = new AbortController();
  const lifetime = AbortSignal.any([initial.signal, pageAbort.signal]);
  const alive = () => !disposed && !initial.signal.aborted;
  const feature = createFeatureClient(contract, host);
  const stopEvents = [
    // Guests get these too, so they carry no calendar keys: refetch the whole week.
    feature.on("calendar-changed", () => refreshWeek()),
    feature.on("calendar-checked", () => {
      lastGood = Date.now();
      updateStale();
    }),
  ];
  const staleTimer = setInterval(updateStale, STALE_TICK_MS);
  lifetime.addEventListener(
    "abort",
    () => {
      stopWatching();
      for (const stop of stopEvents) stop();
      clearInterval(staleTimer);
    },
    { once: true },
  );

  function watchWeek() {
    stopWatching();
    if (!alive()) return;
    if (!host.connection.canRead) {
      render({ kind: "denied" });
      return;
    }
    root.setAttribute("aria-busy", "true");
    if (!content.hasChildNodes()) render({ kind: "loading" });
    const watch = watchRequest(
      host,
      () => host.request<WeekPayload>(WEEK_METHOD, start ? { start } : {}),
      (week) => {
        lastGood = Date.now();
        render({ kind: "ready", week });
      },
      (error) => render({ kind: "failed", message: error.message }),
    );
    stopWatching = watch.stop;
    refreshWeek = watch.refresh;
  }

  function weekHref(target: string | undefined) {
    return host.navigation.pageHref({ id: PAGE_ID, ...(target ? { params: { start: target } } : {}) });
  }

  function weekLink(target: string | undefined, attrs: Attrs, ...children: Child[]) {
    return on(h("a", { ...attrs, href: weekHref(target) }, ...children), "click", (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      host.navigation.openPage({ id: PAGE_ID, ...(target ? { params: { start: target } } : {}) });
    });
  }

  /** The brief line stays off during the first load and when the week is denied. */
  let showDelivery = false;
  let deliveryView: { line: string; failed: boolean } | undefined;
  let todayPinTarget: TodayHomeTarget | null = null;
  let viewKind: Load["kind"] = "loading";
  const pinLine = h("p", { class: "ocfp-today-pin" });

  function syncTodayPin() {
    pinLine.remove();
    if (!todayPinTarget || viewKind === "loading" || viewKind === "denied") return;
    const button = on(h("button", { type: "button", class: "ocfp-btn ocfp-btn-today" }, "Pin Today on Home"), "click", () => {
      void pinToday();
    });
    pinLine.replaceChildren("Today isn't on Home. ", button);
    content.append(pinLine);
  }

  async function pinToday() {
    const target = todayPinTarget;
    if (!target || !host.connection.canRead || !host.connection.canWrite) return;
    try {
      await host.request("board.widget.put", { ...todayPutParams(target.sessionKey), agentId: target.agentId });
      if (!alive()) return;
      todayPinTarget = null;
      syncTodayPin();
    } catch {
      // The button stays. Opening the page again tries once more.
    }
  }

  function paintDelivery(view: { line: string; failed: boolean }) {
    deliveryLine.classList.toggle("is-failed", view.failed);
    if (view.failed) {
      deliveryLine.setAttribute("role", "alert");
      deliveryLine.replaceChildren(icon("alert"), ` ${view.line}`);
      return;
    }
    deliveryLine.setAttribute("role", "status");
    deliveryLine.replaceChildren(view.line);
  }

  function syncDelivery() {
    if (!showDelivery || deliveryView === undefined) deliveryLine.remove();
    else {
      paintDelivery(deliveryView);
      content.append(deliveryLine);
    }
    syncTodayPin();
  }

  function render(load: Load) {
    if (!alive()) return;
    viewKind = load.kind;
    root.removeAttribute("aria-busy");
    if (load.kind === "loading") {
      showDelivery = false;
      content.replaceChildren(
        h("header", { class: "ocfp-masthead" }, h("div", {}, h("p", { class: "ocfp-kicker" }, "Family week"), h("h1", { class: "ocfp-title" }, "This week"))),
        h("div", { class: "ocfp-notice ocfp-panel", role: "status" }, emptyState("calendar", "Loading the week", "Reading calendars and weather.")),
      );
      syncDelivery();
      return;
    }
    if (load.kind === "denied") {
      showDelivery = false;
      content.replaceChildren(
        h("header", { class: "ocfp-masthead" }, h("div", {}, h("p", { class: "ocfp-kicker" }, "Family week"), h("h1", { class: "ocfp-title" }, "This week"))),
        h("div", { class: "ocfp-notice ocfp-panel", role: "status" }, h("p", {}, "You need read access to see the family week.")),
      );
      syncDelivery();
      return;
    }
    if (load.kind === "failed") {
      showDelivery = true;
      const retry = on(h("button", { type: "button", class: "ocfp-btn ocfp-btn-today" }, "Try again"), "click", watchWeek);
      content.replaceChildren(
        h("header", { class: "ocfp-masthead" }, h("div", {}, h("p", { class: "ocfp-kicker" }, "Family week"), h("h1", { class: "ocfp-title" }, "This week"))),
        h(
          "div",
          { class: "ocfp-notice ocfp-panel is-error", role: "alert" },
          h(
            "div",
            { class: "ocfp-empty" },
            h("div", { class: "ocfp-empty-title" }, icon("alert"), "Couldn't load the week."),
            h("p", { class: "ocfp-muted-reason" }, load.message),
          ),
          retry,
        ),
      );
      syncDelivery();
      return;
    }
    renderWeek(load.week);
  }

  function renderWeek(week: WeekPayload) {
    weekLoaded = true;
    viewerRole = week.viewer?.role;
    householdAgentId = week.householdAgentId;
    renderAgents();
    if (syncAnchor(week.today)) {
      closeDialog();
      watchWeek();
      return;
    }
    const fmt = formats(week.range.timezone, host.locale);
    staleClock = { time: fmt.time, weekday: fmt.localWeekday, timezone: week.range.timezone };
    updateStale();
    const entering = week.range.start !== shownStart;
    shownStart = week.range.start;
    const members = new Map<string, Member>(week.members.map((member) => [member.memberId, member]));
    const events = new Map<string, FamilyEvent>(week.calendar.status === "ok" ? week.calendar.data.map((event) => [event.id, event]) : []);
    const inWeek = week.days.some((day) => day.isToday);
    if (!week.days.some((day) => day.date === selectedDay)) {
      selectedDay = (week.days.find((day) => day.isToday) ?? week.days[0])?.date ?? "";
    }

    const calendars = new Map<string, CalendarRef>(week.calendars.map((calendar) => [calendar.key, calendar]));
    // A merged event lists every visible calendar it came from; a single copy has only calendarKey.
    const sourcesOf = (event: FamilyEvent) =>
      (event.calendarKeys ?? [event.calendarKey]).flatMap((key) => {
        const calendar = calendars.get(key);
        return calendar ? [calendar] : [];
      });
    const anyShared = (event: FamilyEvent) => sourcesOf(event).some((calendar) => calendar.kind === "shared");
    const familyOnly = (event: FamilyEvent) => isFamilyOnly(sourcesOf(event));
    const ownerIds = (event: FamilyEvent) => rosterOwners(week, sourcesOf(event));
    const participantIds = (event: FamilyEvent) => event.participantIds ?? [];
    const involves = (event: FamilyEvent, id: string) => ownerIds(event).includes(id) || participantIds(event).includes(id);
    const labelIds = (event: FamilyEvent) => {
      const ids = [...ownerIds(event)];
      for (const id of participantIds(event)) if (!ids.includes(id)) ids.push(id);
      return ids;
    };
    const eventColor = (event: FamilyEvent) =>
      anyShared(event) || ownerIds(event).length > 1
        ? "var(--family-neutral)"
        : accentOnCard(members.get(ownerIds(event)[0] ?? "")?.color ?? "var(--family-neutral)");
    const schoolSources = (event: FamilyEvent) => {
      const sources = sourcesOf(event);
      return sources.some((calendar) => calendar.kind === "school") && !anyShared(event) ? sources : undefined;
    };
    const layerOf = (event: FamilyEvent): "uniform" | "homework" | "course" | "family" => {
      const sources = schoolSources(event);
      if (!sources) return "family";
      // A notice such as "PE exam" also matches the uniform words. It stays on the day.
      if (DEFAULT_VOCABULARY.alwaysSignal.test(event.title)) return "family";
      if (DEFAULT_VOCABULARY.uniform.test(event.title) && event.allDay) return "uniform";
      if (!event.allDay) return "course";
      return "homework";
    };
    const schoolOwners = (event: FamilyEvent) => [
      ...new Set(sourcesOf(event).filter((calendar) => calendar.kind === "school").flatMap((calendar) => calendar.ownerIds)),
    ];
    // A selected person sees that child's school items. A shared school calendar can still carry a notice for every child.
    const ownsSchoolEvent = (event: FamilyEvent, id: string) => (event.audienceIds ?? schoolOwners(event)).includes(id);
    const viewedId = person ?? (week.viewer?.role === "kid" ? week.viewer.memberId : undefined);
    const ownsVisibleCopy = (event: FamilyEvent, id: string) =>
      schoolSources(event) && event.audienceIds !== undefined
        ? event.audienceIds.includes(id) || participantIds(event).includes(id)
        : ownsSchoolEvent(event, id) || involves(event, id);
    const showCourse = (event: FamilyEvent) => viewedId !== undefined && ownsVisibleCopy(event, viewedId);
    const inView = (event: FamilyEvent, layer: "uniform" | "homework" | "course" | "family") => {
      const selectedPerson = person;
      if (!selectedPerson) return true;
      if (layer !== "family") return ownsVisibleCopy(event, selectedPerson);
      return familyOnly(event) || involves(event, selectedPerson);
    };

    const start = noon(week.range.start);
    const end = noon(week.range.end);
    const title =
      start.getUTCMonth() === end.getUTCMonth()
        ? `${fmt.month.format(start)} ${fmt.day.format(start)} – ${fmt.day.format(end)}`
        : `${fmt.monthDay.format(start)} – ${fmt.monthDay.format(end)}`;
    const count = new Set(week.days.flatMap((day) => day.eventIds)).size;
    const weekStep = (days: number, label: string, name: "prev" | "next") => {
      const target = pageWeekStart(week.range.start, days, week.today);
      if (!target) {
        return h("button", { type: "button", class: "ocfp-btn ocfp-btn-icon", disabled: true, "aria-label": label }, icon(name));
      }
      return weekLink(target, { class: "ocfp-btn ocfp-btn-icon", "aria-label": label }, icon(name));
    };
    const masthead = h(
      "header",
      { class: "ocfp-masthead" },
      h(
        "div",
        {},
        h("p", { class: "ocfp-kicker" }, week.mode === "demo" ? "Family week · Demo" : "Family week"),
        h("h1", { class: "ocfp-title" }, title),
        h(
          "p",
          { class: "ocfp-subtitle" },
          ...(inWeek ? ["Today is ", h("strong", {}, fmt.long.format(noon(week.today)))] : [fmt.year.format(end)]),
          week.calendar.status === "ok"
            ? ` · ${count} ${count === 1 ? "event" : "events"} this week`
            : week.calendar.status === "hidden"
              ? ""
              : " · Calendar not connected",
        ),
        staleLine,
      ),
      h(
        "nav",
        { class: "ocfp-week-nav", "aria-label": "Change week" },
        weekStep(-7, "Previous week", "prev"),
        weekLink(undefined, { class: "ocfp-btn ocfp-btn-today", "aria-current": inWeek ? "true" : "false" }, "Today"),
        weekStep(7, "Next week", "next"),
      ),
    );

    const filters = h("div", { class: "ocfp-filters", role: "group", "aria-label": "Show one person's week" });
    const syncFilters = () => {
      for (const button of filters.querySelectorAll<HTMLButtonElement>(".ocfp-chip[data-member]")) {
        const id = button.dataset.member ?? "";
        button.setAttribute("aria-pressed", String(id === "" ? person === null : person === id));
      }
    };
    const chip = (id: string | null, label: string, color: string | undefined, role: string | undefined) => {
      const button = on(
        h(
          "button",
          { type: "button", class: "ocfp-chip", "data-member": id ?? "", "aria-pressed": "false" },
          h("span", { class: "ocfp-chip-dot", "aria-hidden": "true" }),
          label,
          role ? h("span", { class: "ocfp-chip-role" }, role) : null,
        ),
        "click",
        () => {
          person = person === id || id === null ? null : id;
          render({ kind: "ready", week });
        },
      );
      return color ? paint(button, { "--ocfp-chip": accentOnCard(color) }) : button;
    };
    filters.append(
      chip(null, "Everyone", undefined, undefined),
      ...week.members.map((member) => chip(member.memberId, member.displayName, member.color, member.role === "guest" ? "guest" : undefined)),
    );
    filters.hidden = week.members.length === 0;

    // With no members yet, one setup state replaces the calendar and weather hints.
    const unset = week.members.length === 0;
    const weather =
      unset && week.weather.status === "unconfigured"
        ? null
        : h("aside", { class: "ocfp-weather ocfp-panel", "aria-label": "Weather" }, ...weatherContent(week, fmt));

    const notice = unset
      ? h("div", { class: "ocfp-notice ocfp-panel", role: "status" }, emptyState("calendar", "Set up your family", "Run `openclaw family setup`."))
      : week.calendar.status === "ok"
        ? week.calendar.warnings.length
          ? h("div", { class: "ocfp-notice ocfp-panel is-error", role: "status" }, emptyState("alert", "Some calendars are unavailable", week.calendar.warnings.join(" ")))
          : null
        : h(
            "div",
            { class: `ocfp-notice ocfp-panel${week.calendar.status === "error" ? " is-error" : ""}`, role: "status" },
            week.calendar.status === "hidden"
              ? emptyState("calendar", "No calendars for you yet", "Ask a parent to share a calendar with you.")
              : week.calendar.status === "unconfigured"
                ? emptyState("calendar", "Connect your family calendars", week.calendar.hint)
                : emptyState("alert", "Calendar unavailable", week.calendar.message),
          );

    const timeLabel = (event: FamilyEvent, date: string) => {
      if (event.allDay) return "All day";
      const startsToday = localDate(Date.parse(event.start), week.range.timezone) === date;
      return startsToday ? fmt.time.format(new Date(event.start)) : `until ${fmt.time.format(new Date(event.end))}`;
    };
    const ownerLabel = (event: FamilyEvent) =>
      familyOnly(event)
        ? "Family"
        : labelIds(event)
            .flatMap((id) => {
              const member = members.get(id);
              return member ? [member.displayName] : [];
            })
            .join(", ");
    const ownerDots = (event: FamilyEvent) => {
      const label = ownerLabel(event);
      if (familyOnly(event)) return h("span", { class: "ocfp-chip-role" }, label);
      return h(
        "span",
        { class: "ocfp-owner-dots" },
        ...labelIds(event).flatMap((id) => {
          const member = members.get(id);
          return member
            ? [paint(h("span", { class: "ocfp-owner-dot", "aria-hidden": "true" }), { "--ocfp-dot": accentOnCard(member.color) })]
            : [];
        }),
        label ? h("span", { class: "ocfp-owner-name" }, label) : null,
      );
    };
    const isSignalEvent = (event: FamilyEvent) => DEFAULT_VOCABULARY.alwaysSignal.test(event.title);
    const isRegularUniform = (event: FamilyEvent) => !isSignalEvent(event) && DEFAULT_VOCABULARY.routineUniform.test(event.title);
    const eventCard = (event: FamilyEvent, date: string) => {
      const signal = isSignalEvent(event);
      return paint(
        on(
          h(
            "button",
            {
              type: "button",
              class: `ocfp-event${event.allDay ? " is-all-day" : ""}${signal ? " is-signal" : ""}`,
              "data-event-id": event.id,
              "aria-haspopup": "dialog",
              "aria-label": `${event.title}, ${timeLabel(event, date)}, ${ownerLabel(event) || "unassigned"}`,
            },
            h(
              "span",
              { class: "ocfp-event-meta" },
              h("span", {}, timeLabel(event, date)),
              h("span", { class: "ocfp-event-badges" }, signal ? h("span", { class: "ocfp-highlight-tag" }, "Special") : null, ownerDots(event)),
            ),
            h("span", { class: "ocfp-event-title" }, event.title),
            event.location ? h("span", { class: "ocfp-event-location" }, event.location) : null,
          ),
          "click",
          (click) => openEvent(week, event, sourcesOf(event), eventColor(event), click.currentTarget instanceof HTMLElement ? click.currentTarget : null),
        ),
        { "--ocfp-event": eventColor(event) },
      );
    };

    const dayColumns = week.days.map((day) => {
      const date = noon(day.date);
      const uniforms: FamilyEvent[] = [];
      const homework: FamilyEvent[] = [];
      const cards: HTMLElement[] = [];
      let coursesAwaitingPerson = false;
      for (const id of day.eventIds) {
        const event = events.get(id);
        if (!event) continue;
        const layer = layerOf(event);
        // All-day school assignments and uniform notes belong on their due day.
        // An end that is not the exclusive next day would otherwise miss every column.
        if ((layer === "homework" || layer === "uniform") && event.allDay) {
          const due = addDays(event.end, -1);
          if (day.date !== (due < event.start ? event.start : due)) continue;
        }
        if (!inView(event, layer)) continue;
        if (layer === "uniform") uniforms.push(event);
        else if (layer === "homework") homework.push(event);
        else if (layer === "course" && !showCourse(event) && viewedId === undefined) coursesAwaitingPerson = true;
        else cards.push(eventCard(event, day.date));
      }
      return { day, date, uniforms, homework, cards, coursesAwaitingPerson };
    });

    const renderUniformItems = (uniforms: readonly FamilyEvent[]) =>
      uniforms.flatMap((event, index) => {
        const owner = ownerLabel(event);
        const special = !isRegularUniform(event);
        const item = h(
          "span",
          { class: `ocfp-uniform-item${special ? " is-special" : ""}`, "data-event-id": event.id },
          special ? h("span", { class: "ocfp-highlight-tag" }, "Special") : null,
          special ? " " : "",
          event.title,
          owner ? h("span", { class: "ocfp-owner-name" }, ` ${owner}`) : "",
        );
        return [index > 0 ? " · " : "", item];
      });

    const hasAnyUniforms = dayColumns.some((col) => col.uniforms.length > 0);
    const uniformStrip = hasAnyUniforms
      ? h(
          "section",
          { class: "ocfp-uniform-strip ocfp-panel", "aria-label": "Uniforms this week" },
          h(
            "div",
            { class: "ocfp-uniform-strip-head" },
            h("span", { class: "ocfp-layer-label" }, "Uniform"),
            h("span", { class: "ocfp-uniform-strip-sub" }, "School dress & gear"),
          ),
          h(
            "div",
            { class: "ocfp-uniform-strip-grid" },
            ...dayColumns.map(({ day, date, uniforms }) => {
              const hasSpecial = uniforms.some((event) => !isRegularUniform(event));
              const classes = [
                "ocfp-uniform-cell",
                day.isToday && "is-today",
                selectedDay === day.date && "is-selected",
                uniforms.length === 0 && "is-empty",
                hasSpecial && "is-special",
              ];
              return h(
                "div",
                { class: classes.filter(Boolean).join(" "), "data-date": day.date },
                h("span", { class: "ocfp-uniform-cell-day" }, fmt.weekday.format(date)),
                uniforms.length
                  ? h("div", { class: "ocfp-uniform-cell-items" }, ...renderUniformItems(uniforms))
                  : h("span", { class: "ocfp-uniform-cell-none" }, "—"),
              );
            }),
          ),
        )
      : null;

    const hasAnyHomework = dayColumns.some((col) => col.homework.length > 0);
    const grid = h(
      "div",
      { class: `ocfp-week-grid ocfp-panel${entering ? " is-entering" : ""}` },
      ...dayColumns.map(({ day, date, homework, cards, coursesAwaitingPerson }) => {
        const homeworkRow = homework.length
          ? h(
              "details",
              { class: "ocfp-homework", ...(homeworkOpen ? { open: "" } : {}) },
              h("summary", {}, h("span", { class: "ocfp-layer-label" }, "Homework"), ` · ${homework.length}`),
              h(
                "div",
                { class: "ocfp-homework-items" },
                ...homework.map((event) =>
                  h(
                    "span",
                    { class: "ocfp-homework-item", "data-event-id": event.id },
                    event.title,
                    ownerLabel(event) ? h("span", { class: "ocfp-owner-name" }, ` ${ownerLabel(event)}`) : null,
                  ),
                ),
              ),
            )
          : null;
        const classes = ["ocfp-day", day.isToday && "is-today", isWeekend(day.date) && "is-weekend", selectedDay === day.date && "is-selected"];
        return h(
          "section",
          { class: classes.filter(Boolean).join(" "), id: `ocfp-day-${day.date}`, role: "region", "aria-label": fmt.long.format(date) },
          h(
            "header",
            { class: "ocfp-day-head" },
            h("span", { class: "ocfp-day-weekday" }, fmt.weekday.format(date), day.isToday ? h("span", { class: "ocfp-today-badge" }, "Today") : null),
            h("span", { class: "ocfp-day-number" }, fmt.day.format(date)),
          ),
          h(
            "div",
            { class: "ocfp-day-events" },
            ...(cards.length
              ? cards
              : [
                  week.calendar.status === "ok" && homework.length === 0
                    ? h(
                        "p",
                        { class: "ocfp-day-empty" },
                        coursesAwaitingPerson ? "Classes are under each person's chip" : "Nothing planned",
                      )
                    : null,
                ]),
          ),
          homeworkRow,
        );
      }),
    );

    const tabs = h("div", { class: "ocfp-day-tabs", role: "group", "aria-label": "Day" });
    const selectDay = (date: string, focus: boolean) => {
      selectedDay = date;
      for (const node of grid.querySelectorAll(".ocfp-day")) node.classList.toggle("is-selected", node.id === `ocfp-day-${date}`);
      for (const cell of uniformStrip?.querySelectorAll<HTMLElement>(".ocfp-uniform-cell") ?? []) {
        cell.classList.toggle("is-selected", cell.dataset.date === date);
      }
      for (const tab of tabs.querySelectorAll<HTMLButtonElement>(".ocfp-day-tab")) {
        const selected = tab.dataset.date === date;
        tab.setAttribute("aria-pressed", String(selected));
        tab.tabIndex = selected ? 0 : -1;
        if (selected && focus) tab.focus();
      }
    };
    tabs.append(
      ...week.days.map((day) =>
        on(
          on(
            h(
              "button",
              {
                type: "button",
                class: `ocfp-day-tab${day.isToday ? " is-today" : ""}`,
                "data-date": day.date,
                "aria-pressed": String(selectedDay === day.date),
                ...(day.isToday ? { "aria-current": "date" } : {}),
                tabindex: selectedDay === day.date ? "0" : "-1",
                "aria-label": fmt.long.format(noon(day.date)),
              },
              day.isToday ? "Today" : fmt.weekday.format(noon(day.date)),
              h("b", {}, fmt.day.format(noon(day.date))),
            ),
            "click",
            () => selectDay(day.date, false),
          ),
          "keydown",
          (event) => {
            const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
            if (!step) return;
            const index = week.days.findIndex((entry) => entry.date === selectedDay);
            const next = week.days[(index + step + week.days.length) % week.days.length];
            if (next) selectDay(next.date, true);
          },
        ),
      ),
    );

    let homeworkToggle: HTMLButtonElement | null = null;
    const syncHomeworkToggle = () => {
      if (!homeworkToggle) return;
      homeworkToggle.setAttribute("aria-pressed", String(homeworkOpen));
      homeworkToggle.textContent = homeworkOpen ? "Hide homework" : "Show homework";
    };
    if (hasAnyHomework) {
      homeworkToggle = on(
        h("button", { type: "button", class: "ocfp-chip ocfp-homework-toggle", "aria-pressed": String(homeworkOpen) }, homeworkOpen ? "Hide homework" : "Show homework"),
        "click",
        () => {
          homeworkOpen = !homeworkOpen;
          for (const node of grid.querySelectorAll<HTMLDetailsElement>("details.ocfp-homework")) {
            node.open = homeworkOpen;
          }
          syncHomeworkToggle();
        },
      ) as HTMLButtonElement;
      filters.append(homeworkToggle);
      filters.hidden = false;
    }
    for (const node of grid.querySelectorAll<HTMLDetailsElement>("details.ocfp-homework")) {
      node.addEventListener("toggle", () => {
        homeworkOpen = node.open;
        for (const other of grid.querySelectorAll<HTMLDetailsElement>("details.ocfp-homework")) {
          if (other !== node) other.open = homeworkOpen;
        }
        syncHomeworkToggle();
      });
    }
    syncFilters();

    const focused = focusTarget(content);
    showDelivery = true;
    content.replaceChildren(
      masthead,
      filters,
      h("div", { class: weather ? "ocfp-layout" : "ocfp-layout is-single" }, weather, h("section", { class: "ocfp-week-area", "aria-label": title }, notice, tabs, uniformStrip, grid)),
    );
    syncDelivery();
    focused?.(content);
  }

  function weatherContent(week: WeekPayload, fmt: ReturnType<typeof formats>): Child[] {
    const kicker = h("p", { class: "ocfp-kicker" }, "Weather");
    const weather = week.weather;
    if (weather.status !== "ok") {
      return [
        kicker,
        weather.status === "unconfigured" ? emptyState("cloud", "Weather is off", weather.hint) : emptyState("alert", "Weather unavailable", weather.message),
      ];
    }
    const card = weather.data;
    const observed = observedText(card.observedAt, Date.now());
    const advice = card.recommendation;
    return [
      h("div", { class: "ocfp-weather-head" }, kicker, h("span", { class: "ocfp-weather-place" }, card.stationName)),
      h(
        "div",
        { class: "ocfp-weather-now" },
        card.tempC === undefined ? null : h("span", { class: "ocfp-weather-temp" }, `${roundHalfEven(card.tempC)}°`),
        card.condition ? h("span", { class: "ocfp-weather-condition" }, card.condition) : null,
      ),
      card.highC === undefined && card.lowC === undefined
        ? null
        : h(
            "div",
            { class: "ocfp-weather-range" },
            card.highC === undefined ? null : h("span", {}, "High ", h("b", {}, `${roundHalfEven(card.highC)}°`)),
            card.lowC === undefined ? null : h("span", {}, "Low ", h("b", {}, `${roundHalfEven(card.lowC)}°`)),
          ),
      advice ? h("p", { class: "ocfp-weather-advice" }, advice.summary) : null,
      advice?.alerts[0] ? h("p", { class: "ocfp-weather-advice" }, advice.alerts[0]) : null,
      card.forecast.length
        ? h(
            "ul",
            { class: "ocfp-forecast", "aria-label": "Forecast" },
            ...card.forecast.map((period) =>
              h("li", {}, h("span", { class: "ocfp-forecast-period" }, period.period), h("span", { class: "ocfp-forecast-summary" }, period.summary)),
            ),
          )
        : null,
      h("p", { class: "ocfp-source-note" }, observed ? `Environment Canada · ${observed}` : "Environment Canada"),
    ];
  }

  /**
   * Save and Delete for a viewer who may write; nothing for anyone else. Both stay disabled until
   * the reply comes back, which shows inline as ux's line. Delete asks nothing first.
   */
  function editControls(week: WeekPayload, event: FamilyEvent): HTMLElement | null {
    if (!week.canEdit) return null;
    if (week.calendarsReadOnly) return h("p", { class: "ocfp-dialog-note" }, READ_ONLY_HERE);
    const title = h("input", { type: "text", class: "ocfp-input", value: event.title, maxlength: "500", "aria-label": "Title" });
    const where = h("input", { type: "text", class: "ocfp-input", value: event.location ?? "", maxlength: "500", "aria-label": "Where" });
    const status = h("p", { class: "ocfp-dialog-status", role: "status" });
    const save = h("button", { type: "button", class: "ocfp-btn ocfp-btn-today", disabled: true }, "Save");
    const remove = h("button", { type: "button", class: "ocfp-btn ocfp-btn-danger" }, "Delete");
    let busy = false;
    const changes = () => ({
      ...(title.value.trim() && title.value.trim() !== event.title ? { title: title.value.trim() } : {}),
      ...(where.value.trim() !== (event.location ?? "") ? { location: where.value.trim() } : {}),
    });
    const sync = () => {
      save.disabled = busy || Object.keys(changes()).length === 0;
      remove.disabled = busy;
    };
    const send = async (input: { op: "update"; title?: string; location?: string } | { op: "delete" }) => {
      if (busy) return;
      busy = true;
      sync();
      let message: string;
      try {
        const result = await host.request<PageWriteResult>(PAGE_WRITE_METHOD, { ...input, id: event.id, requestId: newRequestId() });
        message = result.message;
      } catch {
        // Never the host's text: the same line the Gateway gives for a write that did not happen.
        message = somethingWrongLine(input.op, event.title);
      }
      if (!alive()) return;
      status.replaceChildren(...lineNodes(message));
      busy = false;
      sync();
    };
    on(title, "input", sync);
    on(where, "input", sync);
    on(save, "click", () => void send({ op: "update", ...changes() }));
    on(remove, "click", () => void send({ op: "delete" }));
    return h(
      "div",
      { class: "ocfp-dialog-edit" },
      h("label", { class: "ocfp-field" }, h("span", {}, "Title"), title),
      h("label", { class: "ocfp-field" }, h("span", {}, "Where"), where),
      h("div", { class: "ocfp-dialog-actions" }, save),
      status,
      h("div", { class: "ocfp-dialog-danger" }, remove),
    );
  }

  function closeDialog() {
    dialog?.dispose();
    dialog = undefined;
  }

  function openEvent(week: WeekPayload, event: FamilyEvent, sources: CalendarRef[], color: string, trigger: HTMLElement | null) {
    const timezone = week.range.timezone;
    const fmt = formats(timezone, host.locale);
    const members = new Map(week.members.map((member) => [member.memberId, member]));
    const describeWhen = () => {
      if (event.allDay) {
        const last = addDays(event.end, -1);
        return last > event.start
          ? `${fmt.long.format(noon(event.start))} – ${fmt.long.format(noon(last))}`
          : `${fmt.long.format(noon(event.start))}, all day`;
      }
      const sameDay = localDate(Date.parse(event.start), timezone) === localDate(Date.parse(event.end), timezone);
      return `${fmt.when.format(new Date(event.start))} – ${(sameDay ? fmt.time : fmt.when).format(new Date(event.end))}`;
    };
    const who = isFamilyOnly(sources)
      ? "Everyone"
        : h(
            "span",
            { class: "ocfp-who-list" },
            ...rosterOwners(week, sources).flatMap((id) => {
              const member = members.get(id);
              return member
                ? [h("span", { class: "ocfp-who" }, paint(h("span", { class: "ocfp-owner-dot" }), { "--ocfp-dot": accentOnCard(member.color) }), member.displayName)]
                : [];
            }),
          );
    const rows: [string, Child][] = [
      ["When", describeWhen()],
      ...(event.location ? [["Where", event.location] satisfies [string, Child]] : []),
      ["Who", who],
      ...(sources.length > 0
        ? [[sources.length > 1 ? "Calendars" : "Calendar", sources.map((calendar) => `${calendar.label} · ${calendar.kind}`).join(", ")] satisfies [string, Child]]
        : []),
    ];
    const details = paint(
      h(
        "div",
        { class: "ocfp-dialog" },
        h("div", { class: "ocfp-dialog-bar", "aria-hidden": "true" }),
        h(
          "div",
          { class: "ocfp-dialog-head" },
          h("h2", {}, event.title),
          on(h("button", { type: "button", class: "ocfp-btn ocfp-btn-icon ocfp-btn-quiet", "aria-label": "Close event details" }, icon("close")), "click", closeDialog),
        ),
        h("dl", { class: "ocfp-dialog-body" }, ...rows.flatMap(([term, value]) => [h("dt", {}, term), h("dd", {}, value)])),
        event.htmlLink
          ? h(
              "a",
              { class: "ocfp-dialog-link", href: event.htmlLink, target: "_blank", rel: "noopener noreferrer" },
              "Open in Google Calendar",
              icon("external"),
            )
          : null,
        editControls(week, event),
      ),
      { "--ocfp-event": color },
    );
    closeDialog();
    dialog = host.components.mountDialog(dialogHolder, {
      label: event.title,
      content: details,
      style: "--openclaw-modal-width: 440px",
      returnFocusTarget: trigger,
      onCancel: closeDialog,
    });
  }

  function renderAgents() {
    if (!alive()) return;
    if (restrictAgents() && !weekLoaded) return;
    const restricted = restrictAgents();
    const allowedId = allowedHouseholdAgent();
    const agents = host.agents.rows.filter(
      (agent: ControlUiAgent) => agent.kind !== "system" && (!restricted || sameAgent(agent.id, allowedId)),
    );
    const name = (agent: ControlUiAgent) => agent.identity?.name?.trim() || agent.name?.trim() || agent.id;
    const signature = `${restricted ? allowedId : "*"}\u0002${agents.map((agent) => `${agent.id}\u0000${name(agent)}\u0000${agent.identity?.emoji ?? ""}`).join("\u0001")}`;
    if (signature === agentSignature && chatStrip.hasChildNodes()) return;
    agentSignature = signature;
    for (const handle of agentHandles) handle.dispose();
    agentHandles = [];
    const label = h("span", { class: "ocfp-chat-label" }, "Chat with");
    if (agents.length === 0) {
      chatStrip.replaceChildren(label, h("p", { class: "ocfp-chat-hint" }, "No agents are available to this login. Create an agent to chat from here."));
      return;
    }
    chatStrip.replaceChildren(
      label,
      ...agents.map((agent) => {
        const avatar = h("span", { class: "ocfp-agent-avatar", "aria-hidden": "true" });
        agentHandles.push(host.components.mountAgentAvatar(avatar, { agentId: agent.id, label: name(agent) }));
        return on(h("button", { type: "button", class: "ocfp-agent" }, avatar, name(agent)), "click", (click) => {
          if (click.currentTarget instanceof HTMLButtonElement) void openAgentChat(agent.id, click.currentTarget);
        });
      }),
    );
  }

  /** The agent's main session. Stops after 10 seconds so the chat button cannot stay disabled. */
  function findMainSession(agentId: string): Promise<string | undefined> {
    const listed = host.sessions.rows.find((row) => row.agentId === agentId && row.isMain);
    if (listed) return Promise.resolve(listed.key);
    return new Promise((resolve, reject) => {
      let subscription: ControlUiSessionListSubscription | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        clearTimeout(timer);
        timer = undefined;
        lifetime.removeEventListener("abort", onAbort);
        subscription?.dispose();
      };
      const succeed = (key: string | undefined) => {
        stop();
        resolve(key);
      };
      const fail = (error: Error) => {
        stop();
        reject(error);
      };
      const onAbort = () => succeed(undefined);
      timer = setTimeout(() => fail(new Error("timed out")), 10_000);
      if (!alive()) {
        succeed(undefined);
        return;
      }
      lifetime.addEventListener("abort", onAbort, { once: true });
      subscription = host.sessions.observe({ agentId, limit: 200 }, ({ result, loading, error }) => {
        if (timer === undefined || !alive()) return;
        if (loading || (!result && !error)) return;
        if (error) fail(new Error(error));
        else succeed(result?.sessions.find((row) => row.isMain)?.key);
      });
      if (timer === undefined) subscription.dispose();
    });
  }

  async function openAgentChat(agentId: string, button: HTMLButtonElement) {
    if (!alive() || (restrictAgents() && !sameAgent(agentId, allowedHouseholdAgent()))) return;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    chatStrip.querySelector(".ocfp-chat-error")?.remove();
    chatStrip.querySelector(".ocfp-chat-status")?.remove();
    const status = h("p", { class: "ocfp-chat-status", role: "status" }, "Opening chat…");
    chatStrip.append(status);
    try {
      const found = await findMainSession(agentId);
      if (!alive()) return;
      const sessionKey = found ?? (await host.sessions.create({ agentId }));
      if (!alive()) return;
      if (!sessionKey) throw new Error("The Gateway did not create a session.");
      host.sessions.open({ sessionKey, agentId });
    } catch (error) {
      if (!alive()) return;
      const reason = error instanceof Error ? error.message : String(error);
      chatStrip.append(
        h(
          "div",
          { class: "ocfp-chat-error", role: "alert" },
          h("p", { class: "ocfp-chat-error-title" }, "Couldn't open the chat."),
          h("p", { class: "ocfp-muted-reason" }, reason),
        ),
      );
    } finally {
      status.remove();
      button.removeAttribute("aria-busy");
      if (alive()) button.disabled = false;
    }
  }

  const loadDelivery = () => {
    if (!alive() || !host.connection.canRead) return;
    host.request<{ line?: unknown; failed?: unknown }>(DELIVERY_STATUS_METHOD, {}).then(
      (result) => {
        if (!alive()) return;
        const line = typeof result?.line === "string" && result.line !== "" ? result.line : "Couldn't check the last brief.";
        deliveryView = { line, failed: result?.failed === true };
        syncDelivery();
      },
      () => {
        if (!alive()) return;
        deliveryView = { line: "Couldn't check the last brief.", failed: false };
        syncDelivery();
      },
    );
  };

  const stopHost = host.subscribe(renderAgents);
  renderAgents();
  watchWeek();
  loadDelivery();
  const stopTodayHome = startTodayHome(host, (target) => {
    if (!alive()) return;
    todayPinTarget = target;
    syncTodayPin();
  }, lifetime);

  return {
    update(next: ControlUiViewContext) {
      if (!alive()) return;
      rawStart = typeof next.props.start === "string" ? next.props.start : undefined;
      const nextStart = boundWeekStart(rawStart, todayAnchor);
      if (nextStart !== start) {
        start = nextStart;
        closeDialog();
        watchWeek();
      }
    },
    dispose() {
      disposed = true;
      pageAbort.abort();
      stopWatching();
      stopHost();
      stopTodayHome();
      closeDialog();
      for (const handle of agentHandles) handle.dispose();
      root.remove();
    },
  };
}

const QUIET_DAY = "Looks like a quiet day — nothing urgent.";

/** The dashboard Today widget. The week page's Today tab stays; this is the second surface. */
export function mountTodayWidget(container: HTMLElement, initial: ControlUiViewContext): { dispose: () => void } {
  const host = initial.host;
  const frame = h("div", { class: "ocfp-today-frame" });
  const root = h("section", { class: "ocfp-today", "aria-label": "Today" });
  const title = h("h2", { class: "ocfp-today-title" }, "Today");
  frame.append(root);
  container.append(frame);
  const feature = createFeatureClient(contract, host);
  let disposed = false;
  let generation = 0;
  let answered = false;

  function showLoading() {
    root.setAttribute("aria-busy", "true");
    root.replaceChildren(title, h("p", { class: "is-muted", role: "status" }, "Loading today"));
  }

  function showDenied() {
    root.removeAttribute("aria-busy");
    root.replaceChildren(title, h("p", { class: "is-muted", role: "status" }, "You need read access to see today."));
  }

  function showError() {
    root.removeAttribute("aria-busy");
    root.replaceChildren(title, h("p", { class: "is-error", role: "alert" }, "Couldn't load today."));
  }

  function showLines(highlights: readonly string[]) {
    root.removeAttribute("aria-busy");
    const quiet = highlights.length === 0 || (highlights.length === 1 && highlights[0] === QUIET_DAY);
    if (quiet) {
      root.replaceChildren(title, h("p", { class: "is-muted", role: "status" }, QUIET_DAY));
      return;
    }
    root.replaceChildren(title, ...highlights.map((line) => h("p", {}, line)));
  }

  const load = () => {
    if (disposed) return;
    if (!host.connection.canRead) {
      showDenied();
      return;
    }
    if (!host.connection.connected) {
      if (!answered) showLoading();
      return;
    }
    if (!answered) showLoading();
    const current = ++generation;
    host.request<TodayPayload>(TODAY_VIEW_METHOD, {}).then(
      (today) => {
        if (disposed || current !== generation) return;
        const highlights = today.highlights;
        if (!Array.isArray(highlights) || highlights.some((line) => typeof line !== "string")) {
          showError();
          return;
        }
        answered = true;
        showLines(highlights);
      },
      () => {
        if (disposed || current !== generation) return;
        answered = true;
        showError();
      },
    );
  };
  const stopChanged = feature.on("calendar-changed", load);
  let connected = host.connection.connected;
  let readable = host.connection.canRead;
  const stopHost = host.subscribe(() => {
    if (connected === host.connection.connected && readable === host.connection.canRead) return;
    connected = host.connection.connected;
    readable = host.connection.canRead;
    load();
  });
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    generation += 1;
    stopChanged();
    stopHost();
    frame.remove();
  };
  initial.signal.addEventListener("abort", dispose, { once: true });
  load();
  return { dispose };
}

export default defineControlUiPlugin({
  id: contract.pluginId,
  activate(host) {
    host.ui.registerNavigation({ id: PAGE_ID, label: "Family", page: { id: PAGE_ID }, icon: "calendarClock" });
    host.ui.registerPage({ id: PAGE_ID, label: "Family", mount: mountFamilyPage });
    host.ui.registerNavigation({ id: PEOPLE_PAGE_ID, label: "People", page: { id: PEOPLE_PAGE_ID }, icon: "users" });
    host.ui.registerPage({ id: PEOPLE_PAGE_ID, label: "People", mount: mountPeoplePage });
    host.ui.registerWidget({ id: TODAY_WIDGET_ID, label: "Today", mount: mountTodayWidget as unknown as ControlUiWidget["mount"] });
    return startTodayHome(host, () => {});
  },
});
