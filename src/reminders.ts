import { Type } from "typebox";
import { narrowedAudience } from "./audience.ts";
import { DEMO_CALENDARS, DEMO_MEMBERS } from "./demo.ts";
import { type DeliveryOutcome, type DeliveryTarget, type DiscordMessage } from "./discord-delivery.ts";
import { dedupEvents, memoryOf } from "./identity.ts";
import { extraParticipantIds } from "./participants.ts";
import { mergeGroup } from "./merge.ts";
import { alertDeliveryFailure } from "./briefs.ts";
import { dueReminders, reminderAlert, reminderKey, reminderMessage, type QuietHours, type ReminderEvent, type ReminderMode } from "./reminder.ts";
import { requesterFromFacts, type Requester } from "./requester.ts";
import { resolveMemberReference } from "./person.ts";
import { readEvents, type ReadEvent } from "./schedule.ts";
import type { DeliveryLogRow, FamilyStore } from "./store.ts";
import type { CalendarStateOf, Config, MemberConfig } from "./types.ts";
import { addDays, localDate } from "./week.ts";

type Deliver = (target: DeliveryTarget, messages: readonly DiscordMessage[], key: string) => Promise<DeliveryOutcome>;
type Store = Pick<FamilyStore, "appendDeliveryLog" | "appendReminderMode" | "deliveryDone" | "deliveryStreakStart" | "reminderModes">;

export type ReminderDeps = {
  config: Config;
  store: () => Store | undefined;
  deliver: Deliver;
  readCalendars?: (config: Config, span: { range: { start: string; end: string; timezone: string } }) => Promise<CalendarStateOf<ReadEvent>>;
  log: (line: string) => void;
};

const TICK_MS = 60_000;

export function leadsOf(config: Config): number[] {
  return config.reminderLeadMinutes ?? [15];
}

export function quietOf(config: Config): QuietHours {
  return config.quietHours ?? { startHour: 22, endHour: 7 };
}

function roster(config: Config): readonly MemberConfig[] {
  return config.demo ? DEMO_MEMBERS : config.members;
}

function modeOf(member: MemberConfig, stored: Readonly<Record<string, ReminderMode>>): ReminderMode {
  return stored[member.id] ?? member.reminders ?? "off";
}

/** Timed events in the window, copies merged, owners in roster order. All-day events are not reminders. */
async function reminderEvents(deps: ReminderDeps, now: number): Promise<ReminderEvent[] | undefined> {
  const { config } = deps;
  const timezone = config.timezone;
  const members = roster(config);
  const calendars = config.demo ? DEMO_CALENDARS : config.calendars;
  const start = localDate(now - 24 * 60 * 60_000, timezone);
  const end = addDays(localDate(now, timezone), 2);
  const read = await (deps.readCalendars ?? ((cfg, span) => readEvents(cfg, calendars, span)))(config, { range: { start, end, timezone } });
  if (read.status !== "ok") return undefined;
  const byKey = new Map(calendars.map((calendar) => [calendar.key, calendar]));
  const order = new Map(members.map((member, index) => [member.id, index]));
  const names = new Map(members.map((member) => [member.id, member.displayName]));
  const deduped = await dedupEvents(
    read.data.filter((event) => !event.allDay && byKey.has(event.calendarKey)),
    memoryOf(deps.store()),
  );
  return deduped.groups.map((group) => {
    const event = mergeGroup(group.copies);
    const ownerIds = [...new Set(group.copies.flatMap((copy) => byKey.get(copy.calendarKey)!.owners))]
      .filter((id) => names.has(id))
      .sort((a, b) => order.get(a)! - order.get(b)!);
    const audienceIds = narrowedAudience(event, byKey, members, config.audienceRules);
    const reminded = audienceIds === undefined ? ownerIds : ownerIds.filter((id) => audienceIds.includes(id));
    const participantIds = extraParticipantIds(group.copies, ownerIds, members, config.participantOverrides).filter((id) => names.has(id));
    const owners = [...reminded, ...participantIds].map((id) => ({ profileId: id, displayName: names.get(id)! }));
    const updated = group.copies.map((copy) => copy.google?.updated).filter((value): value is string => value !== undefined).sort().at(-1) ?? "";
    const legacyIds = group.legacyIds.filter((id) => id !== event.id);
    return {
      id: event.id,
      title: event.title,
      start: event.start,
      end: event.end,
      updated,
      owners,
      ...(legacyIds.length > 0 ? { legacyIds } : {}),
      ...(event.location === undefined ? {} : { location: event.location }),
    };
  });
}

function rowOf(key: string, target: string, outcome: DeliveryOutcome, targetKind: "member" | "channel"): DeliveryLogRow {
  const base = { deliveryKey: key, kind: "reminder" as const, target, targetKind };
  switch (outcome.status) {
    case "sent":
      return { ...base, status: "sent", receiptJson: JSON.stringify(outcome.receipt) };
    case "partial":
      return { ...base, status: "partial", errorKind: outcome.errorKind, errorDetail: outcome.detail, receiptJson: JSON.stringify(outcome.receipt) };
    case "claimed":
      return { ...base, status: "unknown", errorKind: "other", errorDetail: "host already holds this delivery key (claimed)" };
    default:
      return { ...base, status: outcome.status, errorKind: outcome.errorKind, errorDetail: outcome.detail };
  }
}

/** One poll: each due reminder is sent once to each owner, by that person's mode. */
export async function reminderTick(deps: ReminderDeps, now: number): Promise<void> {
  const store = deps.store();
  if (!store) return;
  const leads = leadsOf(deps.config);
  if (leads.length === 0) return;
  const events = await reminderEvents(deps, now);
  if (!events) {
    deps.log("oc-family-pack: reminders wait: the calendar read failed");
    return;
  }
  const stored = await store.reminderModes();
  const members = new Map(roster(deps.config).map((member) => [member.id, member]));
  const who = (event: ReminderEvent) => event.owners.map((owner) => owner.displayName);
  for (const due of dueReminders(events, now, deps.config.timezone, leads, quietOf(deps.config))) {
    const member = members.get(due.profileId);
    const mode = member ? modeOf(member, stored) : "off";
    if (mode === "off") continue;
    // No Discord id means no DM. Channel mode still works as a plain-text
    // mention in the summary channel; a repeated no-channel row is only for
    // an explicit dm request with nowhere to send it.
    if (member?.discordId === undefined && mode === "dm") continue;
    const prior = (due.event.legacyIds ?? []).map((id) => reminderKey(id, due.leadMinutes, due.event.updated, due.profileId));
    if (await store.deliveryDone(due.key) || (await Promise.all(prior.map((key) => store.deliveryDone(key)))).some(Boolean)) continue;
    const channel = deps.config.summaryChannel;
    let outcome: DeliveryOutcome;
    let target: string;
    if (mode === "channel" && channel === undefined) {
      outcome = { status: "failed", errorKind: "no-channel", detail: "no summary channel in config" };
      target = due.profileId;
    } else if (mode === "channel" && channel !== undefined) {
      const discordId = member?.discordId;
      const mention = discordId ? `<@${discordId}>` : due.displayName;
      outcome = await deps.deliver({ channel }, [reminderMessage(due.event, due.minsUntil, deps.config.timezone, who(due.event), mention)], due.key);
      target = channel;
    } else {
      outcome = await deps.deliver({ member: due.profileId }, [reminderMessage(due.event, due.minsUntil, deps.config.timezone, who(due.event))], due.key);
      target = due.profileId;
    }
    const row = rowOf(due.key, target, outcome, mode === "channel" && channel !== undefined ? "channel" : "member");
    await store.appendDeliveryLog(row);
    if (row.status !== "sent") {
      deps.log(`oc-family-pack: reminder logged ${row.status} (${row.errorKind})`);
      await alertDeliveryFailure({ config: deps.config, deliver: deps.deliver }, store, "reminder", target, (status) => reminderAlert(due.event.title, status));
    }
  }
}

/** Polls every minute from now; ticks never overlap. Returns the stop function. */
export function startReminders(deps: ReminderDeps, now: () => number = Date.now): () => void {
  if (deps.config.demo) return () => {};
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await reminderTick(deps, now());
    } catch (error) {
      deps.log(`oc-family-pack: reminder tick failed: ${error instanceof Error ? error.name : "error"}`);
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), TICK_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

const MODE_LINE: Record<ReminderMode, (name: string) => string> = {
  dm: (name) => `${name} will get reminders in a direct message.`,
  channel: (name) => `${name} will be mentioned in the brief channel.`,
  off: (name) => `${name} will not get event reminders.`,
};

/** A person may change their own mode. A parent, or the operator's owner tool call, may change anyone's. */
export function maySetReminder(requester: Requester, target: MemberConfig): boolean {
  if (requester.from === "tool" && requester.senderIsOwner) return true;
  if (requester.from === "discord" && requester.member) {
    return requester.member.id === target.id || requester.member.role === "parent";
  }
  return false;
}

export type ModeResult = { ok: true; text: string } | { ok: false; text: string };

/**
 * The chat tool behind "remind me in the channel" / "turn my reminders off".
 * `member` is a roster member id, or "me" for the person asking on Discord.
 */
export async function setReminderMode(
  store: Store,
  members: readonly MemberConfig[],
  requester: Requester,
  member: string,
  mode: ReminderMode,
  delivery: { summaryChannel: boolean } = { summaryChannel: true },
): Promise<ModeResult> {
  const self = requester.from === "discord" ? requester.member?.id : undefined;
  let target: MemberConfig | undefined;
  if (member.trim().toLowerCase() === "me") {
    target = self === undefined ? undefined : members.find((entry) => entry.id === self);
  } else {
    const resolved = resolveMemberReference(members, member);
    if ("error" in resolved) return { ok: false, text: resolved.error };
    target = resolved.member;
  }
  if (!target) return { ok: false, text: "I can't tell who is asking. Name the person." };
  if (!maySetReminder(requester, target)) return { ok: false, text: "Only a parent, or the person themselves, can change reminder delivery." };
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
export function reminderRequester(
  members: readonly MemberConfig[],
  facts: { channel?: string | undefined; sessionKey?: string | undefined; senderId?: string | undefined; senderIsOwner?: boolean | undefined; directOperator?: boolean },
): Requester {
  if (facts.directOperator) return { from: "tool", senderIsOwner: facts.senderIsOwner === true };
  return requesterFromFacts(members, facts);
}

export const SET_REMINDER_MODE_TOOL = "set_reminder_mode";

export const SetReminderModeSchema = Type.Object(
  {
    member: Type.String({ minLength: 1, maxLength: 200, description: 'A roster member id, login, display name, alias, or "me" for the person asking on Discord.' }),
    mode: Type.Union([Type.Literal("dm"), Type.Literal("channel"), Type.Literal("off")], { description: "A direct message, a mention in the brief channel, or off." }),
  },
  { additionalProperties: false },
);

type ToolFacts = { channel?: string | undefined; sessionKey?: string | undefined; senderId?: string | undefined; senderIsOwner?: boolean | undefined; directOperator?: boolean };

/** The agent's set_reminder_mode tool. The host checks the schema; this checks who is asking. */
export function reminderTool(config: Config, store: () => Store | undefined, facts: ToolFacts) {
  const members = roster(config);
  return {
    name: SET_REMINDER_MODE_TOOL,
    label: "Reminder delivery",
    description: "Change how one person gets event reminders: a direct message, a mention in the brief channel, or off. A person can change their own. A parent can change anyone's.",
    parameters: SetReminderModeSchema,
    execute: async (_toolCallId: string, params: unknown) => {
      const input = params as { member?: unknown; mode?: unknown };
      const member = typeof input?.member === "string" ? input.member : "";
      const mode = input?.mode === "dm" || input?.mode === "channel" || input?.mode === "off" ? input.mode : undefined;
      const saved = store();
      const result =
        mode === undefined || member.length === 0
          ? { ok: false as const, text: "Say who, and whether reminders are a direct message, a channel mention, or off." }
          : saved === undefined
            ? { ok: false as const, text: "Family isn't ready to save that yet." }
            : await setReminderMode(saved, members, reminderRequester(members, facts), member, mode, {
                summaryChannel: config.summaryChannel !== undefined,
              });
      return { content: [{ type: "text" as const, text: result.text }], details: { status: result.ok ? "ok" : "refused" } };
    },
  };
}
