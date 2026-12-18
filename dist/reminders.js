import { eventParticipants } from "./participants.js";
import { visibleCalendarIds } from "./visibility.js";
import { eventPeople, inAudience } from "./audience.js";
import { deliveryRow, pollDelivery } from "./delivery.js";
import { Type } from "typebox";
import { DEMO_CALENDARS, DEMO_MEMBERS } from "./demo.js";
import { dedupEvents, memoryOf } from "./identity.js";
import { mergeGroup } from "./merge.js";
import { alertDeliveryFailure } from "./briefs.js";
import { REMINDER_TICK_MS, dueReminders, reminderAlert, reminderKey, reminderMessage } from "./reminder.js";
import { requesterFromFacts } from "./requester.js";
import { resolveMemberReference } from "./person.js";
import { readEvents } from "./schedule.js";
import { DEFAULT_REMINDER_MODE } from "./types.js";
import { localDate } from "./week.js";
export function leadsOf(config) {
    return config.reminderLeadMinutes ?? [15];
}
export function quietOf(config) {
    return config.quietHours ?? { startHour: 22, endHour: 7 };
}
function roster(config) {
    return config.demo ? DEMO_MEMBERS : config.members;
}
function modeOf(member, stored) {
    return (Object.hasOwn(stored, member.id) ? stored[member.id] : undefined) ?? member.reminders ?? DEFAULT_REMINDER_MODE;
}
/** Timed events in the window, copies merged, owners in roster order. All-day events are not reminders. */
async function reminderEvents(deps, now) {
    const { config } = deps;
    const timezone = config.timezone;
    const members = roster(config);
    const calendars = config.demo ? DEMO_CALENDARS : config.calendars;
    const start = localDate(now - 24 * 60 * 60_000, timezone);
    const end = localDate(now + Math.max(...leadsOf(config)) * 60_000 + REMINDER_TICK_MS, timezone);
    const read = await (deps.readCalendars ?? ((cfg, span) => readEvents(cfg, calendars, span)))(config, { range: { start, end, timezone } });
    if (read.status !== "ok")
        return undefined;
    const byKey = new Map(calendars.map((calendar) => [calendar.key, calendar]));
    const visibility = new Map(members.map(member => [member.id,
        visibleCalendarIds({ members: [...members], calendars: [...calendars] }, { kind: "member", id: member.id })]));
    const deduped = await dedupEvents(read.data.filter((event) => !event.allDay && byKey.has(event.calendarKey)), memoryOf(deps.store()), calendars, members);
    return deduped.groups.flatMap(({ copies, legacyIds }) => {
        // Keep the household delivery key, but never render from the household union.
        const id = copies[0].id;
        const updated = copies.flatMap(copy => copy.google?.updated ?? []).sort().at(-1) ?? "";
        const { ownerIds, participantIds } = eventPeople(copies, byKey, members, config);
        return members.flatMap(member => {
            if (!ownerIds.includes(member.id) && !participantIds.includes(member.id))
                return [];
            const child = member.role === "kid" ? member.id : undefined;
            const allowed = copies.filter(copy => inAudience(copy, byKey, members, config, child));
            const shown = allowed.filter(copy => visibility.get(member.id).has(byKey.get(copy.calendarKey).id));
            const used = shown.length || !child ? shown : allowed.filter(copy => eventParticipants(copy, members, config.participantOverrides).ids.includes(child));
            if (!used.length)
                return [];
            const event = mergeGroup(used);
            const shared = used.filter(copy => byKey.get(copy.calendarKey)?.kind === "shared");
            return [{ id, updated, legacyIds: legacyIds.filter(old => old !== id),
                    title: event.title, start: event.start, end: event.end,
                    ...(event.location === undefined ? {} : { location: event.location }),
                    ...(shared.length ? { shared: mergeGroup(shared) } : {}),
                    owners: [{ profileId: member.id, displayName: member.displayName }] }];
        });
    });
}
/** One poll: each due reminder is sent once to each owner, by that person's mode. */
export async function reminderTick(deps, now) {
    const store = deps.store();
    if (!store)
        return;
    const leads = leadsOf(deps.config);
    if (leads.length === 0)
        return;
    const recipients = roster(deps.config);
    const stored = await store.reminderModes();
    if (!recipients.some((member) => modeOf(member, stored) !== "off"))
        return;
    const events = await reminderEvents(deps, now);
    if (!events) {
        deps.log("oc-family-pack: reminders wait: the calendar read failed");
        return;
    }
    const members = new Map(recipients.map((member) => [member.id, member]));
    const who = (event) => event.owners.map((owner) => owner.displayName);
    const notices = new Map();
    for (const due of dueReminders(events, now, deps.config.timezone, leads, quietOf(deps.config))) {
        const member = members.get(due.profileId);
        if (!member || modeOf(member, stored) === "off")
            continue;
        const prior = (due.event.legacyIds ?? []).map((id) => reminderKey(id, due.leadMinutes, due.event.updated, due.profileId));
        if (await store.deliveryDone(due.key) || (await Promise.all(prior.map((key) => store.deliveryDone(key)))).some(Boolean))
            continue;
        // Chat or People may have changed while reading calendars and the delivery log.
        const mode = modeOf(member, await store.reminderModes());
        if (mode === "off" || (mode === "dm" && !member.discordId))
            continue;
        if (recipients !== roster(deps.config))
            return;
        const channel = deps.config.summaryChannel;
        let outcome;
        let target;
        if (mode === "channel" && channel === undefined) {
            outcome = { status: "failed", errorKind: "no-channel", detail: "no summary channel in config" };
            target = due.profileId;
        }
        else if (mode === "channel" && channel !== undefined) {
            const discordId = member?.discordId;
            const mention = discordId ? `<@${discordId}>` : due.displayName;
            const shared = due.event.shared;
            const message = shared
                ? reminderMessage({ ...shared, owners: [], updated: "", id: due.event.id }, Math.floor((Date.parse(shared.start) - now) / 60_000), deps.config.timezone, [], mention)
                : { text: `${mention} — You have something scheduled ${due.minsUntil <= 0 ? "now" : "in " + due.minsUntil + (due.minsUntil === 1 ? " minute" : " minutes")}. Check your calendar for details.` };
            const slot = JSON.stringify([channel, due.profileId, Date.parse(due.event.start), due.leadMinutes]);
            const previous = shared ? undefined : notices.get(slot);
            outcome = previous ?? await deps.deliver({ channel }, [message], due.key);
            if (!shared)
                notices.set(slot, outcome);
            target = channel;
        }
        else {
            outcome = await deps.deliver({ member: due.profileId }, [reminderMessage(due.event, due.minsUntil, deps.config.timezone, who(due.event))], due.key);
            target = due.profileId;
        }
        const row = deliveryRow(due.key, "reminder", target, outcome, mode === "channel" && channel !== undefined ? "channel" : "member");
        await store.appendDeliveryLog(row);
        if (row.status !== "sent") {
            deps.log(`oc-family-pack: reminder logged ${row.status} (${row.errorKind})`);
            await alertDeliveryFailure({ config: deps.config, deliver: deps.deliver }, store, "reminder", target, (status) => reminderAlert("Calendar reminder", status));
        }
    }
}
/** Polls every minute from now; ticks never overlap. Returns the stop function. */
export function startReminders(deps, now = Date.now) {
    return pollDelivery("reminder", deps, reminderTick, now);
}
const MODE_LINE = {
    dm: (name) => `${name} will get reminders in a direct message.`,
    channel: (name) => `${name} will be mentioned in the brief channel.`,
    off: (name) => `${name} will not get event reminders.`,
};
/** A person may change their own mode. A parent, or the operator's owner tool call, may change anyone's. */
export function maySetReminder(requester, target) {
    if (requester.from === "tool" && requester.senderIsOwner)
        return true;
    if (requester.from === "discord" && requester.member) {
        return requester.member.id === target.id || requester.member.role === "parent";
    }
    return false;
}
/**
 * The chat tool behind "remind me in the channel" / "turn my reminders off".
 * `member` is a roster member id, or "me" for the person asking on Discord.
 */
export async function setReminderMode(store, members, requester, member, mode, delivery = { summaryChannel: true }) {
    const self = requester.from === "discord" ? requester.member?.id : undefined;
    let target;
    if (member.trim().toLowerCase() === "me") {
        target = self === undefined ? undefined : members.find((entry) => entry.id === self);
    }
    else {
        const resolved = resolveMemberReference(members, member);
        if ("error" in resolved)
            return { ok: false, text: resolved.error };
        target = resolved.member;
    }
    if (!target)
        return { ok: false, text: "I can't tell who is asking. Name the person." };
    if (!maySetReminder(requester, target))
        return { ok: false, text: "Only a parent, or the person themselves, can change reminder delivery." };
    if (mode === "dm" && target.discordId === undefined) {
        return {
            ok: false,
            text: `${target.displayName} has no Discord id, so a direct message can't reach them. Add a Discord id, choose the brief channel, or turn reminders off.`,
        };
    }
    if (mode === "channel" && !delivery.summaryChannel) {
        return { ok: false, text: "No brief channel is set, so a channel mention can't go out. Set `summaryChannel` or choose a direct message or off." };
    }
    await store.appendReminderMode(target.id, mode);
    return { ok: true, text: MODE_LINE[mode](target.displayName) };
}
/** Facts the tool context carries. A direct-operator HTTP call has no Discord or voice sender. */
export function reminderRequester(members, facts) {
    if (facts.directOperator)
        return { from: "tool", senderIsOwner: facts.senderIsOwner === true };
    return requesterFromFacts(members, facts);
}
export const SET_REMINDER_MODE_TOOL = "set_reminder_mode";
export const SetReminderModeSchema = Type.Object({
    member: Type.String({ minLength: 1, maxLength: 200, description: 'A roster member id, login, display name, alias, or "me" for the person asking on Discord.' }),
    mode: Type.Union([Type.Literal("dm"), Type.Literal("channel"), Type.Literal("off")], { description: "A direct message, a mention in the brief channel, or off." }),
}, { additionalProperties: false });
/** The agent's set_reminder_mode tool. The host checks the schema; this checks who is asking. */
export function reminderTool(config, store, facts) {
    return {
        name: SET_REMINDER_MODE_TOOL,
        label: "Reminder delivery",
        description: "Change how one person gets event reminders: a direct message, a mention in the brief channel, or off. A person can change their own. A parent can change anyone's.",
        parameters: SetReminderModeSchema,
        execute: async (_toolCallId, params) => {
            const input = params;
            const member = typeof input?.member === "string" ? input.member : "";
            const mode = input?.mode === "dm" || input?.mode === "channel" || input?.mode === "off" ? input.mode : undefined;
            const members = roster(config);
            const saved = store();
            const result = mode === undefined || member.length === 0
                ? { ok: false, text: "Say who, and whether reminders are a direct message, a channel mention, or off." }
                : saved === undefined
                    ? { ok: false, text: "Family isn't ready to save that yet." }
                    : await setReminderMode(saved, members, reminderRequester(members, facts), member, mode, {
                        summaryChannel: config.summaryChannel !== undefined,
                    });
            return { content: [{ type: "text", text: result.text }], details: { status: result.ok ? "ok" : "refused" } };
        },
    };
}
