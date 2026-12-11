import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import { getToolPluginMetadata } from "openclaw/plugin-sdk/tool-plugin";
import { accessModeFor } from "./access.js";
import { ConfigSchema, parseConfig } from "./config.js";
import { contract, PAGE_WRITE_METHOD, TODAY_VIEW_METHOD, TODAY_WIDGET_ID, WEEK_METHOD } from "./contract.js";
import { DELIVERY_STATUS_METHOD, deliveryStatusMethod } from "./delivery-status.js";
import { clearCalendarCache, execGog } from "./calendar-gog.js";
import { watchCalendars } from "./calendar-watch.js";
import { registerFamilyCli } from "./gog-setup.js";
import { familyHandlers, familyTodayView, familyWeek } from "./handlers.js";
import { openFamilyStore } from "./store.js";
import { weekMethod } from "./week-method.js";
import { familyGrant } from "./grant.js";
import { CALENDAR_DELETE_TOOL, CALENDAR_MOVE_TOOL, CALENDAR_UPDATE_TOOL, CalendarDeleteInputSchema, CalendarMoveInputSchema, CalendarUpdateInputSchema } from "./calendar-change.js";
import { CALENDAR_CREATE_TOOL, CalendarCreateInputSchema } from "./calendar-create.js";
import { registerCalendarWrite } from "./calendar-tools.js";
import { pageWrite } from "./page-write.js";
import { pageWriteMethod } from "./page-write-method.js";
import { todayViewMethod } from "./today-view-method.js";
import { startBriefs } from "./briefs.js";
import { bindDelivery } from "./discord-delivery.js";
import { SET_REMINDER_MODE_TOOL, SetReminderModeSchema, reminderTool, startReminders } from "./reminders.js";
import { FAMILY_CONTACT_TOOL, FamilyContactSchema, familyContact } from "./contact.js";
import { DIRECTORY_METHOD, DIRECTORY_PREVIEW_METHOD, PROXY_PASSWORD_METHOD } from "./directory-contract.js";
import { configuredProxyPasswordReset, proxyPasswordMethod } from "./proxy-password.js";
import { resetCaddyPassword } from "./caddy-password.js";
import { directoryMethod, directoryPreviewMethod } from "./directory-method.js";
import { TODAY_HOME_METHOD } from "./today-home.js";
import { todayHomeMethod } from "./today-home-method.js";
import { startHouseholds } from "./households.js";
import { DEMO_MEMBERS } from "./demo.js";
import { createGarbageFeed } from "./garbage.js";
import { readEcWeather } from "./weather-ec.js";
import { resolveBriefAgentName } from "./agent-name.js";
import { briefSenderAgentId } from "./brief-sender.js";
function configuredGogPath(raw) {
    try {
        return parseConfig(raw).gogPath;
    }
    catch {
        return "gog";
    }
}
const plugin = defineFeaturePlugin({
    contract,
    name: "Family",
    description: "A calm family week in the Control UI: shared calendars, today's highlights, weather, briefs, and chat with your agents.",
    // Queries are operator.read; defineFeaturePlugin sets that scope on every query.
    // Family commands are not registered here. The contract commands adapter always
    // sets requiredScopes, which the shipped command gate then limits to the owner.
    setup(api, events) {
        api.registerCli(({ program, config }) => {
            const stateDir = process.env.OPENCLAW_STATE_DIR;
            registerFamilyCli(program, {
                run: execGog(),
                gogPath: configuredGogPath(api.pluginConfig),
                gateway: config.gateway,
                host: config,
                ...(stateDir ? { stateDir } : {}),
            });
        }, {
            commands: ["family"],
            descriptors: [{ name: "family", description: "Set up family calendars, members, and household access", hasSubcommands: true }],
        });
        // Discovery loads the plugin without starting it. The worker belongs to the
        // service start, which the host only calls in a live Gateway.
        // Services omit reload.configPrefixes. A plugin-config edit matches the
        // host's plugins rule, which reloads the plugin and runs setup again, so
        // parseConfig sees the new config and family-household is registered the
        // first time a clock time is set. A service-only restart would keep this
        // closure and would not register that service.
        let store;
        if (api.registrationMode === "full") {
            api.registerService({
                id: "family-store",
                async start(ctx) {
                    const opened = await openFamilyStore({
                        stateDir: ctx.stateDir,
                        logger: ctx.logger,
                        reportFailure: (error) => ctx.serviceHealth?.reportFailure(error),
                    });
                    store = opened;
                    ctx.logger.info(`oc-family-pack store ready (node ${opened.ready.nodeVersion}, sqlite ${opened.ready.sqliteVersion}, journal ${opened.ready.journalMode})`);
                },
                async stop() {
                    const current = store;
                    store = undefined;
                    await current?.stop();
                },
            });
        }
        const parsedConfig = parseConfig(api.pluginConfig);
        const accessMode = accessModeFor(api.config?.gateway, parsedConfig.accessMode);
        const config = accessMode === undefined ? parsedConfig : { ...parsedConfig, accessMode };
        if (api.registrationMode === "full") {
            const register = (id, start) => {
                let stop;
                api.registerService({
                    id,
                    async start(ctx) { stop = await start(ctx); },
                    stop() { stop?.(); stop = undefined; },
                });
            };
            register("calendar-watch", ctx => watchCalendars({ config, runGog: execGog(), events, logger: ctx.logger, grant: familyGrant }));
            const agent = briefSenderAgentId(config, api.config);
            if (!agent) {
                api.logger.warn("Family delivery paused. Choose a household agent with openclaw family setup --agent ID.");
            }
            else {
                const delivery = async (ctx) => {
                    const { sendDurableMessageBatch } = await import("openclaw/plugin-sdk/channel-outbound");
                    return {
                        config, store: () => store, log: (line) => ctx.logger.warn(line),
                        deliver: bindDelivery(sendDurableMessageBatch, ctx.config, config, agent),
                    };
                };
                if (config.summaryChannel !== undefined) {
                    register("family-briefs", async (ctx) => {
                        const { resolveAgentIdentity, listAgentIds } = await import("openclaw/plugin-sdk/agent-runtime");
                        const deps = await delivery(ctx);
                        const garbage = createGarbageFeed(fetch, { log: deps.log });
                        return startBriefs({
                            ...deps,
                            agentName: async () => resolveBriefAgentName(ctx.config, () => agent, resolveAgentIdentity, listAgentIds),
                            readWeather: async () => {
                                const state = await readEcWeather(config.location, undefined, Date.now(), { timezone: config.timezone });
                                return state.status === "ok" ? state.data : undefined;
                            },
                            garbageTomorrow: async (now) => config.garbageIcsUrl === undefined ? undefined : garbage.tomorrow(config.garbageIcsUrl, config.timezone, now),
                        });
                    });
                }
                register("family-reminders", async (ctx) => startReminders(await delivery(ctx)));
                if (config.morningTime !== undefined || config.afterSchoolTime !== undefined || config.weekendPreviewTime !== undefined) {
                    register("family-household", async (ctx) => startHouseholds({ ...await delivery(ctx), runGog: execGog() }));
                }
            }
        }
        // The four calendar write tools and their before_tool_call approval hook, registered together.
        const writeApi = {
            on: (hookName, handler, opts) => api.on(hookName, handler, opts),
            registerTool: (factory, opts) => api.registerTool(factory, opts),
        };
        registerCalendarWrite(writeApi, { config, runGog: execGog(), grant: familyGrant, log: () => store });
        api.registerTool((ctx) => reminderTool(config, () => store, {
            channel: ctx.messageChannel,
            sessionKey: ctx.sessionKey,
            senderId: ctx.requesterSenderId,
            senderIsOwner: ctx.senderIsOwner,
            directOperator: ctx.conversationReadOrigin === "direct-operator",
        }), { name: SET_REMINDER_MODE_TOOL, optional: true });
        api.registerTool((ctx) => familyContact(config, ctx), { name: FAMILY_CONTACT_TOOL, optional: true });
        // The week is a Gateway method, not a feature query, because only a Gateway
        // method sees who signed in. operator.sessions.read is satisfied by
        // operator.sessions.read, operator.sessions.write, operator.read, and
        // operator.write so session-only roles (such as household-guest) can load
        // the Family page and Today widget without broad operator.read.
        api.session.controls.registerControlUiDescriptor({
            surface: "widget",
            id: TODAY_WIDGET_ID,
            label: "Today",
            requiredScopes: ["operator.sessions.read"],
        });
        api.registerGatewayMethod(WEEK_METHOD, weekMethod(familyWeek(config, {
            grant: familyGrant,
            identity: () => store,
            householdAgentId: () => briefSenderAgentId(config, api.config),
        }), config), { scope: "operator.sessions.read" });
        api.registerGatewayMethod(TODAY_VIEW_METHOD, todayViewMethod(familyTodayView(config, { grant: familyGrant, log: (line) => api.logger.warn(line), identity: () => store }), config.accessMode), { scope: "operator.sessions.read" });
        // operator.write: a kid can read the week and cannot read contact details.
        let latestRaw = api.pluginConfig;
        let latestConfig = config;
        const directoryConfig = () => latestConfig;
        const directoryRaw = () => latestRaw;
        const caddy = config.caddyPasswordReset;
        const resetProxyPassword = caddy
            ? (login, password) => resetCaddyPassword(caddy, login, password)
            : configuredProxyPasswordReset();
        api.registerGatewayMethod(DIRECTORY_METHOD, directoryMethod(directoryConfig, directoryRaw, resetProxyPassword !== undefined, () => store?.reminderModes()), { scope: "operator.write" });
        if (resetProxyPassword !== undefined) {
            api.registerGatewayMethod(PROXY_PASSWORD_METHOD, proxyPasswordMethod(directoryConfig, resetProxyPassword), { scope: "operator.admin" });
        }
        api.registerGatewayMethod(DIRECTORY_PREVIEW_METHOD, directoryPreviewMethod(directoryConfig, directoryRaw, {
            onSaved: (savedMembers) => {
                const base = typeof latestRaw === "object" && latestRaw !== null && !Array.isArray(latestRaw) ? latestRaw : {};
                const nextRaw = { ...base, members: savedMembers };
                latestRaw = nextRaw;
                const nextParsed = parseConfig(nextRaw);
                latestConfig = accessMode === undefined ? nextParsed : { ...nextParsed, accessMode };
                config.members = nextParsed.members;
            },
        }), { scope: "operator.write" });
        api.registerGatewayMethod(DELIVERY_STATUS_METHOD, deliveryStatusMethod(() => store, () => (config.demo ? DEMO_MEMBERS : config.members)), { scope: "operator.sessions.read" });
        // operator.write so a kid cannot consume the one-time Home seed.
        api.registerGatewayMethod(TODAY_HOME_METHOD, todayHomeMethod(() => store, () => config), { scope: "operator.write" });
        const writePage = pageWrite({
            config,
            runGog: execGog(),
            grant: familyGrant,
            log: () => store,
            identity: () => store,
            changed: () => {
                clearCalendarCache();
                try {
                    // Guests receive this event, so it carries no calendar keys. The page refetches the week.
                    events.emit("calendar-changed", { reason: "write", calendarKeys: [], at: new Date().toISOString() });
                }
                catch {
                    // The write stands; open pages catch up on the next poll.
                }
            },
        });
        api.registerGatewayMethod(PAGE_WRITE_METHOD, pageWriteMethod(() => config, writePage), { scope: "operator.write" });
        return {
            ...familyHandlers(config, { log: (line) => api.logger.warn(line), identity: () => store }),
        };
    },
});
// defineFeaturePlugin (openclaw 2026.9.7) takes no configSchema option, and the
// plugin it returns exposes configSchema as a getter with no setter, so assigning
// it throws in this module. The tool metadata is what `openclaw plugins build`
// writes into the manifest, so the real schema goes there. Tracked upstream in
// s5k.31.2; delete this once the SDK accepts configSchema.
const metadata = getToolPluginMetadata(plugin);
if (!metadata) {
    throw new Error("oc-family-pack: feature plugin metadata is missing");
}
metadata.configSchema = { ...ConfigSchema };
// The calendar write tools are registered with api.registerTool, not through the feature
// contract, so they get no page session action. `openclaw plugins build` reads contracts.tools
// from this list. optional: true becomes toolMetadata.<tool>.optional in the manifest, so these
// side-effect tools reach the model only after the operator lists them in tools.alsoAllow.
metadata.tools.push({
    name: CALENDAR_CREATE_TOOL,
    optional: true,
    label: "Add to calendar",
    description: "Add one event to a family calendar; some additions wait for a parent to approve them.",
    parameters: { ...CalendarCreateInputSchema },
}, {
    name: CALENDAR_UPDATE_TOOL,
    optional: true,
    label: "Change a calendar event",
    description: "Change one family calendar event; some changes wait for a parent to approve them.",
    parameters: { ...CalendarUpdateInputSchema },
}, {
    name: CALENDAR_MOVE_TOOL,
    optional: true,
    label: "Move a calendar event",
    description: "Move one event to another family calendar; some moves wait for a parent to approve them.",
    parameters: { ...CalendarMoveInputSchema },
}, {
    name: CALENDAR_DELETE_TOOL,
    optional: true,
    label: "Delete a calendar event",
    description: "Delete one family calendar event; some deletions wait for a parent to approve them.",
    parameters: { ...CalendarDeleteInputSchema },
}, {
    name: SET_REMINDER_MODE_TOOL,
    optional: true,
    label: "Reminder delivery",
    description: "Change how one person gets event reminders: a direct message, a mention in the brief channel, or off. A person can change their own. A parent can change anyone's.",
    parameters: { ...SetReminderModeSchema },
}, {
    name: FAMILY_CONTACT_TOOL,
    optional: true,
    label: "Contact",
    description: "Look up one person by ID, login, name or alias. Operator only. Excludes voice callers. Returns available contact details and device labels.",
    parameters: { ...FamilyContactSchema },
});
export default plugin;
