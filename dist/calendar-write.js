import { narrowedAudience } from "./audience.js";
import { createHash } from "node:crypto";
import { calendarTitle, clearCalendarCache } from "./calendar-gog.js";
import { resolveWriteRequester } from "./requester.js";
import { addDays, parseDate } from "./week.js";
import { stderrOf } from "./grant.js";
import { gateWrite } from "./write-gate.js";
import { named, OP_VERB, somethingWrongLine } from "./write-lines.js";
export { OP_VERB, somethingWrongLine };
/** ux's line for a write gog could not make for any reason but the read-only grant. Nothing of gog's own text. */
export const unreachableLine = (op, name) => `I couldn't reach the calendar just now, so I didn't ${OP_VERB[op]} ${named(name)}. Try again in a bit.`;
/** ux's line when the event changed on Google after the hook read it for a parent: named as the parent approved it. */
export const changedWhileWaitingLine = (op, name) => `${name ? `**${name}**` : "That event"} was changed while it was waiting for approval, so I didn't ${OP_VERB[op]} it. Ask again if you still want to.`;
/** END_BEFORE_START for a change. */
export const END_BEFORE_START_CHANGE = "The end has to be after the start. Nothing was changed.";
/** ux's line for a write whose end is not after its start. */
export const END_BEFORE_START = "The end has to be after the start. Nothing was added.";
const KEY_MAX = 256;
const DAY_MS = 86_400_000;
const PAGE_SIZE = "250";
/** Shape checks from Bernie's send_email idempotency key (email_service.py). */
export function checkKey(key) {
    if (key.trim() === "")
        throw new Error("oc-family-pack: write key must not be blank");
    if (key.length > KEY_MAX)
        throw new Error(`oc-family-pack: write key must be at most ${KEY_MAX} characters`);
    if (/[\r\n]/.test(key))
        throw new Error("oc-family-pack: write key must not contain newlines");
    return key;
}
export function requesterTag(requester) {
    switch (requester.from) {
        case "discord":
            return requester.member ? `discord:${requester.member.id}` : "discord:unmatched";
        case "voice":
            return requester.member ? `voice:${requester.member.id}` : "voice:unmatched";
        case "tool":
            // Off Discord the owner flag names no person, and the hook can't see it on tools.invoke.
            return "tool";
        case "page":
            return requester.memberId === undefined ? "page" : `page:${requester.memberId}`;
        case "other":
            return "other";
    }
}
/**
 * What a retry shares with the first try. A tool call uses the message id, else the session
 * key, never the tool call id (a retried turn gets a new one); OpenClaw 2026.9.7 hands a
 * plugin no message id, so today it is the session key. A page action uses the payload's
 * per-submit requestId and never falls back to the session key, so two deliberate adds in
 * one session are two events. The requestId only spots duplicates; it is never identity.
 * No scope means no write.
 */
export function writeScope(context, payload) {
    const key = context.source === "tool"
        ? context.tool.sessionKey
        : context.source === "session-action" && isRecord(payload) && typeof payload.requestId === "string"
            ? payload.requestId
            : undefined;
    return key && key.trim() ? key : undefined;
}
function normalizeTime(value, allDay) {
    const text = value.trim();
    if (allDay) {
        if (parseDate(text) === undefined)
            throw new Error(`oc-family-pack: an all-day write needs a date, got ${JSON.stringify(text)}`);
        return text;
    }
    const time = Date.parse(text);
    if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.test(text) ||
        parseDate(text.slice(0, 10)) === undefined || !Number.isFinite(time)) {
        throw new Error(`oc-family-pack: a timed write needs a date and time, got ${JSON.stringify(text)}`);
    }
    return new Date(time).toISOString();
}
/** Same request, same fields: trimmed text, instants in UTC, empty optional text dropped. Key order is fixed. */
export function normalizeCreate(fields) {
    const allDay = fields.allDay === true;
    if (fields.end === undefined && !allDay)
        throw new Error("oc-family-pack: a timed write needs an end");
    const start = normalizeTime(fields.start, allDay);
    const normalized = {
        title: fields.title.trim(),
        start,
        end: fields.end === undefined ? addDays(start, 1) : normalizeTime(fields.end, allDay),
        allDay,
    };
    // All-day ends are exclusive dates, so the same day is empty too. ISO dates and UTC instants compare as text.
    if (normalized.end <= normalized.start)
        throw new Error(END_BEFORE_START);
    const location = fields.location?.trim();
    const description = fields.description?.trim();
    if (location)
        normalized.location = location;
    if (description)
        normalized.description = description;
    return normalized;
}
export function baseKey(parts) {
    const text = JSON.stringify([parts.requester, parts.op, parts.calendarId, parts.fields, parts.scope]);
    return checkKey(createHash("sha256").update(text).digest("hex"));
}
/** A base key plus how many committed rows already share it, so add, delete, add again is two writes. */
export function requestKey(base, committed) {
    return checkKey(`${base}.${committed}`);
}
const held = new Map();
/** One write per base key at a time in this process: the lookup, the create and the log row run under it. */
export async function withKeyLock(key, run) {
    const previous = held.get(key) ?? Promise.resolve();
    let release = () => undefined;
    const mine = new Promise((resolve) => {
        release = resolve;
    });
    const tail = previous.then(() => mine);
    held.set(key, tail);
    await previous;
    try {
        return await run();
    }
    finally {
        release();
        if (held.get(key) === tail)
            held.delete(key);
    }
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function privateProps(item) {
    const props = item.extendedProperties;
    return isRecord(props) && isRecord(props.private) ? props.private : {};
}
/** The five fields the log keeps of an event, never the description. */
function fiveFields(fields) {
    return { summary: fields.title, start: fields.start, end: fields.end, allDay: fields.allDay, ...(fields.location ? { location: fields.location } : {}) };
}
/** What the log keeps of a create: the five fields. */
export function loggedFields(fields) {
    return JSON.stringify(fiveFields(fields));
}
/** Every value, user text included, rides inside one `--name=value` argv element. */
function flag(name, value) {
    return `--${name}=${value}`;
}
/** A day either side of the event, so a timezone slip cannot hide the match. */
function lookupWindow(fields) {
    if (fields.allDay)
        return { from: addDays(fields.start, -1), to: addDays(fields.end, 1) };
    return {
        from: new Date(Date.parse(fields.start) - DAY_MS).toISOString(),
        to: new Date(Date.parse(fields.end) + DAY_MS).toISOString(),
    };
}
async function findLive(deps, calendarId, base, fields) {
    const { from, to } = lookupWindow(fields);
    const { stdout } = await deps.runGog(deps.config.gogPath, [
        "calendar",
        "events",
        flag("from", from),
        flag("to", to),
        flag("private-prop-filter", `ocfpBase=${base}`),
        "--all-pages",
        "--max",
        PAGE_SIZE,
        "--json",
        "--no-input",
        "--",
        calendarId,
    ]);
    const raw = JSON.parse(stdout);
    const items = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.events) ? raw.events : undefined;
    if (!items)
        throw new Error("oc-family-pack: gog returned an unreadable event list");
    for (const item of items) {
        if (!isRecord(item) || item.status === "cancelled" || typeof item.id !== "string")
            continue;
        const props = privateProps(item);
        if (props.ocfpBase !== base)
            continue;
        return { eventId: item.id, key: typeof props.ocfpKey === "string" ? props.ocfpKey : undefined };
    }
    return undefined;
}
function createArgs(deps, request, fields, base, key) {
    return [
        "calendar",
        "create",
        flag("summary", fields.title),
        flag("from", fields.start),
        flag("to", fields.end),
        ...(fields.allDay ? ["--all-day"] : [flag("timezone", deps.config.timezone)]),
        ...(fields.location ? [flag("location", fields.location)] : []),
        ...(fields.description ? [flag("description", fields.description)] : []),
        // gog's default is none today; saying so keeps guests from surprise Google emails if that changes.
        flag("send-updates", "none"),
        flag("private-prop", `ocfpBase=${base}`),
        flag("private-prop", `ocfpKey=${key}`),
        "--json",
        "--no-input",
        "--",
        request.calendarId,
    ];
}
function createdId(stdout) {
    const raw = JSON.parse(stdout);
    const event = isRecord(raw) && isRecord(raw.event) ? raw.event : raw;
    if (!isRecord(event) || typeof event.id !== "string" || event.id === "")
        throw new Error("oc-family-pack: gog create returned no event id");
    return event.id;
}
/** A failed row is history only: if the store won't take it either, the outcome still stands. */
async function logFailed(deps, row) {
    await deps.log.appendWriteLog({ ...row, status: "failed" }, { ifAbsent: false }).catch(() => undefined);
}
/**
 * gog wrote, so the person gets the success line even if the log write fails. `ifAbsent` is
 * INSERT OR IGNORE for a write found already done; a real write is a plain INSERT, whose
 * throw is caught here. A retry finds the write in Google and logs it then.
 */
async function logCommitted(deps, row, ifAbsent) {
    await deps.log.appendWriteLog({ ...row, status: "committed" }, { ifAbsent }).catch(() => undefined);
}
/**
 * gog failed. The grant flips first (the holder's one setter, the shared READONLY_GRANT
 * matcher), so it never waits on the failed row; then the row; then an outcome with none of
 * gog's text.
 */
async function failGog(deps, error, row) {
    const readonly = deps.grant.noteWriteFailure(error);
    await logFailed(deps, row);
    if (readonly)
        return { status: "failed", reason: "readonly" };
    return { status: "failed", reason: "unreachable" };
}
/**
 * Creates one event at most once per request. A retry, a second identical call, or a
 * retry after gog succeeded but the log write died finds the event by its `ocfpBase`
 * private property and logs it with INSERT OR IGNORE instead of creating another.
 */
export async function createEvent(deps, request) {
    const fields = normalizeCreate(request.fields);
    const base = baseKey({ requester: request.requester, op: "create", calendarId: request.calendarId, fields, scope: checkKey(request.scope) });
    const row = { baseKey: base, requester: request.requester, op: "create", calendarId: request.calendarId, afterJson: loggedFields(fields) };
    return withKeyLock(base, async () => {
        let key;
        try {
            key = requestKey(base, await deps.log.countCommittedWrites(base));
        }
        catch {
            await logFailed(deps, { ...row, requestKey: requestKey(base, 0) });
            return { status: "failed", reason: "store" };
        }
        const gogFailed = (error) => failGog(deps, error, { ...row, requestKey: key });
        let live;
        try {
            live = await findLive(deps, request.calendarId, base, fields);
        }
        catch (error) {
            return gogFailed(error);
        }
        if (live) {
            const liveKey = live.key?.startsWith(`${base}.`) ? checkKey(live.key) : key;
            await logCommitted(deps, { ...row, requestKey: liveKey, eventId: live.eventId }, true);
            return { status: "existing", eventId: live.eventId, key: liveKey };
        }
        let eventId;
        try {
            eventId = createdId((await deps.runGog(deps.config.gogPath, createArgs(deps, request, fields, base, key))).stdout);
        }
        catch (error) {
            return gogFailed(error);
        }
        await logCommitted(deps, { ...row, requestKey: key, eventId }, false);
        clearCalendarCache(request.calendarId);
        return { status: "created", eventId, key };
    });
}
export function schoolGuard(config, calendar, requester) {
    if (calendar.kind !== "school" || requester.from !== "discord" || requester.member?.role !== "kid")
        return undefined;
    const id = requester.member.id;
    const calendars = new Map([[calendar.key, calendar]]);
    return (title) => Boolean(title.trim()) &&
        (narrowedAudience({ calendarKey: calendar.key, title: calendarTitle(title) }, calendars, config.members, config.audienceRules)?.includes(id) ?? true);
}
/** An update that names nothing to change. */
export const NOTHING_TO_CHANGE = "oc-family-pack: an update needs something to change";
/** Same rule as a create: trimmed text, instants in UTC, a date-only time is all-day. Key order is fixed. */
export function normalizeChange(fields) {
    const out = {};
    const title = fields.title?.trim();
    if (title)
        out.title = title;
    const shape = fields.start ?? fields.end;
    const allDay = fields.allDay ?? (shape === undefined ? undefined : parseDate(shape.trim()) !== undefined);
    if (fields.start !== undefined)
        out.start = normalizeTime(fields.start, allDay === true);
    if (fields.end !== undefined)
        out.end = normalizeTime(fields.end, allDay === true);
    if (allDay !== undefined)
        out.allDay = allDay;
    if (out.start !== undefined && out.end !== undefined && out.end <= out.start)
        throw new Error(END_BEFORE_START);
    const location = fields.location?.trim();
    const description = fields.description?.trim();
    if (location)
        out.location = location;
    if (description)
        out.description = description;
    if (Object.keys(out).length === 0)
        throw new Error(NOTHING_TO_CHANGE);
    return out;
}
/** The change's key: everything that makes it this change, and the retry scope. A create's key is unchanged. */
export function changeBaseKey(request) {
    const changes = request.op === "update" ? normalizeChange(request.fields ?? {}) : request.op === "move" ? { destination: request.destinationId ?? "" } : {};
    const text = JSON.stringify([
        request.requester,
        request.op,
        request.calendarId,
        request.eventId,
        changes,
        request.series ?? null,
        checkKey(request.scope),
    ]);
    return checkKey(createHash("sha256").update(text).digest("hex"));
}
/** What changes whenever Google changes the event: its etag, else its updated time. */
function versionOf(item) {
    for (const value of [item.etag, item.updated])
        if (typeof value === "string" && value.trim())
            return value;
    return undefined;
}
const GONE = /\b410\b|\bgone\b|has been deleted/i;
const NOT_FOUND = /\b404\b|notFound|not found/i;
function readWhen(value) {
    if (!isRecord(value))
        return undefined;
    if (typeof value.dateTime === "string" && Number.isFinite(Date.parse(value.dateTime)))
        return { at: new Date(value.dateTime).toISOString(), allDay: false };
    if (typeof value.date === "string" && parseDate(value.date) !== undefined)
        return { at: value.date, allDay: true };
    return undefined;
}
function readSnapshot(item) {
    if (!isRecord(item) || typeof item.id !== "string")
        return undefined;
    const start = readWhen(item.start);
    const end = readWhen(item.end) ?? start;
    if (!start || !end)
        return undefined;
    const event = { eventId: item.id, title: typeof item.summary === "string" ? item.summary : "", start: start.at, end: end.at, allDay: start.allDay };
    if (typeof item.location === "string" && item.location.trim())
        event.location = item.location.trim();
    if (typeof item.description === "string" && item.description.trim())
        event.description = item.description.trim();
    if (typeof item.recurringEventId === "string" && item.recurringEventId)
        event.recurringEventId = item.recurringEventId;
    if (Array.isArray(item.recurrence) && item.recurrence.length) {
        event.recurrence = item.recurrence.filter((line) => typeof line === "string");
    }
    const original = readWhen(item.originalStartTime);
    if (original)
        event.originalStart = original.at;
    return event;
}
/** One event by id. A 404 is missing; a 410 or a cancelled event is gone. Anything else is gog's failure. */
export async function getEvent(deps, calendarId, eventId) {
    let stdout;
    try {
        ({ stdout } = await deps.runGog(deps.config.gogPath, ["calendar", "event", "--json", "--no-input", "--", calendarId, eventId]));
    }
    catch (error) {
        const stderr = stderrOf(error);
        if (GONE.test(stderr))
            return { status: "gone" };
        if (NOT_FOUND.test(stderr))
            return { status: "missing" };
        throw error;
    }
    const raw = JSON.parse(stdout);
    const item = isRecord(raw) && isRecord(raw.event) ? raw.event : raw;
    const event = readSnapshot(item);
    if (isRecord(item) && item.status === "cancelled")
        return event ? { status: "gone", event } : { status: "gone" };
    if (!event || !isRecord(item))
        throw new Error("oc-family-pack: gog returned an unreadable event");
    const version = versionOf(item);
    return { status: "found", event, ...(version ? { version } : {}) };
}
/** Resolve the same target for approval, retry detection and execution. A dated exception
 * can differ from its series. Both must be visible and both versions must still match. */
export async function changeSubject(deps, calendarId, found, scope, change, canRead) {
    const occurrence = found.event;
    if (!occurrence || (canRead && !canRead(occurrence.title)))
        return { status: "not-found" };
    // A series id without an instance defaults to the entire series in gog.
    if (occurrence.recurrence || (scope && scope !== "single" && !occurrence.recurringEventId)) {
        return { status: "invalid", message: "Please choose a dated occurrence of the repeating event. Nothing was changed." };
    }
    let event = occurrence;
    let version = found.status === "found" ? found.version : undefined;
    let series;
    if (scope && scope !== "single" && occurrence.recurringEventId) {
        const parent = await getEvent(deps, calendarId, occurrence.recurringEventId);
        if (parent.status !== "found")
            return { status: "series-gone" };
        if (!parent.event.recurrence?.length || (canRead && !canRead(parent.event.title)))
            return { status: "not-found" };
        series = parent.event;
        version = version && parent.version ? JSON.stringify([version, series.eventId, parent.version]) : undefined;
        event = series;
        if (scope === "future") {
            // A rescheduled exception's current time and length need not match the regular slot.
            const start = occurrence.originalStart;
            if (!start || (parseDate(start) !== undefined) !== series.allDay)
                return { status: "not-found" };
            event = { ...series, ...applyChange(series, { start }) };
        }
    }
    if (change.start === undefined && change.allDay !== undefined && change.allDay !== event.allDay) {
        return { status: "invalid", message: "Please include a new start when switching between timed and all-day events. Nothing was changed." };
    }
    if (change.end !== undefined && change.end <= (change.start ?? event.start))
        return { status: "invalid", message: END_BEFORE_START_CHANGE };
    return { status: "ready", event, version, ...(series ? { series } : {}) };
}
/** Moves the end with the start when only the start changes, so the event keeps its length. */
export function applyChange(before, change) {
    const allDay = change.allDay ?? before.allDay;
    const start = change.start ?? before.start;
    let end = change.end;
    if (end === undefined) {
        if (change.start === undefined && allDay === before.allDay)
            end = before.end;
        else if (allDay !== before.allDay)
            end = allDay ? addDays(start, 1) : new Date(Date.parse(start) + 3_600_000).toISOString();
        else if (allDay)
            end = addDays(start, Math.round(((parseDate(before.end) ?? 0) - (parseDate(before.start) ?? 0)) / DAY_MS));
        else
            end = new Date(Date.parse(start) + (Date.parse(before.end) - Date.parse(before.start))).toISOString();
    }
    const after = { title: change.title ?? before.title, start, end, allDay };
    const location = change.location ?? before.location;
    if (location)
        after.location = location;
    const description = change.description ?? before.description;
    if (description)
        after.description = description;
    return after;
}
function sameEvent(before, after) {
    return (before.title === after.title &&
        before.start === after.start &&
        before.end === after.end &&
        before.allDay === after.allDay &&
        (before.location ?? "") === (after.location ?? "") &&
        (before.description ?? "") === (after.description ?? ""));
}
/** The event gog writes to and its series flags: a repeating event's later or every occurrence goes through its series. */
function target(event, series) {
    if (!event.recurringEventId)
        return { eventId: event.eventId, flags: [] };
    const scope = series ?? "single";
    if (scope === "single")
        return { eventId: event.eventId, flags: [] };
    const original = event.originalStart ?? event.start;
    return { eventId: event.recurringEventId, flags: [flag("scope", scope), ...(scope === "future" ? [flag("original-start", original)] : [])] };
}
function updateArgs(calendarId, to, change, after) {
    const times = change.start !== undefined || change.end !== undefined || change.allDay !== undefined;
    return [
        "calendar",
        "update",
        ...(change.title !== undefined ? [flag("summary", after.title)] : []),
        ...(times ? [flag("from", after.start), flag("to", after.end), ...(after.allDay ? ["--all-day"] : [])] : []),
        ...(change.location !== undefined ? [flag("location", change.location)] : []),
        ...(change.description !== undefined ? [flag("description", change.description)] : []),
        ...to.flags,
        flag("send-updates", "none"),
        "--json",
        "--no-input",
        "--",
        calendarId,
        to.eventId,
    ];
}
function readLogged(json) {
    if (!json)
        return {};
    try {
        const parsed = JSON.parse(json);
        return isRecord(parsed) ? parsed : {};
    }
    catch {
        return {};
    }
}
function fieldsFromLog(logged) {
    const { summary, start, end, allDay, location } = logged;
    if (typeof summary !== "string" || typeof start !== "string" || typeof end !== "string" || typeof allDay !== "boolean")
        return undefined;
    return { title: summary, start, end, allDay, ...(typeof location === "string" ? { location } : {}) };
}
/**
 * Updates, moves or deletes one event at most once per request, under the base key's lock:
 * 1. recheck chat changes against the live calendars before treating them as retries.
 * 2. the event is read; a 404 is not found and writes no row (for a move, the destination
 *    is checked first, in case the move already happened);
 * 3. a deleted or cancelled event is not found and writes no row, except for a delete a parent
 *    approved, which is done;
 * 4. (the stamp's MAC, version included, was checked by the tool before the gate);
 * 5. a parent-approved change whose event has another version now is refused with ux's
 *    changed-while-waiting line and a failed row holding the event as it is now;
 * 6. an update the event already matches is logged with INSERT OR IGNORE and answered as existing;
 * 7. otherwise gog writes and the row is a plain INSERT.
 * Known gap: the window between this read and gog's write stays open. gog has no If-Match, and
 * the key's lock only orders our own writes.
 * before_json is the event's five fields (plus the series' recurrence and start for a
 * repeating change); after_json is the update's five fields, the move's destination, and the
 * series scope and original start.
 */
/**
 * ux: an event already deleted (410) or cancelled when we first look is not found and logs
 * nothing, like a 404. A single event cancelled after approval is done. One cancelled
 * occurrence says nothing about the rest of its series.
 */
const singleDelete = (request) => request.op === "delete" && (!request.series || request.series === "single");
export async function changeEvent(deps, request) {
    let change = {};
    if (request.op === "update") {
        try {
            change = normalizeChange(request.fields ?? {});
        }
        catch (error) {
            if (error instanceof Error && error.message === END_BEFORE_START)
                return { status: "invalid", message: END_BEFORE_START_CHANGE };
            throw error;
        }
    }
    const base = changeBaseKey(request);
    let key = requestKey(base, 0);
    const row = { requestKey: key, baseKey: base, requester: request.requester, op: request.op, calendarId: request.calendarId, eventId: request.eventId };
    return withKeyLock(base, async () => {
        let committed;
        const recheck = !request.perSubmit;
        let priorKey = key;
        try {
            if (recheck) {
                const count = await deps.log.countCommittedWrites(base);
                if (count > 0) {
                    priorKey = requestKey(base, count - 1);
                    row.requestKey = key = requestKey(base, count);
                }
            }
            committed = await deps.log.committedWrite(priorKey);
        }
        catch {
            await logFailed(deps, row);
            if (request.canRead)
                return { status: "failed", reason: "store" };
            const title = await getEvent(deps, request.calendarId, request.eventId).then((found) => found.event?.title, () => undefined);
            return { status: "failed", reason: "store", ...(title ? { title } : {}) };
        }
        const replay = () => {
            if (!committed)
                return;
            const loggedBefore = readLogged(committed.beforeJson);
            const loggedAfter = readLogged(committed.afterJson);
            const before = fieldsFromLog(loggedBefore);
            if (!before)
                return;
            const after = request.op === "update" ? (fieldsFromLog(loggedAfter) ?? before) : before;
            const from = seriesFromLog(request.series, loggedBefore, loggedAfter);
            return { status: "existing", eventId: committed.eventId ?? request.eventId, key: priorKey, before, after, ...(from ? { seriesFrom: from } : {}) };
        };
        const prior = replay();
        if (prior && !recheck && !request.canRead && !request.canReadDestination)
            return prior;
        const gogFailed = async (error, extra = {}, title) => ({
            ...(await failGog(deps, error, { ...row, ...extra })),
            ...(title ? { title } : {}),
        });
        let found;
        try {
            found = await getEvent(deps, request.calendarId, request.eventId);
            if (request.canRead && (!found.event || !request.canRead(found.event.title)))
                return { status: "not-found" };
            if (found.status !== "found" && request.op === "move" && request.destinationId) {
                const moved = await getEvent(deps, request.destinationId, request.eventId);
                if (moved.status === "found") {
                    if (request.canReadDestination && !request.canReadDestination(moved.event.title))
                        return { status: "not-found" };
                    const before = pick(moved.event);
                    if (prior?.status === "existing")
                        return { ...prior, before, after: before };
                    const logged = { ...row, beforeJson: JSON.stringify(fiveFields(before)), afterJson: JSON.stringify({ calendarId: request.destinationId }) };
                    await logCommitted(deps, logged, true);
                    return { status: "existing", eventId: request.eventId, key, before, after: before };
                }
            }
        }
        catch (error) {
            return gogFailed(error);
        }
        if (prior && singleDelete(request) && found.status !== "found" && !request.canRead)
            return prior;
        if (found.status === "missing" || (found.status === "gone" && (!singleDelete(request) || !request.approved || !found.event))) {
            const title = found.event?.title ?? request.approved?.title;
            return title ? { status: "not-found", title } : { status: "not-found" };
        }
        const occurrence = found.event;
        let subject;
        try {
            subject = await changeSubject(deps, request.calendarId, found, request.series, change, request.canRead);
        }
        catch (error) {
            return gogFailed(error, {}, occurrence.title);
        }
        if (subject.status === "series-gone" && prior && request.op === "delete" && !request.canRead)
            return prior;
        if (subject.status === "invalid")
            return subject;
        if (subject.status !== "ready")
            return { status: "not-found" };
        const { event, series, version } = subject;
        const before = pick(event);
        const beforeJson = JSON.stringify({ ...fiveFields(before), ...(series ? { recurrence: series.recurrence, seriesStart: series.start } : {}) });
        const seriesNote = series ? { scope: request.series, originalStart: occurrence.originalStart ?? occurrence.start } : undefined;
        const seriesFrom = series ? (request.series === "all" ? series.start : seriesNote?.originalStart) : undefined;
        const answer = (status, after) => ({
            status,
            eventId: request.eventId,
            key,
            before,
            after,
            ...(seriesFrom ? { seriesFrom } : {}),
        });
        const withBefore = { ...row, beforeJson };
        if (found.status === "gone") {
            await logCommitted(deps, { ...withBefore, ...(seriesNote ? { afterJson: JSON.stringify(seriesNote) } : {}) }, true);
            return answer("existing", before);
        }
        const after = request.op === "update" ? applyChange(event, change) : undefined;
        const matches = after && sameEvent(event, after) &&
            (request.series !== "future" || (occurrence.allDay === event.allDay && sameEvent(occurrence, applyChange(occurrence, change))));
        // A retry of the same stamped request sees a new version after our own write.
        if (matches && prior?.status === "existing")
            return { ...prior, before: request.canRead ? before : prior.before, after: before };
        if (request.approved && request.approved.version !== version) {
            await logFailed(deps, withBefore);
            return { status: "failed", reason: "stale", title: request.approved.title };
        }
        const to = target(occurrence, request.series);
        if (after) {
            if (after.end <= after.start)
                return { status: "invalid", message: END_BEFORE_START_CHANGE };
            const logged = { ...withBefore, afterJson: JSON.stringify({ ...fiveFields(after), ...(seriesNote ?? {}) }) };
            if (matches) {
                await logCommitted(deps, logged, true);
                return answer("existing", pick(after));
            }
            try {
                await deps.runGog(deps.config.gogPath, updateArgs(request.calendarId, to, change, after));
            }
            catch (error) {
                return gogFailed(error, { beforeJson }, event.title);
            }
            await logCommitted(deps, logged, false);
            clearCalendarCache(request.calendarId);
            return answer("changed", pick(after));
        }
        if (request.op === "move") {
            const destination = request.destinationId ?? "";
            try {
                await deps.runGog(deps.config.gogPath, ["calendar", "move", flag("send-updates", "none"), "--json", "--no-input", "--", request.calendarId, event.eventId, destination]);
            }
            catch (error) {
                return gogFailed(error, { beforeJson }, event.title);
            }
            await logCommitted(deps, { ...withBefore, afterJson: JSON.stringify({ calendarId: destination }) }, false);
            clearCalendarCache(request.calendarId);
            if (destination)
                clearCalendarCache(destination);
            return answer("changed", before);
        }
        const deleted = { ...withBefore, ...(seriesNote ? { afterJson: JSON.stringify(seriesNote) } : {}) };
        try {
            await deps.runGog(deps.config.gogPath, ["calendar", "delete", ...to.flags, flag("send-updates", "none"), "--force", "--no-input", "--", request.calendarId, to.eventId]);
        }
        catch (error) {
            if (!GONE.test(stderrOf(error)))
                return gogFailed(error, { beforeJson }, event.title);
            await logCommitted(deps, deleted, true);
            clearCalendarCache(request.calendarId);
            return answer("existing", before);
        }
        await logCommitted(deps, deleted, false);
        clearCalendarCache(request.calendarId);
        return answer("changed", before);
    });
}
function pick(event) {
    return { title: event.title, start: event.start, end: event.end, allDay: event.allDay, ...(event.location ? { location: event.location } : {}) };
}
function seriesFromLog(series, before, after) {
    if (!series || series === "single" || !Array.isArray(before.recurrence))
        return undefined;
    const from = series === "all" ? before.seriesStart : after.originalStart;
    return typeof from === "string" ? from : undefined;
}
/** The pipeline entry for update, move and delete: the gate (source and destination), then changeEvent. */
export async function submitChange(deps, submission) {
    const requester = deps.requester ?? resolveWriteRequester(deps.config.members, submission.context);
    const gate = gateWrite({
        writes: deps.config.writes,
        grant: deps.grant.get(),
        members: deps.config.members,
        requester,
        calendar: submission.calendar,
        ...(submission.destination ? { destination: submission.destination } : {}),
        ...(submission.table ? { table: submission.table } : {}),
    });
    if (gate.decision === "refused")
        return { status: "refused", message: gate.message };
    if (gate.decision === "needs-approval")
        return { status: "needs-approval", approvers: gate.approvers };
    const scope = writeScope(submission.context, submission.payload);
    if (scope === undefined)
        throw new Error("oc-family-pack: a write needs a retry scope");
    return changeEvent(deps, {
        perSubmit: submission.context.source === "session-action",
        canRead: schoolGuard(deps.config, submission.calendar, requester),
        canReadDestination: submission.destination && schoolGuard(deps.config, submission.destination, requester),
        requester: requesterTag(requester),
        scope,
        op: submission.op,
        calendarId: submission.calendar.id,
        eventId: submission.eventId,
        ...(submission.fields ? { fields: submission.fields } : {}),
        ...(submission.destination ? { destinationId: submission.destination.id } : {}),
        ...(submission.series ? { series: submission.series } : {}),
        ...(submission.approved ? { approved: submission.approved } : {}),
    });
}
/**
 * The pipeline entry for a create. The gate runs first, so a refusal never reaches gog or
 * the write log. A needs-approval result stops here; tool calls get their approval from the
 * before_tool_call hook (calendar-create.ts) and come back with `table`.
 */
export async function submitCreate(deps, submission) {
    const requester = deps.requester ?? resolveWriteRequester(deps.config.members, submission.context);
    const gate = gateWrite({
        writes: deps.config.writes,
        grant: deps.grant.get(),
        members: deps.config.members,
        requester,
        calendar: submission.calendar,
        ...(submission.table ? { table: submission.table } : {}),
    });
    if (gate.decision === "refused")
        return { status: "refused", message: gate.message };
    if (gate.decision === "needs-approval")
        return { status: "needs-approval", approvers: gate.approvers };
    const scope = writeScope(submission.context, submission.payload);
    if (scope === undefined)
        throw new Error("oc-family-pack: a write needs a retry scope");
    return createEvent(deps, { requester: requesterTag(requester), scope, calendarId: submission.calendar.id, fields: submission.fields });
}
