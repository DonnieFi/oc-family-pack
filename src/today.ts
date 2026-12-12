import { narrowedAudience } from "./audience.ts";
import type { RunGog, GoogleEventFields } from "./calendar-gog.ts";
import { classifyEvent, type ClassifyInput } from "./classify.ts";
import { MAX_WEEK_EVENTS } from "./contract.ts";
import { DEMO_CALENDARS, DEMO_MEMBERS, demoEvents } from "./demo.ts";
import type { GarbageFeed } from "./garbage.ts";
import { buildHighlightLines, type HighlightEvent } from "./highlights.ts";
import { dedupEvents, memoryOf } from "./identity.ts";
import { mergeGroup } from "./merge.ts";
import { eventParticipants, extraParticipantIds } from "./participants.ts";
import { readEvents, type ScheduleCaller } from "./schedule.ts";
import type { CalendarKind, Config, FamilyEvent, TodayPayload } from "./types.ts";
import { memberForViewer, visibleCalendarIds } from "./visibility.ts";
import { publicMemberId } from "./person.ts";
import { localDate, resolveWeek } from "./week.ts";

const HOUR_MS = 3_600_000;
const LOOKAHEAD_MS = 4 * HOUR_MS;

type ReadEvent = FamilyEvent & { google?: GoogleEventFields };

export type TodayDeps = {
  runGog?: RunGog;
  garbage?: GarbageFeed;
  identity?: () => object | undefined;
};

/** Local today, and far enough either side for a class that just ended or an event inside four hours. */
function span(now: number, timezone: string): { start: string; end: string; timezone: string } {
  const today = localDate(now, timezone);
  const early = localDate(now - HOUR_MS, timezone);
  const late = localDate(now + LOOKAHEAD_MS, timezone);
  return { start: early < today ? early : today, end: late > today ? late : today, timezone };
}

function overlapsToday(event: FamilyEvent, today: string, timezone: string): boolean {
  if (event.allDay) return event.start <= today && today < event.end;
  const startMs = Date.parse(event.start);
  if (!Number.isFinite(startMs)) return false;
  const endMs = Date.parse(event.end);
  const start = localDate(startMs, timezone);
  const end = localDate(Math.max((Number.isFinite(endMs) ? endMs : startMs) - 1, startMs), timezone);
  return start <= today && today <= end;
}

function classifyInput(event: ReadEvent, kind: CalendarKind): ClassifyInput {
  return {
    title: event.title,
    start: event.start,
    end: event.end,
    allDay: event.allDay,
    calendarKind: kind,
    ...(event.google?.recurringEventId === undefined ? {} : { recurringEventId: event.google.recurringEventId }),
    ...(event.google?.originalStart === undefined ? {} : { originalStart: event.google.originalStart }),
  };
}

/**
 * Today's urgent lines and noteworthy events, from the calendars `caller` may see.
 * Demo mode uses the demo week, not a one-day slice. No garbage calendar means no garbage line.
 */
export async function buildToday(config: Config, caller: ScheduleCaller, now: number, deps: TodayDeps = {}): Promise<TodayPayload> {
  const timezone = config.timezone;
  const today = localDate(now, timezone);
  const members = config.demo ? DEMO_MEMBERS : config.members;
  const configuredCalendars = config.demo ? DEMO_CALENDARS : config.calendars;
  const calendars = config.showSchool === false ? configuredCalendars.filter((calendar) => calendar.kind !== "school") : configuredCalendars;
  const visible = visibleCalendarIds({ members, calendars }, caller.viewer);
  const shown = calendars.filter((calendar) => visible.has(calendar.id));
  const viewerMember = memberForViewer({ members }, caller.viewer);
  const hidden = caller.viewer.kind !== "owner" && viewerMember?.role === "kid" ? calendars.filter((calendar) => !visible.has(calendar.id)) : [];
  const byKey = new Map(calendars.map((calendar) => [calendar.key, calendar]));
  const visibleKeys = new Set(shown.map((calendar) => calendar.key));

  let garbageTomorrow = false;
  if (config.garbageIcsUrl !== undefined && deps.garbage) {
    garbageTomorrow = (await deps.garbage.tomorrow(config.garbageIcsUrl, timezone, now)) !== undefined;
  }

  let read: ReadEvent[] = [];
  if (shown.length > 0) {
    if (config.demo) {
      const keys = new Set(shown.map((calendar) => calendar.key));
      read = demoEvents(resolveWeek(undefined, now, timezone)).filter((event) => keys.has(event.calendarKey));
    } else {
      const loaded = await readEvents(config, shown, { range: span(now, timezone) }, deps.runGog);
      if (loaded.status === "error") throw new Error(loaded.message);
      if (loaded.status === "unconfigured") throw new Error(loaded.hint);
      if (loaded.status === "ok") read = loaded.data;
    }
  }
  if (hidden.length > 0 && viewerMember) {
    const extra = config.demo
      ? demoEvents(resolveWeek(undefined, now, timezone)).filter((event) => hidden.some((calendar) => calendar.key === event.calendarKey))
      : await readEvents(config, hidden, { range: span(now, timezone) }, deps.runGog).then((loaded) => (loaded.status === "ok" ? loaded.data : []));
    read = [...read, ...extra.filter((event) => eventParticipants(event, members, config.participantOverrides).ids.includes(viewerMember.id))];
  }

  const scored: HighlightEvent[] = [];
  const exceptions: TodayPayload["exceptions"] = [];
  const deduped = await dedupEvents(read, memoryOf(deps.identity?.()));
  const rosterOrder = new Map(members.map((member, index) => [member.id, index]));
  for (const group of deduped.groups) {
    const publicCopies = group.copies.filter((copy) => visibleKeys.has(copy.calendarKey));
    const used = publicCopies.length > 0 ? publicCopies : group.copies;
    const event = mergeGroup(used);
    const audienceIds = narrowedAudience(event, byKey, members, config.audienceRules);
    if (viewerMember?.role === "kid" && caller.viewer.kind !== "owner" && audienceIds !== undefined && !audienceIds.includes(viewerMember.id)) continue;
    const calendar = byKey.get(event.calendarKey);
    if (!calendar) continue;
    const startMs = Date.parse(event.start);
    const endMs = Date.parse(event.end);
    scored.push({
      summary: event.title,
      startMs,
      endMs: Number.isFinite(endMs) ? endMs : startMs,
      allDay: event.allDay,
      school: calendar.kind === "school",
    });
    if (!overlapsToday(event, today, timezone) || classifyEvent(classifyInput(event, calendar.kind)).routine) continue;
    const ownerIdsForGroup = [...new Set(used.flatMap((copy) => byKey.get(copy.calendarKey)?.owners ?? []))]
      .filter((id) => rosterOrder.has(id))
      .sort((a, b) => (rosterOrder.get(a) ?? 0) - (rosterOrder.get(b) ?? 0));
    const participantIds = extraParticipantIds(group.copies, ownerIdsForGroup, members, config.participantOverrides);
    exceptions.push({
      id: publicCopies.length === 0 ? group.fpId : event.id,
      fpId: group.fpId,
      title: event.title,
      start: event.start,
      end: event.end,
      allDay: event.allDay,
      ...(event.location === undefined ? {} : { location: event.location }),
      calendarKey: publicCopies.length === 0 ? "" : event.calendarKey,
      ownerIds: ownerIdsForGroup.map(publicMemberId),
      ...(participantIds.length > 0 ? { participantIds: participantIds.map(publicMemberId) } : {}),
    });
  }
  exceptions.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.title.localeCompare(b.title)));

  return {
    date: today,
    highlights: buildHighlightLines(scored, now, timezone, garbageTomorrow),
    exceptions: exceptions.slice(0, MAX_WEEK_EVENTS),
  };
}
