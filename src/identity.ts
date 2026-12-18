import type { CalendarConfig, MemberConfig } from "./types.ts";
import { createHash } from "node:crypto";

/**
 * One household event has a durable fp-id. Provider identity (iCal UID and the
 * occurrence slot) decides a match before a conservative title window does.
 * An fp-id is never a Google event id. Callers filter to calendars the viewer
 * may see before calling in, and the projection names only those copies.
 */
export const MERGE_WINDOW_MS = 15 * 60_000;
export const FP_ID = /^fp_[0-9a-f]{32}$/;

/** The title form copies are matched on, and that schedule lookups match words in. */
export const normalTitle = (title: string) => title.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");

export type IdentityEvent = {
  id: string;
  title: string;
  location?: string;
  start: string;
  end: string;
  allDay: boolean;
  calendarKey: string;
  google?: {
    eventId?: string;
    iCalUID?: string;
    recurringEventId?: string;
    originalStart?: string;
  };
};

export type IdentitySource = {
  calendarKey: string;
  eventId: string;
  fpId: string;
  iCalUid?: string;
  seriesId?: string;
  occurrence?: string;
};

export type IdentityOverride = {
  kind: "merge" | "split";
  sources: { calendarKey: string; eventId: string }[];
};

export type LegacyRef = { fpId: string; ref: string };

export type IdentityBook = {
  sources: IdentitySource[];
  overrides: IdentityOverride[];
  legacy: LegacyRef[];
};

export const EMPTY_BOOK: IdentityBook = { sources: [], overrides: [], legacy: [] };

export type IdentityPatch = {
  sources: IdentitySource[];
  legacy: LegacyRef[];
  dropLegacy: LegacyRef[];
  dirty: boolean;
};

export type IdentityGroup<E> = {
  fpId: string;
  copies: E[];
  /** Wire ids already used for this fp-id, including ones no longer in the read. */
  legacyIds: string[];
};

export type ReconcileResult<E> = {
  groups: IdentityGroup<E>[];
  patch: IdentityPatch;
};

export type IdentityMemory = {
  identityBook: () => Promise<IdentityBook>;
  rememberIdentity: (patch: IdentityPatch) => Promise<void>;
};

type Copy<E extends IdentityEvent> = {
  index: number;
  event: E;
  eventId: string;
  sourceKey: string;
  providerKey?: string;
  titleKey: string;
  startMs: number;
  iCalUid?: string;
  seriesId?: string;
  occurrence?: string;
};

const sourceKey = (calendarKey: string, eventId: string) => `${calendarKey}\u0000${eventId}`;
const pairKey = (a: string, b: string) => (a < b ? `${a}\u0001${b}` : `${b}\u0001${a}`);

function clip(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > 1024 ? trimmed.slice(0, 1024) : trimmed;
}

/** Google's event id for a copy. A Family Pack fp-id is not one. */
export function googleEventId(event: IdentityEvent): string {
  const fromGoogle = clip(event.google?.eventId);
  if (fromGoogle && !FP_ID.test(fromGoogle)) return fromGoogle;
  const prefix = `${event.calendarKey}/`;
  const bare = event.id.startsWith(prefix) ? event.id.slice(prefix.length) : event.id;
  return bare;
}

function providerKey(event: IdentityEvent, recurring: ReadonlySet<string>): string | undefined {
  // iCal UID is the provider's shared identity. A recurring series id is local to
  // one calendar, so it distinguishes occurrences only together with that UID.
  // Without a UID, copies fall through to the title window.
  const uid = clip(event.google?.iCalUID);
  if (!uid) return undefined;
  const occurrence = clip(event.google?.originalStart);
  return recurring.has(uid) ? `uid:${uid}|${occurrence ?? event.start}` : `uid:${uid}`;
}

function freshId(sources: readonly { calendarKey: string; eventId: string }[], used: ReadonlySet<string>): string {
  const body = sources.map((source) => `${source.calendarKey}/${source.eventId}`).sort().join("\n");
  let salt = "";
  for (;;) {
    const id = `fp_${createHash("sha256").update(body + salt).digest("hex").slice(0, 32)}`;
    if (!used.has(id)) return id;
    salt += "#";
  }
}

function sameSource(left: IdentitySource, right: IdentitySource): boolean {
  return left.fpId === right.fpId && left.iCalUid === right.iCalUid && left.seriesId === right.seriesId && left.occurrence === right.occurrence;
}

/**
 * Groups `events` into household events. `book` keeps fp-ids across a title or
 * time edit and applies manual merge and split. Sources absent from `events`
 * stay in the book and are not projected.
 */
export function reconcile<E extends IdentityEvent>(events: readonly E[], book: IdentityBook = EMPTY_BOOK, parents?: ReadonlyMap<string, string>): ReconcileResult<E> {
  // A copied occurrence may lack series fields even when another source has them.
  const recurring = new Set<string>();
  for (const {google} of events) {
    const uid = clip(google?.iCalUID);
    if (uid && (google?.originalStart || google?.recurringEventId)) recurring.add(uid);
  }
  const copies: Copy<E>[] = events.map((event, index) => {
    const eventId = googleEventId(event);
    const provider = providerKey(event, recurring);
    const iCalUid = clip(event.google?.iCalUID);
    const seriesId = clip(event.google?.recurringEventId);
    const occurrence = clip(event.google?.originalStart);
    const title = normalTitle(event.title);
    return {
      index,
      event,
      eventId,
      sourceKey: sourceKey(event.calendarKey, eventId),
      titleKey: !title || title === "(no title)" ? "" : title.replace(/[‐‑‒–—−]/gu, "-").replace(/[‘’]/gu, "'"),
      startMs: event.allDay ? Date.parse(`${event.start}T00:00:00Z`) : Date.parse(event.start),
      ...(provider ? { providerKey: provider } : {}),
      ...(iCalUid ? { iCalUid } : {}),
      ...(seriesId ? { seriesId } : {}),
      ...(occurrence ? { occurrence } : {}),
    };
  });
  const parent = copies.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root]!;
    let cursor = index;
    while (parent[cursor] !== root) {
      const next = parent[cursor]!;
      parent[cursor] = root;
      cursor = next;
    }
    return root;
  };
  const union = (left: number, right: number) => {
    const a = find(left);
    const b = find(right);
    if (a !== b) parent[b] = a;
  };
  const splitPairs = new Set<string>();
  for (const override of book.overrides) {
    if (override.kind !== "split") continue;
    for (let i = 0; i < override.sources.length; i += 1) {
      for (let j = i + 1; j < override.sources.length; j += 1) {
        const a = override.sources[i]!;
        const b = override.sources[j]!;
        splitPairs.add(pairKey(sourceKey(a.calendarKey, a.eventId), sourceKey(b.calendarKey, b.eventId)));
      }
    }
  }
  const blocks = (left: number, right: number) => {
    if (!splitPairs.size) return false;
    const a = find(left);
    const b = find(right);
    if (a === b) return false;
    const leftCopies = copies.filter((copy) => find(copy.index) === a);
    const rightCopies = copies.filter((copy) => find(copy.index) === b);
    return leftCopies.some((one) => rightCopies.some((other) => splitPairs.has(pairKey(one.sourceKey, other.sourceKey))));
  };
  const unionAll = (group: readonly Copy<E>[]) => {
    for (const copy of group) {
      for (const other of group) {
        if (copy.index === other.index || find(copy.index) === find(other.index) || blocks(copy.index, other.index)) continue;
        union(copy.index, other.index);
      }
    }
  };
  for (const override of book.overrides) {
    if (override.kind !== "merge") continue;
    const wanted = new Set(override.sources.map((source) => sourceKey(source.calendarKey, source.eventId)));
    unionAll(copies.filter((copy) => wanted.has(copy.sourceKey)));
  }
  const byProvider = new Map<string, Copy<E>[]>();
  for (const copy of copies) {
    if (!copy.providerKey) continue;
    const list = byProvider.get(copy.providerKey) ?? [];
    list.push(copy);
    byProvider.set(copy.providerKey, list);
  }
  for (const group of byProvider.values()) unionAll(group);
  const stored = new Map(book.sources.map((source) => [sourceKey(source.calendarKey, source.eventId), source]));
  const byStored = new Map<string, Copy<E>[]>();
  for (const copy of copies) {
    const previous = stored.get(copy.sourceKey);
    if (!previous) continue;
    const list = byStored.get(previous.fpId) ?? [];
    list.push(copy);
    byStored.set(previous.fpId, list);
  }
  const venue = (copy: Copy<E>) => normalTitle(copy.event.location ?? "");
  const consistent = (values: string[]) => new Set(values.filter(Boolean)).size <= 1;
  // A remembered match is weaker than fresh evidence. Manual decisions were applied first.
  for (const group of byStored.values()) {
    const starts = group.map(c => c.startMs);
    if (group.every(c => c.titleKey && c.event.allDay === group[0]!.event.allDay) &&
        Math.max(...starts) - Math.min(...starts) <= MERGE_WINDOW_MS &&
        consistent(group.map(c => c.providerKey ?? "")) && consistent(group.map(venue)) &&
        consistent(group.map(c => c.event.start.slice(0, 10))) &&
        !group.some(c => parents?.has(c.event.calendarKey))) unionAll(group);
  }

  // Independent entries have unrelated provider IDs. Require a unique, exact
  // appointment on two different parents' personal calendars. Never join series.
  if (parents?.size) {
    const locations = new Map<number, string[]>();
    const appointments = new Map<string, Copy<E>[]>();
    for (const copy of copies) {
      const root = find(copy.index);
      const linked = locations.get(root) ?? [];
      linked.push(venue(copy));
      locations.set(root, linked);
      const { event } = copy;
      if (!parents.has(event.calendarKey) || event.allDay || copy.seriesId || copy.occurrence ||
          !copy.titleKey || !(Date.parse(event.end) > copy.startMs)) continue;
      const key = JSON.stringify([copy.titleKey, copy.startMs, Date.parse(event.end)]);
      const bucket = appointments.get(key) ?? [];
      bucket.push(copy);
      appointments.set(key, bucket);
    }
    for (const bucket of appointments.values()) {
      if (bucket.length !== 2) continue;
      const [a, b] = bucket as [Copy<E>, Copy<E>];
      if (parents.get(a.event.calendarKey) !== parents.get(b.event.calendarKey) &&
          consistent(bucket.flatMap(c => locations.get(find(c.index)) ?? []))) unionAll(bucket);
    }
  }

  type Open = {
    anchor: number;
    earliestStart: number;
    latestStart: number;
    earliestDate: string;
    allDay: boolean;
    titleKey: string;
    calendarKeys: Set<string>;
    locations: Set<string>;
  };
  const opens: Open[] = [];
  const timedOrder = (left: Copy<E>, right: Copy<E>) =>
    (Number.isFinite(left.startMs) ? left.startMs : Number.POSITIVE_INFINITY) - (Number.isFinite(right.startMs) ? right.startMs : Number.POSITIVE_INFINITY) ||
    left.event.calendarKey.localeCompare(right.event.calendarKey) ||
    left.event.id.localeCompare(right.event.id);
  // Index complete groups before attaching imports. A later member of a group
  // can supply a venue or calendar that rules out an otherwise plausible match.
  const linked = new Set<number>();
  for (const copy of copies) {
    const root = find(copy.index);
    if (root !== copy.index || copy.providerKey) linked.add(root);
  }
  const anchored = (copy: Copy<E>) => linked.has(find(copy.index));
  const orderedCopies = [...copies].sort((a, b) => Number(anchored(b)) - Number(anchored(a)) || timedOrder(a, b));
  const byRoot = new Map<number, Open>();
  for (const copy of orderedCopies) {
    const root = find(copy.index);
    const within = (open: Open) => {
      if (parents?.has(copy.event.calendarKey) && [...open.calendarKeys].some(key => parents.has(key))) return false;
      if (venue(copy) && open.locations.size && !open.locations.has(venue(copy))) return false;
      if (!copy.titleKey || copy.event.allDay !== open.allDay || open.titleKey !== copy.titleKey) return false;
      if (copy.event.allDay) return copy.event.start === open.earliestDate;
      if (!Number.isFinite(open.earliestStart) || !Number.isFinite(copy.startMs)) return false;
      return Math.max(copy.startMs, open.latestStart) - Math.min(copy.startMs, open.earliestStart) <= MERGE_WINDOW_MS;
    };
    const matches = anchored(copy) ? [] : opens.filter(open =>
      within(open) && !open.calendarKeys.has(copy.event.calendarKey) && !blocks(open.anchor, copy.index));
    const open = byRoot.get(root) ?? (matches.length === 1 ? matches[0] : undefined);
    if (open) {
      union(open.anchor, copy.index);
      if (venue(copy)) open.locations.add(venue(copy));
      open.calendarKeys.add(copy.event.calendarKey);
      open.earliestStart = Math.min(open.earliestStart, copy.startMs);
      open.latestStart = Math.max(open.latestStart, copy.startMs);
      continue;
    }
    const candidate = {
      anchor: copy.index,
      earliestStart: copy.startMs,
      latestStart: copy.startMs,
      earliestDate: copy.event.start,
      allDay: copy.event.allDay,
      titleKey: copy.titleKey,
      locations: new Set([venue(copy)].filter(Boolean)),
      calendarKeys: new Set([copy.event.calendarKey]),
    };
    byRoot.set(root, candidate);
    opens.push(candidate);
  }

  const components = new Map<number, Copy<E>[]>();
  for (const copy of copies) {
    const root = find(copy.index);
    const list = components.get(root) ?? [];
    list.push(copy);
    components.set(root, list);
  }
  const ordered = [...components.values()].sort((left, right) => {
    const a = left.map((copy) => copy.sourceKey).sort()[0]!;
    const b = right.map((copy) => copy.sourceKey).sort()[0]!;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const used = new Set<string>();
  const fpOf = new Map<number, string>();
  for (const component of ordered) {
    const storedIds = [...new Set(component.flatMap((copy) => {
      const previous = stored.get(copy.sourceKey);
      return previous ? [previous.fpId] : [];
    }))].sort();
    const kept = storedIds.find((id) => FP_ID.test(id) && !used.has(id));
    const fpId = kept ?? freshId(component.map((copy) => ({ calendarKey: copy.event.calendarKey, eventId: copy.eventId })), used);
    used.add(fpId);
    fpOf.set(find(component[0]!.index), fpId);
  }

  const sources: IdentitySource[] = [];
  const legacy: LegacyRef[] = [];
  const dropLegacy: LegacyRef[] = [];
  const knownLegacy = new Set(book.legacy.map((ref) => `${ref.fpId}\u0000${ref.ref}`));
  for (const copy of copies) {
    const fpId = fpOf.get(find(copy.index))!;
    const next: IdentitySource = {
      calendarKey: copy.event.calendarKey,
      eventId: copy.eventId,
      fpId,
      ...(copy.iCalUid ? { iCalUid: copy.iCalUid } : {}),
      ...(copy.seriesId ? { seriesId: copy.seriesId } : {}),
      ...(copy.occurrence ? { occurrence: copy.occurrence } : {}),
    };
    const previous = stored.get(copy.sourceKey);
    if (!previous || !sameSource(previous, next)) sources.push(next);
    if (previous && previous.fpId !== fpId && knownLegacy.has(`${previous.fpId}\u0000${copy.event.id}`)) {
      dropLegacy.push({ fpId: previous.fpId, ref: copy.event.id });
    }
    if (!knownLegacy.has(`${fpId}\u0000${copy.event.id}`)) legacy.push({ fpId, ref: copy.event.id });
  }
  const byStart = (left: E, right: E) =>
    Date.parse(left.allDay ? `${left.start}T00:00:00Z` : left.start) - Date.parse(right.allDay ? `${right.start}T00:00:00Z` : right.start) ||
    left.calendarKey.localeCompare(right.calendarKey) ||
    left.id.localeCompare(right.id);
  const groups = [...components.values()]
    .map((component) => {
      const fpId = fpOf.get(find(component[0]!.index))!;
      const copiesInGroup = component.map((copy) => copy.event).sort(byStart);
      const legacyIds = [
        ...new Set([
          ...copiesInGroup.map((event) => event.id),
          ...book.legacy.filter((ref) => ref.fpId === fpId).map((ref) => ref.ref),
          ...legacy.filter((ref) => ref.fpId === fpId).map((ref) => ref.ref),
        ]),
      ].filter((ref) => !dropLegacy.some((dropped) => dropped.fpId === fpId && dropped.ref === ref));
      return { fpId, copies: copiesInGroup, legacyIds, at: copiesInGroup[0]! };
    })
    .sort((left, right) => copies.find((copy) => copy.event === left.at)!.index - copies.find((copy) => copy.event === right.at)!.index)
    .map(({ fpId, copies: grouped, legacyIds }) => ({ fpId, copies: grouped, legacyIds }));
  return { groups, patch: { sources, legacy, dropLegacy, dirty: sources.length + legacy.length + dropLegacy.length > 0 } };
}

/** The one Google event a write may touch. Never an fp-id, and never more than one source. */
export function resolveWriteSource(
  requested: { calendarKey: string; eventId: string },
  sources: readonly { calendarKey: string; eventId: string }[],
  authorized: ReadonlySet<string>,
): { calendarKey: string; eventId: string } | undefined {
  if (FP_ID.test(requested.eventId)) return undefined;
  const usable = sources.filter((source) => authorized.has(source.calendarKey) && !FP_ID.test(source.eventId));
  const exact = usable.find((source) => source.calendarKey === requested.calendarKey && source.eventId === requested.eventId);
  if (exact) return { calendarKey: exact.calendarKey, eventId: exact.eventId };
  const ranked = [...usable].sort((left, right) => left.calendarKey.localeCompare(right.calendarKey) || left.eventId.localeCompare(right.eventId));
  const chosen = ranked[0];
  return chosen ? { calendarKey: chosen.calendarKey, eventId: chosen.eventId } : undefined;
}

export function memoryOf(store: object | undefined): IdentityMemory | undefined {
  if (!store) return undefined;
  const candidate = store as Partial<IdentityMemory>;
  if (typeof candidate.identityBook !== "function" || typeof candidate.rememberIdentity !== "function") return undefined;
  return {
    identityBook: () => candidate.identityBook!(),
    rememberIdentity: (patch) => candidate.rememberIdentity!(patch),
  };
}

/** Reads the durable book when `memory` is open, groups the copies, and stores new bindings. */
export async function dedupEvents<E extends IdentityEvent>(events: readonly E[], memory: IdentityMemory | undefined,
  calendars: readonly CalendarConfig[] = [], members: readonly MemberConfig[] = [], display = false): Promise<ReconcileResult<E>> {
  const book = memory ? await memory.identityBook() : EMPTY_BOOK;
  const parents = new Map<string, string>();
  for (const { key, kind, owners } of calendars) {
    if (kind === "personal" && owners.length === 1 && members.some(m => m.id === owners[0] && m.role === "parent")) {
      parents.set(key, owners[0]!);
    }
  }
  const result = reconcile(events, book, parents);
  if (memory && result.patch.dirty) await memory.rememberIdentity(result.patch);
  return display ? { ...result, groups: displayGroups(result.groups, book) } : result;
}

/** Display aliases never enter the identity book, reminders or write resolution. */
export function agendaEvents<E extends IdentityEvent>(events: readonly E[], memory: IdentityMemory | undefined,
  calendars: readonly CalendarConfig[] = [], members: readonly MemberConfig[] = []) {
  return dedupEvents(events, memory, calendars, members, true);
}

// Normalize suite-first and street-first forms only when both unit and street are explicit.
function venueKey(location = ""): string {
  const value = normalTitle(location);
  const street = /\b(\d+(-\d+)?) (\p{L}+(?: \p{L}+){0,4}?) (st|rd|ave|blvd|dr)\b/u.exec(value);
  if (!street) return value;
  const [first, second] = street[1]!.split("-");
  const unit = /\b(?:suite|unit) (\d+)\b/u.exec(value)?.[1];
  if (!second && !unit || second && unit && first !== unit) return value;
  return JSON.stringify([second ?? first, street[3], street[4], second ? first : unit]);
}

function displayGroups<E extends IdentityEvent>(groups: IdentityGroup<E>[], book: IdentityBook): IdentityGroup<E>[] {
  const protectedIds = new Set(book.overrides.flatMap(o => o.sources.map(s => sourceKey(s.calendarKey, s.eventId))));
  const buckets = new Map<string, IdentityGroup<E>[]>();
  for (const group of groups) {
    const e = group.copies[0]!;
    if (group.copies.length !== 1 || e.allDay || e.google?.recurringEventId || e.google?.originalStart ||
        protectedIds.has(sourceKey(e.calendarKey, googleEventId(e))) || !(Date.parse(e.end) > Date.parse(e.start))) continue;
    const title = normalTitle(e.title).replace(/\bdr\./gu, "dr");
    const rehearsal = /^(?:school )?(.+ concert dress rehearsal)$/u.exec(title);
    const doctor = /^(?:doctor )?appointment with dr (\p{L}+ \p{L}+)$/u.exec(title);
    if (!rehearsal && !doctor) continue;
    const key = JSON.stringify([e.start, e.end, rehearsal?.[1], doctor?.[1], doctor ? venueKey(e.location) : null]);
    const bucket = buckets.get(key) ?? [];
    bucket.push(group);
    buckets.set(key, bucket);
  }
  const replaced = new Map<IdentityGroup<E>, IdentityGroup<E> | null>();
  for (const bucket of buckets.values()) {
    if (bucket.length !== 2) continue;
    const [one, two] = bucket as [IdentityGroup<E>, IdentityGroup<E>];
    const a = one.copies[0]!, b = two.copies[0]!;
    if (a.calendarKey === b.calendarKey || normalTitle(a.title) === normalTitle(b.title)) continue;
    const left = venueKey(a.location), right = venueKey(b.location);
    if (a.title.toLowerCase().includes("appointment") && (!left || !right)) continue;
    if (left && right && left !== right) continue;
    replaced.set(one, { ...one, copies: [a, b] });
    replaced.set(two, null);
  }
  return groups.flatMap(g => replaced.has(g) ? replaced.get(g) ?? [] : g);
}
