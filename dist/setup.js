// Guided setup: what the Family page still needs, and the one next step.
// Pure: reads the host config it is given and prints a config patch. Nothing
// here writes config, stores a password, or calls the Gateway.
import { detectAccess, outsideSignIn, people, PROFILE_STEP, ROLES } from "./access.js";
import { ConfigError, DISCORD_ID, MemberError, memberEmail, parseConfig, readMemberIdentity, slugOf } from "./config.js";
import { AMBIGUOUS_REFERENCE, MATERIALIZE_INTRO, matchMemberIndexes, planMaterialize } from "./directory.js";
import { WEATHER_SETUP_HINT } from "./weather-ec.js";
const CONFIG_PATH = "plugins.entries.oc-family-pack.config";
const CLOCK = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const CHANNEL_KEY = /^[a-z0-9][a-z0-9-]{0,39}$/;
const DISCORD_HELP = "Optional. In Discord, turn on Developer Mode, then right-click the person and pick Copy User ID.";
const BAD_DISCORD = "Give each Discord ID as `--discord NAME=ID`. The ID is the number Copy User ID gives you, 17 to 20 digits long.";
const BAD_EMAIL = "Give each email as `--email NAME=address`.";
const LINK_INTRO = "Then link each Discord ID to that person's profile, so the Gateway knows who's talking in Discord:";
export const PATCH_INTRO = "Check it first with `openclaw config patch --stdin --dry-run`, then run it again without `--dry-run` to apply it.";
function record(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}
/** The plugin's own config inside the host config, exactly as written. */
export function familyConfig(host) {
    return record(record(record(record(record(host).plugins).entries)["oc-family-pack"]).config);
}
/** Discord is the only delivery path. Email and phone are stored and do not make someone reachable. */
export const NO_CHANNEL = (name) => `${name} has no Discord account, so this version can't send them reminders or briefs. Email and phone stay on the contact card and are not notification routes.`;
/** Reminders are opt-in, so a morning brief time with no opted-in parent delivers nothing. */
export const QUIET_MORNING = "A morning brief time is set, but no parent with a Discord ID has `reminders` set to `dm` or `channel`, so the daily brief stays quiet. Set it on each parent who should get it, on the People page or in the plugin config.";
/** The member's Control UI login, if it has one. `login` and `profileId` are the same field. */
function loginOf(member) {
    const entry = record(member);
    for (const value of [entry.profileId, entry.login]) {
        if (typeof value === "string" && value.trim() !== "")
            return value.trim().toLowerCase();
    }
    return undefined;
}
/** The name setup knows a member by: its id, its login, or its name. */
function nameOf(member) {
    const entry = record(member);
    for (const value of [entry.name, entry.displayName, entry.id, entry.profileId])
        if (typeof value === "string" && value.trim() !== "")
            return value.trim();
    return "";
}
/** Members whose id is derived from a login or name; a rename would move it. */
function derivedIds(host) {
    const members = familyConfig(host).members;
    return (Array.isArray(members) ? members : [])
        .filter((member) => {
        const id = record(member).id;
        return typeof id !== "string" || id.trim() === "";
    })
        .map((member) => `${nameOf(member)} has no explicit member id. Run \`openclaw family setup --materialize-ids\` and apply its patch before changing a name or login.`);
}
/** Members with no Discord id. An email or a phone does not count as a way to reach them. */
function unreachable(host) {
    const members = familyConfig(host).members;
    return (Array.isArray(members) ? members : [])
        .filter((member) => record(member).discordId === undefined)
        .map((member) => NO_CHANNEL(nameOf(member)));
}
/** True when the config asks for a morning brief that no reachable parent is opted in to receive. */
function quietMorningBrief(host) {
    const config = familyConfig(host);
    const time = config.morningTime;
    if (typeof time !== "string" || time.trim() === "")
        return [];
    const members = Array.isArray(config.members) ? config.members : [];
    // A parent with no Discord id already gets the NO_CHANNEL warning; this one is for opted-out delivery.
    const parents = members.filter((member) => rosterRole(member) === "parent" && record(member).discordId !== undefined);
    if (parents.length === 0)
        return [];
    const reached = parents.some((member) => {
        const mode = record(member).reminders;
        return mode === "dm" || mode === "channel";
    });
    return reached ? [] : [QUIET_MORNING];
}
/** The key setup matches a member by: the login, else the id, else the slug of the name, as parseConfig derives it. */
function profileId(member) {
    const entry = record(member);
    for (const value of [entry.profileId, entry.login, entry.id]) {
        if (typeof value === "string" && value.trim() !== "")
            return value.trim().toLowerCase();
    }
    return slugOf(nameOf(member));
}
/** An email login becomes a local-part id and a plain display name, never the address. */
function memberParts(name) {
    const local = name.includes("@") ? name.slice(0, name.indexOf("@")) : name;
    const id = slugOf(local) || slugOf(name) || local;
    return { id, displayName: local[0]?.toUpperCase() + local.slice(1) };
}
/** A token that can be used in a later setup command without printing an email. */
function referenceOf(member) {
    const entry = record(member);
    if (typeof entry.id === "string" && entry.id.trim() !== "")
        return entry.id.trim().toLowerCase();
    try {
        return readMemberIdentity(entry, "members").id;
    }
    catch {
        return profileId(member);
    }
}
function named(names) {
    return names.length === 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
function accessStep(host) {
    const gateway = record(host).gateway;
    const done = !outsideSignIn(gateway) && detectAccess(gateway).missing.length === 0;
    return { name: "Access mode", done, next: "`openclaw family access`" };
}
const ADD_PARENT = "Add at least one parent with `--parent NAME`.";
/** The role a scope list grants. Parent wins, then kid; anything else is a guest. */
function roleFromScopes(scopes) {
    const given = Array.isArray(scopes) ? scopes.map(String) : [];
    if (given.includes("operator.write") || given.includes("operator.admin"))
        return "parent";
    if (given.includes("operator.sessions.write"))
        return "kid";
    return "guest";
}
/** The role `access` gave someone, read back from their `identityScopes`. */
function grantedRole(gateway, user) {
    return roleFromScopes(record(record(record(gateway).auth).identityScopes)[user]);
}
function rosterRole(member) {
    const role = record(member).role;
    return typeof role === "string" && ROLES.includes(role) ? role : "guest";
}
/**
 * `access lan` replaces the whole `allowUsers` list, so the command names every
 * member and everyone already allowed. Nobody gets dropped by re-running it.
 */
function accessCommand(gateway, members, allowed) {
    const roster = new Map(members.flatMap((member) => { const login = loginOf(member); return login ? [[login, rosterRole(member)]] : []; }));
    for (const user of allowed)
        if (!roster.has(user))
            roster.set(user, grantedRole(gateway, user));
    const flags = [...roster].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([user, role]) => `--${role} ${user}`);
    return `openclaw family access lan ${flags.join(" ")}`;
}
function membersStep(host, members) {
    const name = "Members";
    if (!members.some((member) => rosterRole(member) === "parent"))
        return { name, done: false, next: ADD_PARENT };
    const gateway = record(host).gateway;
    if (detectAccess(gateway).mode === "lan") {
        if (!members.some((member) => {
            const nativeId = record(member).gatewayProfileId;
            return rosterRole(member) === "parent" && (loginOf(member) !== undefined || (typeof nativeId === "string" && nativeId.trim() !== ""));
        })) {
            return { name, done: false, next: "Configure a proxy login or connect an OpenClaw profile for at least one parent." };
        }
        const list = record(record(record(gateway).auth).trustedProxy).allowUsers;
        const allowed = Array.isArray(list) ? list.map((user) => String(user).toLowerCase()) : [];
        const locked = members.flatMap((member) => loginOf(member) ?? []).filter((id) => !allowed.includes(id));
        if (locked.length > 0) {
            const who = named(locked);
            return {
                name,
                done: false,
                next: `${who} ${locked.length === 1 ? "isn't" : "aren't"} in \`allowUsers\` yet, so they can't sign in. Run \`openclaw family access lan\` again with everyone in the family, so the new list includes ${who}.\n\`${accessCommand(gateway, members, allowed)}\``,
            };
        }
        const scopes = record(record(record(gateway).auth).identityScopes);
        const mismatched = members.flatMap((member) => {
            const login = loginOf(member);
            if (login === undefined)
                return [];
            const actual = Array.isArray(scopes[login]) ? scopes[login] : [];
            return roleFromScopes(actual) === rosterRole(member)
                ? []
                : [{ label: `${nameOf(member)} (${rosterRole(member)})`, pair: `${login}=${rosterRole(member)}` }];
        });
        if (mismatched.length > 0) {
            const who = named(mismatched.map((entry) => entry.label));
            const pairs = mismatched.map((entry) => entry.pair).join(" ");
            return {
                name,
                done: false,
                next: `The Gateway scopes for ${who} don't match the roster role. Run \`openclaw family access role ${pairs}\` to update \`identityScopes\`, \`users.setRole\`, and \`members[].role\` together, or re-run the access command to set \`identityScopes\` and then run the printed \`users.setRole\` command.\n\`${accessCommand(gateway, members, allowed)}\``,
            };
        }
    }
    return { name, done: true, next: "" };
}
function clockDone(value) {
    return typeof value === "string" && CLOCK.test(value.trim());
}
function httpFeed(value) {
    if (typeof value !== "string" || value.trim() === "")
        return false;
    try {
        const protocol = new URL(value).protocol;
        return protocol === "https:" || protocol === "http:";
    }
    catch {
        return false;
    }
}
/** Family channel keys whose values are Discord channel ids. */
function familyChannels(config) {
    const out = {};
    for (const [key, id] of Object.entries(record(config.channels))) {
        if (!CHANNEL_KEY.test(key) || typeof id !== "string" || !DISCORD_ID.test(id.trim()))
            continue;
        out[key] = id.trim();
    }
    return out;
}
function alertsDone(config) {
    const key = config.summaryChannel;
    if (typeof key !== "string" || !CHANNEL_KEY.test(key))
        return false;
    return familyChannels(config)[key] !== undefined;
}
/** Discord channel ids OpenClaw already allows the bot to see. The key is the id. */
function discordChannelIds(host) {
    const discord = record(record(record(host).channels).discord);
    if (discord.enabled === false)
        return [];
    const ids = [];
    for (const guild of Object.values(record(discord.guilds))) {
        for (const [id, body] of Object.entries(record(record(guild).channels))) {
            if (!DISCORD_ID.test(id) || record(body).enabled === false)
                continue;
            ids.push(id);
        }
    }
    return ids;
}
function alertKey(config) {
    const taken = new Set();
    const members = Array.isArray(config.members) ? config.members : [];
    for (const member of members) {
        const id = record(member).id;
        if (typeof id === "string" && id.trim() !== "")
            taken.add(id.trim().toLowerCase());
    }
    for (const key of ["family", "briefs", "alerts"])
        if (!taken.has(key))
            return key;
    return "household";
}
function alertsNext(host, config) {
    const intro = "Briefs and reminders post to one Discord channel. This plugin does not add a bot token. This version uses the Discord service OpenClaw already runs.";
    const existing = familyChannels(config);
    const keys = Object.keys(existing);
    if (keys.length === 1) {
        const key = keys[0] ?? "family";
        return `${intro}\n\`channels\` already has \`${key}\`. Point alerts at that channel:\n\`openclaw config set ${CONFIG_PATH}.summaryChannel ${key}\``;
    }
    if (keys.length > 1) {
        return `${intro}\nPick one key already in \`channels\` (${keys.join(", ")}):\n\`openclaw config set ${CONFIG_PATH}.summaryChannel KEY\``;
    }
    const key = alertKey(config);
    const ids = discordChannelIds(host);
    if (ids.length === 1) {
        const id = ids[0] ?? "";
        return `${intro}\nOpenClaw already has one Discord channel. Reuse it as \`${key}\`:\n\`openclaw config set ${CONFIG_PATH}.channels '{"${key}":"${id}"}' --strict-json\`\n\`openclaw config set ${CONFIG_PATH}.summaryChannel ${key}\``;
    }
    if (ids.length > 1) {
        return `${intro}\nOpenClaw has more than one Discord channel. Pick one id and set it as \`${key}\`:\n${ids.map((id) => `- \`${id}\``).join("\n")}\n\`openclaw config set ${CONFIG_PATH}.channels '{"${key}":"CHANNEL_ID"}' --strict-json\`\n\`openclaw config set ${CONFIG_PATH}.summaryChannel ${key}\``;
    }
    return `${intro}\nNo Discord channel is configured on the Gateway yet. After you add one, set \`channels.${key}\` to its id and \`summaryChannel\` to \`${key}\`.\n\`openclaw config set ${CONFIG_PATH}.channels '{"${key}":"CHANNEL_ID"}' --strict-json\`\n\`openclaw config set ${CONFIG_PATH}.summaryChannel ${key}\``;
}
function clockNext(field, detail, example) {
    return `${detail}\nLeave it unset to keep this brief off.\n\`openclaw config set ${CONFIG_PATH}.${field} ${example}\``;
}
function garbageNext() {
    return `Optional city collection calendar. \`garbage_schedule\` and the daily brief's garbage line use it. The rest of the plugin works without it.\nUse an http or https \`.ics\` link. For a \`webcal://\` link, use \`https://\` instead.\n\`openclaw config set ${CONFIG_PATH}.garbageIcsUrl 'https://example.com/collection.ics'\``;
}
function optionalPiece(name, done, next) {
    return { name, done, next, optional: true };
}
function systemAgentId(agents, ids) {
    const raw = record(record(agents.defaults).systemAgent).agentId;
    const id = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    return id !== "" && ids.includes(id) ? id : undefined;
}
function withDefault(ids, legacy, agents) {
    const defaultId = systemAgentId(agents, ids) ?? legacy;
    return { ids, ...(defaultId !== undefined ? { defaultId } : {}) };
}
/** Configured agent IDs on the Gateway. The default is the system agent, then one legacy `default: true`, then a sole agent. */
export function hostAgents(host) {
    const agents = record(record(host).agents);
    const explicit = agents.ownership === "explicit";
    if (Object.hasOwn(agents, "entries") && agents.entries !== undefined) {
        const entries = record(agents.entries);
        const ids = [];
        const defaults = [];
        for (const [rawId, rawEntry] of Object.entries(entries)) {
            const id = rawId.trim().toLowerCase();
            if (id === "")
                continue;
            if (!ids.includes(id))
                ids.push(id);
            if (!explicit && record(rawEntry).default === true)
                defaults.push(id);
        }
        const legacy = defaults.length === 1 ? defaults[0] : ids.length === 1 ? ids[0] : undefined;
        return withDefault(ids, legacy, agents);
    }
    if (Object.hasOwn(agents, "list") && Array.isArray(agents.list)) {
        const ids = [];
        const defaults = [];
        for (const rawEntry of agents.list) {
            const entry = record(rawEntry);
            const id = typeof entry.id === "string" ? entry.id.trim().toLowerCase() : "";
            if (id === "")
                continue;
            if (!ids.includes(id))
                ids.push(id);
            if (!explicit && entry.default === true)
                defaults.push(id);
        }
        const legacy = defaults.length === 1 ? defaults[0] : ids.length === 1 ? ids[0] : undefined;
        return withDefault(ids, legacy, agents);
    }
    return { ids: ["main"], defaultId: "main" };
}
function agentStep(host, config) {
    const agents = hostAgents(host);
    const configured = typeof config.agentId === "string" && config.agentId.trim() !== "" ? config.agentId.trim().toLowerCase() : undefined;
    if (agents.ids.length <= 1 && configured === undefined)
        return [];
    const bound = boundDiscordAgent(host, agents.ids);
    const chosen = configured !== undefined ? agents.ids.includes(configured) : (bound ?? agents.defaultId) !== undefined;
    const suggestion = agents.defaultId ?? (agents.ids.includes("main") ? "main" : (agents.ids[0] ?? "main"));
    const detail = configured !== undefined && !agents.ids.includes(configured)
        ? `\`agentId\` is set to \`${configured}\`, which is not one of the configured agents (${agents.ids.join(", ")}).`
        : `OpenClaw has more than one agent (${agents.ids.join(", ")}). Pick the household agent for briefs and kid/guest chat:`;
    return [
        {
            name: "Agent",
            done: chosen,
            next: `${detail}\n\`openclaw config set ${CONFIG_PATH}.agentId ${suggestion}\``,
        },
    ];
}
export function setupSteps(host, gog, hostZone) {
    const config = familyConfig(host);
    const location = record(config.location);
    const members = Array.isArray(config.members) ? config.members : [];
    const calendars = Array.isArray(config.calendars) ? config.calendars : [];
    const seeing = new Set(members.filter((member) => rosterRole(member) !== "guest").map(referenceOf));
    return [
        accessStep(host),
        {
            name: "Timezone",
            // Set in the config, not filled in from this machine's zone at load.
            done: typeof config.timezone === "string" && config.timezone.length > 0,
            next: `Set \`timezone\`, like \`America/Halifax\`. Until then the week uses this machine's time zone.\n\`openclaw config set ${CONFIG_PATH}.timezone ${hostZone}\``,
        },
        {
            name: "Location",
            done: typeof location.lat === "number" && typeof location.lon === "number",
            next: `${WEATHER_SETUP_HINT}\n\`openclaw config set ${CONFIG_PATH}.location '{"lat":LAT,"lon":LON}' --strict-json\`\nReplace LAT and LON with your home's latitude and longitude, like \`44.65\` and \`-63.57\`.`,
        },
        membersStep(host, members),
        {
            name: "Calendars",
            done: gog.status === "ready" &&
                calendars.length > 0 &&
                calendars.every((calendar) => {
                    const entry = record(calendar);
                    if (entry.kind === "shared")
                        return true;
                    const owners = Array.isArray(entry.owners) ? entry.owners.map((owner) => String(owner).toLowerCase()) : [];
                    return owners.some((owner) => seeing.has(owner));
                }),
            next: (() => {
                const missing = calendars.flatMap((calendar) => {
                    const entry = record(calendar);
                    const owners = Array.isArray(entry.owners) ? entry.owners.map((owner) => String(owner).toLowerCase()) : [];
                    return (entry.kind === "personal" || entry.kind === "school") && !owners.some((owner) => seeing.has(owner))
                        ? [String(entry.label ?? entry.id ?? "a calendar")]
                        : [];
                });
                return missing.length > 0
                    ? `Give ${named(missing)} an owner who is a parent or kid, not a guest, so the right person can see it.`
                    : "`openclaw family gog`";
            })(),
        },
        ...agentStep(host, config),
        optionalPiece("Alerts", alertsDone(config), alertsNext(host, config)),
        optionalPiece("Morning brief", clockDone(config.morningTime), clockNext("morningTime", "Weekday morning direct message to parents who set `reminders` to `dm` or `channel`. It stays quiet while every parent is `off`.", "07:00")),
        optionalPiece("After-school brief", clockDone(config.afterSchoolTime), clockNext("afterSchoolTime", "Weekday after-school post to the summary channel. It stays quiet until `summaryChannel` is set.", "15:30")),
        optionalPiece("Weekend preview", clockDone(config.weekendPreviewTime), clockNext("weekendPreviewTime", "Weekend preview posted to the summary channel. It runs on Friday unless you set `weekendPreviewWeekday` (`0` is Sunday and `6` is Saturday).", "16:00")),
        optionalPiece("Garbage calendar", httpFeed(config.garbageIcsUrl), garbageNext()),
    ];
}
/** `NAME=ID` pairs from `--discord`, checked before anything is printed. */
function discordIds(pairs) {
    const ids = new Map();
    for (const pair of pairs) {
        const at = pair.indexOf("=");
        const name = pair.slice(0, at).toLowerCase();
        const id = pair.slice(at + 1);
        if (at < 1 || !DISCORD_ID.test(id))
            return { error: BAD_DISCORD };
        if (ids.has(name))
            return { error: `\`${name}\` has more than one Discord ID. Give each person one.` };
        ids.set(name, id);
    }
    return { ids };
}
/** `NAME=address` pairs from `--email`. A bad address is not repeated. */
function emailsOf(pairs) {
    const emails = new Map();
    for (const pair of pairs) {
        const at = pair.indexOf("=");
        const name = pair.slice(0, at).toLowerCase();
        const raw = pair.slice(at + 1);
        if (at < 1 || name === "" || raw.trim() === "")
            return { error: BAD_EMAIL };
        if (emails.has(name))
            return { error: `\`${name}\` has more than one email. Give each person one.` };
        try {
            emails.set(name, memberEmail(raw, name));
        }
        catch (error) {
            if (error instanceof MemberError)
                return { error: error.message };
            throw error;
        }
    }
    return { emails };
}
/**
 * New members go after the existing ones, which are copied exactly as written:
 * `config patch` replaces whole arrays, so leaving one out would delete it.
 * A Discord ID changes only that person's `discordId`. An email changes only that person's `email`.
 * The patch copies every stored field, including an email, because leaving one out would delete it.
 */
function locate(members, token) {
    const hits = matchMemberIndexes(members, token);
    if (hits.length > 1)
        return { error: AMBIGUOUS_REFERENCE(token) };
    const index = hits[0];
    return index === undefined ? undefined : { index };
}
function membersPatch(existing, list, ids, emails, calendars, channels) {
    const skipped = [];
    const added = [];
    for (const person of list) {
        const found = locate(existing, person.name);
        if (found && "error" in found)
            return { skipped, error: found.error };
        if (found) {
            skipped.push(`${person.name} is already set up, so that entry was left as it is.`);
            continue;
        }
        const parts = memberParts(person.name);
        added.push({
            id: parts.id,
            profileId: person.name,
            displayName: parts.displayName,
            role: person.role,
            ...(ids.has(person.name) ? { discordId: ids.get(person.name) } : {}),
            ...(emails.has(person.name) ? { email: emails.get(person.name) } : {}),
        });
    }
    const working = [...existing, ...added];
    let changed = added.length;
    const apply = (token, write) => {
        const found = locate(working, token);
        if (found === undefined)
            return { error: `\`${token}\` isn't in the family yet. Add them with \`--parent\`, \`--kid\` or \`--guest\` in the same command.` };
        if ("error" in found)
            return found;
        const current = record(working[found.index]);
        const next = { ...current };
        let local = false;
        // Editing a legacy member must freeze the id it already uses; otherwise a
        // later name or login change moves calendar owners and reminder history.
        if (typeof next.id !== "string" || next.id.trim() === "") {
            try {
                next.id = readMemberIdentity(next, "members").id;
                local = true;
            }
            catch (error) {
                return { error: error instanceof Error ? error.message : String(error) };
            }
        }
        if (write(next))
            local = true;
        if (!local)
            return undefined;
        changed += 1;
        working[found.index] = next;
        return undefined;
    };
    for (const [token, discordId] of ids) {
        const result = apply(token, (next) => {
            if (next.discordId === discordId)
                return false;
            next.discordId = discordId;
            return true;
        });
        if (result?.error)
            return { skipped, error: result.error };
    }
    for (const [token, email] of emails) {
        const result = apply(token, (next) => {
            if (next.email === email)
                return false;
            next.email = email;
            return true;
        });
        if (result?.error)
            return { skipped, error: result.error };
    }
    // parseConfig refuses a shared id, so catch it here instead of in the patch.
    const owners = new Map();
    for (const member of working) {
        const id = record(member).discordId;
        if (typeof id !== "string")
            continue;
        const owner = owners.get(id);
        if (owner)
            return { skipped, error: `${owner} and ${profileId(member)} have the same Discord ID. Each person needs their own.` };
        owners.set(id, profileId(member));
    }
    try {
        parseConfig({ members: working, calendars, channels });
    }
    catch (error) {
        return { skipped, error: error instanceof Error ? error.message : String(error) };
    }
    if (changed === 0)
        return { skipped };
    return { skipped, members: working };
}
function discordConfig(host) {
    return record(record(record(host).channels).discord);
}
function configuredDiscordAccount(host) {
    const configured = familyConfig(host).discordAccount;
    return typeof configured === "string" && configured.trim() !== "" ? configured.trim() : undefined;
}
/** Use the configured account or the only possible account; never guess among several bots. */
function discordAccount(host) {
    const configured = configuredDiscordAccount(host);
    if (configured !== undefined)
        return configured;
    const accounts = Object.keys(record(discordConfig(host).accounts));
    return accounts.length <= 1 ? (accounts[0] ?? "default") : undefined;
}
/** `users.linkChannelIdentity` params for one person. The smoke sends exactly these. */
export function discordLink(profile, accountId, senderId) {
    return { profileId: profile, identity: { channelId: "discord", accountId, senderId } };
}
/** Only infer the agent for a selected bot with a clear, account-wide route. */
function boundDiscordAgent(host, ids) {
    const account = configuredDiscordAccount(host);
    if (account === undefined)
        return undefined;
    const bindings = record(host).bindings;
    const agents = new Set();
    let accountWide = false;
    for (const rawBinding of Array.isArray(bindings) ? bindings : []) {
        const { agentId, match: rawMatch, type } = record(rawBinding);
        const match = record(rawMatch);
        if ((type !== undefined && type !== "route") || match.channel !== "discord" || typeof agentId !== "string")
            continue;
        const bindingAccount = match.accountId ?? "default";
        if (bindingAccount !== account && bindingAccount !== "*")
            continue;
        const specific = Object.keys(match).some((key) => key !== "channel" && key !== "accountId");
        // Wildcard account-wide routes are fallbacks; wildcard room routes can
        // still win over an account-wide binding.
        if (bindingAccount === "*" && !specific)
            continue;
        if (!specific)
            accountWide = true;
        agents.add(agentId);
    }
    const [agent] = agents;
    return accountWide && agents.size === 1 && agent !== undefined && ids.includes(agent) ? agent : undefined;
}
function activePluginForwarding(host) {
    const plugin = record(record(record(host).approvals).plugin);
    return plugin.enabled === true && (plugin.mode === "targets" || plugin.mode === "both") ? plugin : undefined;
}
function approvalsApplied(host, expected, agentId) {
    const plugin = activePluginForwarding(host);
    if (plugin === undefined)
        return false;
    if (agentId !== undefined) {
        const agents = plugin.agentFilter;
        if (!Array.isArray(agents) || agents.length !== 1 || agents[0] !== agentId)
            return false;
    }
    // A target without accountId follows the host's default. Only accept that
    // legacy shape where no named account can be selected as the default.
    const implicitDefault = Object.keys(record(discordConfig(host).accounts)).length === 0;
    const actual = Array.isArray(plugin.targets) ? plugin.targets.map(record) : [];
    return expected.every(({ channel, to, accountId }) => actual.some((entry) => typeof entry.channel === "string" && entry.channel.toLowerCase() === channel && entry.to === to &&
        (entry.accountId === accountId || (entry.accountId === undefined && accountId === "default" && implicitDefault))));
}
function discordUserId(value) {
    if (typeof value !== "string" && typeof value !== "number")
        return undefined;
    const target = String(value).trim().replace(/^discord:/i, "").replace(/^user:/i, "");
    const id = target.replace(/^<@!?(\d+)>$/, "$1");
    return DISCORD_ID.test(id) ? id : undefined;
}
/** Native Discord approval routing can use this list instead of the plugin targets. */
function nativeApproverWarnings(host, members, parents, account) {
    const discord = discordConfig(host);
    if (discord.enabled === false)
        return [];
    const accounts = record(discord.accounts);
    const selected = account === undefined ? undefined : record(accounts[account]);
    const householdPath = selected === undefined || selected.enabled === false
        ? undefined
        : selected.execApprovals === undefined
            ? "channels.discord"
            : `channels.discord.accounts.${account}`;
    const nonParents = new Set(members.flatMap((member) => {
        const id = record(member).discordId;
        return rosterRole(member) !== "parent" && typeof id === "string" ? [id] : [];
    }));
    const configs = [
        ["channels.discord", discord],
        ...Object.entries(accounts).map(([id, config]) => [`channels.discord.accounts.${id}`, record(config)]),
    ];
    return configs.flatMap(([path, config]) => {
        const { enabled, approvers } = record(config.execApprovals);
        if (config.enabled === false || enabled === false || !Array.isArray(approvers))
            return [];
        const listed = approvers.map(discordUserId).filter((id) => id !== undefined);
        if (listed.some((id) => nonParents.has(id))) {
            return [`Warning: \`${path}.execApprovals.approvers\` lists a Family Pack kid or guest. Use parent-only native approvers on accounts that handle family approvals.`];
        }
        if (path === householdPath && listed.some((id) => !parents.has(id))) {
            return [`Warning: \`${path}.execApprovals.approvers\` includes someone not on the current parent roster. Review the household bot's native approvers.`];
        }
        return [];
    });
}
function approvalPlan(host, members, agentOverride) {
    if (detectAccess(record(host).gateway).mode !== "lan")
        return { lines: [] };
    const account = discordAccount(host);
    const parents = new Set(members.flatMap((member) => {
        const id = record(member).discordId;
        return rosterRole(member) === "parent" && typeof id === "string" ? [id] : [];
    }));
    const warnings = nativeApproverWarnings(host, members, parents, account);
    const existingTargets = activePluginForwarding(host)?.targets;
    if (parents.size > 0 && Array.isArray(existingTargets) && existingTargets.some((target) => {
        const { channel, to } = record(target);
        const id = discordUserId(to);
        return typeof channel === "string" && channel.toLowerCase() === "discord" && (id === undefined || !parents.has(id));
    })) {
        warnings.push("Warning: `approvals.plugin.targets` includes a Discord destination outside the current parent roster. Review it; keep any routes that are intended for other uses.");
    }
    const lines = warnings.length > 0 ? ["", ...warnings] : [];
    if (parents.size === 0)
        return { lines };
    const section = [...lines, "", "Gateway plugin approvals:"];
    if (account === undefined) {
        const next = `Set \`${CONFIG_PATH}.discordAccount\` to the Discord account the family uses, then rerun setup.`;
        return { lines: [...section, "More than one Discord account is configured. Setup won't guess where to send approvals."], next };
    }
    const { ids } = hostAgents(host);
    const configured = familyConfig(host).agentId;
    const chosen = agentOverride ?? (typeof configured === "string" ? configured.trim().toLowerCase() : "");
    const agent = ids.length > 1 ? (chosen || boundDiscordAgent(host, ids)) : undefined;
    if (ids.length > 1 && (agent === undefined || !ids.includes(agent))) {
        const next = "Choose the household agent with `openclaw family setup --agent AGENT_ID`, then apply that config patch.";
        return { lines: [...section, "Setup won't offer Gateway-wide plugin approval forwarding without a household agent."], next };
    }
    const targets = [...parents].map((id) => ({ channel: "discord", to: `user:${id}`, accountId: account }));
    if (approvalsApplied(host, targets, agent))
        return { lines };
    return {
        lines: [
            ...section,
            "A parent needs `operator.approvals` and a Discord target to approve a kid's shared-calendar change. Review this Gateway config before applying it:",
            ...(agent
                ? ["The agent filter also covers other plugin approvals for this agent; it does not filter by plugin."]
                : ["This block also covers other plugin approvals on the Gateway."]),
            JSON.stringify({ approvals: { plugin: { enabled: true, mode: "targets", ...(agent ? { agentFilter: [agent] } : {}), targets } } }, null, 2),
        ],
        next: "Review and apply the approval block, then run the pilot preflight.",
    };
}
function linkLines(host, ids) {
    if (ids.size === 0 || detectAccess(record(host).gateway).mode !== "lan")
        return [];
    const account = discordAccount(host);
    return [
        "",
        LINK_INTRO,
        "Run this after they've signed in once, so their profile exists.",
        ...[...ids].map(([name, id]) => `openclaw gateway call users.linkChannelIdentity --params '${JSON.stringify(discordLink(`PROFILE_${name}`, account ?? "ACCOUNT", id))}'`),
        PROFILE_STEP,
        ...(account === undefined ? ["Replace ACCOUNT with the `channels.discord.accounts` entry the family uses."] : []),
    ];
}
/** Members without a Discord ID, as the optional command that adds them. */
function discordHint(host) {
    const members = familyConfig(host).members;
    const missing = (Array.isArray(members) ? members : []).filter((member) => record(member).discordId === undefined).map(referenceOf);
    if (missing.length === 0)
        return [];
    return ["", `\`openclaw family setup --discord ${missing.map((name) => `${name}=DISCORD_ID_${name}`).join(" ")}\``, DISCORD_HELP];
}
/** `openclaw family setup`: a Done or To do line per part, then the one next step. */
export function planSetup(host, input, gog, hostZone) {
    try {
        parseConfig(familyConfig(host));
    }
    catch (error) {
        const message = error instanceof ConfigError || error instanceof MemberError ? error.message : error instanceof Error ? error.message : String(error);
        return { ok: false, text: `The family config needs fixing before setup can report it ready:\n${message}` };
    }
    const list = setupSteps(host, gog, hostZone);
    const checklist = list.map((step) => `${step.name}: ${step.done ? "Done" : "To do"}`);
    if (input.materializeIds) {
        const namedPeople = (input.parent ?? []).length + (input.kid ?? []).length + (input.guest ?? []).length > 0;
        if (namedPeople || (input.discord ?? []).length > 0 || (input.email ?? []).length > 0 || input.agent !== undefined) {
            return { ok: false, text: "Run `--materialize-ids` on its own." };
        }
        const config = familyConfig(host);
        const existing = Array.isArray(config.members) ? config.members : [];
        const calendars = Array.isArray(config.calendars) ? config.calendars : [];
        const preview = planMaterialize(existing, calendars);
        if (!preview.ok)
            return { ok: false, text: preview.error };
        if (!preview.changed)
            return { ok: true, text: "Every member and device already has an id. No changes to make." };
        return { ok: false, text: [MATERIALIZE_INTRO, "", PATCH_INTRO, `${preview.patch}\n`].join("\n") };
    }
    const rawAgent = input.agent !== undefined ? input.agent.trim().toLowerCase() : undefined;
    if (rawAgent !== undefined) {
        const agents = hostAgents(host);
        if (rawAgent === "" || !agents.ids.includes(rawAgent)) {
            const listed = agents.ids.length > 0 ? agents.ids.join(", ") : "none";
            return { ok: false, text: `\`${input.agent?.trim() ?? ""}\` is not one of the configured agents (${listed}).` };
        }
    }
    const config = familyConfig(host);
    const existing = Array.isArray(config.members) ? config.members : [];
    const named = (input.parent ?? []).length + (input.kid ?? []).length + (input.guest ?? []).length > 0;
    const asked = named || (input.discord ?? []).length > 0 || (input.email ?? []).length > 0 || rawAgent !== undefined;
    if (asked) {
        const found = named ? people(input) : { list: [] };
        if ("error" in found)
            return { ok: false, text: found.error };
        const parsed = discordIds(input.discord ?? []);
        if ("error" in parsed)
            return { ok: false, text: parsed.error };
        const mail = emailsOf(input.email ?? []);
        if ("error" in mail)
            return { ok: false, text: mail.error };
        const calendars = Array.isArray(config.calendars) ? config.calendars : [];
        const { skipped, members, error } = membersPatch(existing, found.list, parsed.ids, mail.emails, calendars, config.channels);
        if (error)
            return { ok: false, text: error };
        const agentChanged = rawAgent !== undefined && config.agentId !== rawAgent;
        if (members !== undefined || agentChanged) {
            const patch = { ...(members !== undefined ? { members } : {}), ...(agentChanged ? { agentId: rawAgent } : {}) };
            const mergedPatch = JSON.stringify({ plugins: { entries: { "oc-family-pack": { config: patch } } } }, null, 2);
            const approvals = approvalPlan(host, members ?? existing, rawAgent);
            return {
                ok: false,
                text: [
                    ...skipped, PATCH_INTRO, mergedPatch, ...linkLines(host, parsed.ids), ...approvals.lines, "", ...checklist,
                    ...(approvals.next ? ["", `Next: ${approvals.next}`] : []),
                ].join("\n"),
            };
        }
        checklist.unshift(...skipped, "No changes to make.", "");
    }
    const optional = asked ? [] : discordHint(host);
    const next = list.find((step) => !step.done && step.optional !== true);
    const derived = derivedIds(host);
    const quiet = quietMorningBrief(host);
    const warnings = [...derived, ...unreachable(host), ...quiet];
    const warned = warnings.length > 0 ? ["", ...warnings] : [];
    const approvals = approvalPlan(host, existing);
    if (!next) {
        const pendingApproval = approvals.next !== undefined;
        const unset = list.filter((step) => step.optional === true && !step.done);
        const optionalLeft = unset.length > 0 && !pendingApproval && derived.length === 0
            ? ["", "Optional pieces still unset. `openclaw family setup --guide` asks each one. skip leaves it off.", ...unset.flatMap((step) => ["", step.name, step.next])]
            : [];
        return {
            ok: !pendingApproval && derived.length === 0,
            text: [
                ...checklist,
                ...warned,
                ...optional,
                ...approvals.lines,
                ...optionalLeft,
                "",
                approvals.next
                    ? `Next: ${approvals.next}`
                    : derived.length > 0
                        ? "The checklist is complete. Run `openclaw family setup --materialize-ids`, apply its patch, then run the pilot preflight."
                        : quiet.length > 0
                            ? "The checklist is complete. The morning brief stays quiet until a parent sets `reminders`."
                            : "Everything is set up.",
            ].join("\n"),
        };
    }
    const nextStep = next.name === "Agent" ? approvals.next ?? next.next : next.next;
    return { ok: false, text: [...checklist, ...warned, ...optional, ...approvals.lines, "", `Next: ${nextStep}`].join("\n") };
}
