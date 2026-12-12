import { eventParticipants, hasName } from "./participants.js";
/**
 * People a school event is for, when a household rule narrows the calendar owners.
 * Absent means no rule changed the owner list. An empty list means a rule matched
 * and none of the owners are in it. The first matching rule wins.
 */
export function narrowedAudience(event, calendars, members, rules) {
    if (rules === undefined || rules.length === 0)
        return undefined;
    const keys = event.calendarKeys ?? [event.calendarKey];
    const sources = keys.flatMap((key) => {
        const calendar = calendars.get(key);
        return calendar ? [calendar] : [];
    });
    if (sources.length === 0 || sources.some((calendar) => calendar.kind !== "school"))
        return undefined;
    const ownerSet = new Set(sources.flatMap((calendar) => calendar.owners));
    const owners = members.map((member) => member.id).filter((id) => ownerSet.has(id));
    for (const rule of rules) {
        if (rule.calendar !== undefined && !keys.includes(rule.calendar))
            continue;
        if (!hasName(event.title, rule.title))
            continue;
        const audience = peopleFor(rule, owners, members);
        if (audience.length === owners.length)
            return undefined;
        return audience;
    }
    return undefined;
}
/** True when an earlier rule would match every title the later rule was written for. */
export function ruleShadows(earlier, later) {
    const overlap = earlier.calendar === undefined || earlier.calendar === later.calendar;
    return overlap && hasName(later.title, earlier.title);
}
function peopleFor(rule, owners, members) {
    if (rule.audience === "school")
        return [...owners];
    if (rule.audience === "cohort") {
        const cohort = rule.cohort ?? "";
        return owners.filter((id) => members.find((member) => member.id === id)?.cohorts?.includes(cohort));
    }
    const students = new Set(rule.students ?? []);
    return owners.filter((id) => students.has(id));
}
/** Apply school restrictions to each source before merging titles, locations or identities. */
export function inAudience(event, calendars, members, config, viewer, target) {
    if (!viewer && !target)
        return true;
    const allowed = narrowedAudience(event, calendars, members, config.audienceRules);
    return !allowed || ((!viewer || allowed.includes(viewer)) && (!target || allowed.includes(target)));
}
/** A shared copy keeps an event visible without adding the entire household to a personal appointment. */
export function eventPeople(copies, calendars, members, config, visible = copies) {
    const owners = new Set();
    const participants = new Set();
    const shared = new Set();
    let narrowed = false;
    let hasSpecificSource = false;
    let hasSharedSource = false;
    for (const copy of copies) {
        const calendar = calendars.get(copy.calendarKey);
        if (!calendar)
            continue;
        const audience = narrowedAudience(copy, calendars, members, config.audienceRules);
        const named = eventParticipants(copy, members, config.participantOverrides).ids;
        for (const id of named)
            if (!audience || audience.includes(id))
                participants.add(id);
        if (!visible.includes(copy))
            continue;
        if (calendar.kind === "shared") {
            hasSharedSource = true;
            for (const id of calendar.owners)
                shared.add(id);
        }
        else {
            hasSpecificSource = true;
            if (audience)
                narrowed = true;
            for (const id of audience ?? calendar.owners)
                owners.add(id);
        }
    }
    if (!hasSpecificSource) {
        for (const id of shared)
            owners.add(id);
    }
    else if (hasSharedSource && shared.size > 0)
        narrowed = true;
    const ids = members.map(member => member.id);
    const ownerIds = ids.filter(id => owners.has(id));
    const participantIds = ids.filter(id => participants.has(id) && !owners.has(id));
    return { ownerIds, participantIds, audienceIds: narrowed ? ownerIds : undefined };
}
