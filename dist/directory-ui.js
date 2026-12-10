// People page: a view and a patch preview of the one roster. It does not write config.
import { DELIVERY_NOTE, DIRECTORY_METHOD, DIRECTORY_PREVIEW_METHOD, PROXY_PASSWORD_METHOD, DIRECTORY_PERSISTENCE, RESERVATION_NOTE } from "./directory-contract.js";
import { applyLobsterChoices, LOBSTER_LIMIT, LOBSTERS, lobsterArt } from "./lobsters.js";
function h(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) {
        if (value !== undefined && value !== false)
            node.setAttribute(name, value === true ? "" : value);
    }
    node.append(...children.filter((child) => child !== null && child !== undefined && child !== false));
    return node;
}
function field(label, value, onInput) {
    const input = document.createElement("input");
    input.type = "text";
    input.value = value;
    input.setAttribute("aria-label", label);
    input.addEventListener("input", () => onInput(input.value));
    return h("label", { class: "ocfp-field" }, h("span", {}, label), input);
}
function selectField(label, value, options, onInput) {
    const select = document.createElement("select");
    select.setAttribute("aria-label", label);
    for (const option of options) {
        const node = document.createElement("option");
        node.value = option;
        node.textContent = option;
        node.selected = option === value;
        select.append(node);
    }
    select.addEventListener("change", () => onInput(select.value));
    return h("label", { class: "ocfp-field" }, h("span", {}, label), select);
}
function proxyPasswordForm(host, memberId, expectedLogin) {
    const input = h("input", {
        type: "password", "aria-label": "New proxy password", autocomplete: "new-password",
        minlength: "12", required: true,
    });
    const generate = h("button", { type: "button", class: "ocfp-btn" }, "Generate password");
    const reveal = h("button", { type: "button", class: "ocfp-btn", "aria-pressed": "false" }, "Show password");
    const submit = h("button", { type: "submit", class: "ocfp-btn" }, "Set new password");
    const status = h("p", { class: "ocfp-people-note", role: "status" });
    const form = h("form", {}, h("p", { class: "ocfp-people-note" }, `This changes the proxy password for the saved login ${expectedLogin}. Copy the new password somewhere safe before submitting. It will not be shown afterward.`), h("label", { class: "ocfp-field" }, h("span", {}, "New proxy password"), input), generate, reveal, submit, status);
    const details = h("details", {}, h("summary", {}, "Reset proxy password"), form);
    const conceal = () => {
        input.type = "password";
        reveal.textContent = "Show password";
        reveal.setAttribute("aria-pressed", "false");
    };
    details.addEventListener("toggle", () => {
        if (!details.open) {
            input.value = "";
            conceal();
        }
    });
    generate.addEventListener("click", () => {
        input.value = Array.from(crypto.getRandomValues(new Uint8Array(18)), (byte) => byte.toString(16).padStart(2, "0")).join("");
        status.textContent = "";
    });
    reveal.addEventListener("click", () => {
        if (input.type === "text")
            conceal();
        else {
            input.type = "text";
            reveal.textContent = "Hide password";
            reveal.setAttribute("aria-pressed", "true");
        }
    });
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (submit.disabled || document.location?.protocol !== "https:")
            return;
        if (Array.from(input.value).length < 12 || new TextEncoder().encode(input.value).length > 72 ||
            input.value !== input.value.trim() || /[\u0000-\u001f\u007f]/u.test(input.value)) {
            status.textContent = "Use at least 12 characters, at most 72 UTF-8 bytes, and no surrounding whitespace or control characters.";
            return;
        }
        const password = input.value;
        input.value = "";
        conceal();
        input.disabled = generate.disabled = reveal.disabled = submit.disabled = true;
        status.textContent = "Resetting proxy password…";
        try {
            const response = await host.request(PROXY_PASSWORD_METHOD, { memberId, expectedLogin, password });
            status.textContent = response.ok === true
                ? "Proxy password changed. Use the new password next time you sign in."
                : "The reset was not confirmed. Check the saved login or contact the proxy administrator.";
        }
        catch {
            status.textContent = "The reset was not confirmed. Check with the proxy administrator before retrying.";
        }
        finally {
            input.disabled = generate.disabled = reveal.disabled = submit.disabled = false;
        }
    });
    return details;
}
function deviceDraft(device) {
    return {
        id: device.id,
        label: device.label,
        ...(device.hostname !== undefined ? { hostname: device.hostname } : {}),
        primaryMac: device.primaryMac,
        aliasMacs: [...device.aliasMacs],
        source: device.source,
        ...(device.reservation !== undefined ? { reservation: { ...device.reservation } } : {}),
        sharedWith: [...device.sharedWith],
    };
}
function memberDraft(member) {
    return { ...member, devices: member.devices.map(deviceDraft) };
}
/** The edit the preview method applies. Devices are sent in full so a field change does not drop a MAC. */
export function editFrom(member) {
    return {
        id: member.id,
        displayName: member.displayName,
        login: member.login ?? null,
        aliases: member.aliases ?? [],
        lobsterPreferences: member.lobsterPreferences ?? [],
        role: member.role,
        color: member.color ?? null,
        reminders: member.reminders,
        email: member.email ?? null,
        phone: member.phone ?? null,
        discordId: member.discordId ?? null,
        haUserId: member.haUserId ?? null,
        speakerId: member.speakerId ?? null,
        devices: member.devices.map((device) => ({
            ...(device.id !== "" ? { id: device.id } : {}),
            label: device.label,
            ...(device.hostname !== undefined && device.hostname !== "" ? { hostname: device.hostname } : {}),
            primaryMac: device.primaryMac,
            ...(device.aliasMacs.length > 0 ? { aliasMacs: device.aliasMacs } : {}),
            source: device.source,
            ...(device.sharedWith.length > 0 ? { sharedWith: device.sharedWith } : {}),
            ...(device.reservation !== undefined ? { reservation: device.reservation } : {}),
        })),
    };
}
const RESTRICTED = "Contact cards are for a parent. This sign-in can read the week, and it cannot see emails, phone numbers, Discord ids, or devices.";
/**
 * Extracts online OpenClaw profile IDs from a viewer-scoped `system-presence`
 * response. Never infers online status from device/host/channel entries or
 * non-profile identities.
 */
export function onlineProfileIds(response) {
    const rows = Array.isArray(response)
        ? response
        : response && typeof response === "object" && Array.isArray(response.entries)
            ? response.entries
            : [];
    const ids = new Set();
    for (const row of rows) {
        if (!row || typeof row !== "object")
            continue;
        const user = row.user;
        if (!user || typeof user !== "object")
            continue;
        const id = user.id;
        if (typeof id !== "string" || !id.trim() || id === "gateway-owner")
            continue;
        const identity = user.identity;
        if (identity !== undefined) {
            if (!identity || typeof identity !== "object")
                continue;
            const kind = identity.kind;
            if (kind !== undefined && kind !== "profile")
                continue;
        }
        ids.add(id.trim());
    }
    return ids;
}
/**
 * People. A parent loads the roster, edits one card, and previews the config
 * patch. A kid sees the restriction and the page does not request the roster.
 */
export function mountPeoplePage(container, initial) {
    const host = initial.host;
    const root = h("div", { class: "oc-family-pack" }, h("section", { class: "ocfp-people ocfp-panel", "aria-label": "People" }));
    const section = root.querySelector("section");
    if (section === null)
        return;
    container.append(root);
    let disposed = false;
    const show = (node) => {
        section.replaceChildren(node);
    };
    const load = () => {
        if (disposed)
            return;
        if (!host.connection.connected) {
            show(h("p", { class: "ocfp-people-note" }, "The Gateway is not connected."));
            return;
        }
        if (!host.connection.canWrite) {
            show(h("p", { class: "ocfp-people-note" }, RESTRICTED));
            return;
        }
        show(h("p", { class: "ocfp-people-note" }, "Loading people…"));
        void host.request(DIRECTORY_METHOD, {}).then((body) => {
            if (disposed)
                return;
            if (typeof body?.error === "string") {
                show(h("p", { class: "ocfp-people-note" }, body.error));
                return;
            }
            const members = Array.isArray(body?.members) ? body.members.map(memberDraft) : [];
            render(members, body?.persistence ?? DIRECTORY_PERSISTENCE, body?.delivery ?? DELIVERY_NOTE, body?.reservation ?? RESERVATION_NOTE, body?.demo === true, body?.canResetProxyPassword === true && host.connection.canAdmin);
        }, () => {
            if (!disposed)
                show(h("p", { class: "ocfp-people-note" }, "People didn't load."));
        });
    };
    const render = (members, persistence, delivery, reservation, demo, canReset) => {
        let selected = 0;
        let profileOpen = false;
        let saving = false;
        let onlineProfiles = new Set();
        const savedLogins = new Map(members.map((member) => [member.id, member.login]));
        const edited = new Set();
        const newMembers = new Set();
        const linkEdits = new Map();
        const isOnline = (member) => {
            const link = linkEdits.has(member.id) ? linkEdits.get(member.id) : member.gatewayProfileId;
            return Boolean(link && onlineProfiles.has(link));
        };
        const editWithLink = (member) => {
            const edit = editFrom(member);
            if (newMembers.has(member.id))
                edit.create = true;
            if (linkEdits.has(member.id))
                edit.gatewayProfileId = linkEdits.get(member.id);
            return edit;
        };
        const list = h("div", { class: "ocfp-people-list", role: "list" });
        const form = h("div", { class: "ocfp-people-form" });
        const result = h("pre", { class: "ocfp-patch", "aria-label": "Config patch" });
        const paintForm = () => {
            const member = members[selected];
            form.replaceChildren();
            if (member === undefined) {
                form.append(h("p", { class: "ocfp-people-note" }, "No one is in the family yet. Add someone with `openclaw family setup`."));
                return;
            }
            const profileStatus = h("p", { class: "ocfp-people-note", role: "status", "data-ocfp-profile-status": true });
            const chooseProfile = h("button", { type: "button", class: "ocfp-btn", disabled: demo }, "Choose OpenClaw profile");
            const profilePicker = h("div", { class: "ocfp-field" });
            const selectedLink = () => linkEdits.has(member.id) ? linkEdits.get(member.id) : member.gatewayProfileId;
            profileStatus.textContent = selectedLink()
                ? (isOnline(member) ? "OpenClaw profile connected · Online." : "OpenClaw profile connected.")
                : member.login
                    ? "Proxy login configured."
                    : "Roster only.";
            chooseProfile.addEventListener("click", async () => {
                chooseProfile.disabled = true;
                profileStatus.textContent = "Loading OpenClaw profiles…";
                try {
                    const response = await host.request("users.list", {});
                    if (!profilePicker.isConnected || disposed)
                        return;
                    const link = selectedLink();
                    const select = document.createElement("select");
                    select.setAttribute("aria-label", "OpenClaw profile");
                    select.append(h("option", { value: "" }, member.login ? "No native profile" : "Roster only"));
                    const profiles = response.profiles ?? [];
                    const available = [];
                    for (const profile of profiles) {
                        if (typeof profile.id !== "string" || typeof profile.displayName !== "string" || profile.id === "gateway-owner" || profile.mergedInto)
                            continue;
                        const used = members.some((other) => other.id !== member.id &&
                            (linkEdits.has(other.id) ? linkEdits.get(other.id) : other.gatewayProfileId) === profile.id);
                        const duplicateName = profiles.some((other) => other.id !== profile.id && other.displayName === profile.displayName);
                        const label = duplicateName ? `${profile.displayName} (${profile.emails?.[0] ?? profile.id})` : profile.displayName;
                        if (!used) {
                            available.push({ id: profile.id, displayName: profile.displayName, ...(profile.emails ? { emails: profile.emails } : {}), label });
                            select.append(h("option", { value: profile.id }, label));
                        }
                    }
                    if (link && !Array.from(select.options).some((option) => option.value === link)) {
                        select.append(h("option", { value: link }, "Current profile"));
                    }
                    const targetValue = link ?? "";
                    for (const option of Array.from(select.querySelectorAll("option"))) {
                        if ((option.getAttribute("value") ?? "") === targetValue)
                            option.selected = true;
                    }
                    select.disabled = saving;
                    select.addEventListener("change", () => {
                        linkEdits.set(member.id, select.value || null);
                        edited.add(selected);
                        profileStatus.textContent = "Save changes to update the roster link.";
                    });
                    const inviteHint = h("p", { class: "ocfp-people-note" }, "Not listed? OpenClaw creates profiles when someone accepts an OpenClaw invite or signs in through your proxy. Save as Roster only for now, then click Reload OpenClaw profiles after they sign in.");
                    profilePicker.replaceChildren(select, inviteHint);
                    chooseProfile.textContent = "Reload OpenClaw profiles";
                    const memberEmail = member.email?.trim().toLowerCase();
                    const memberName = member.displayName.trim().toLowerCase();
                    const emailMatches = memberEmail
                        ? available.filter((p) => (p.emails ?? []).some((e) => e.trim().toLowerCase() === memberEmail))
                        : [];
                    const nameMatches = memberName
                        ? available.filter((p) => p.displayName.trim().toLowerCase() === memberName)
                        : [];
                    const suggestion = !link ? (emailMatches.length === 1 ? emailMatches[0] : nameMatches.length === 1 ? nameMatches[0] : undefined) : undefined;
                    profileStatus.textContent = suggestion
                        ? `Suggested match: ${suggestion.label}. Select it above and save changes to connect.`
                        : available.length === 0
                            ? "No unlinked OpenClaw profiles found yet. Invite them in OpenClaw or have them sign in, then reload."
                            : "Select an OpenClaw profile above and save changes, or leave as Roster only.";
                }
                catch {
                    if (!disposed && profilePicker.isConnected)
                        profileStatus.textContent = "Profiles could not load. Try again.";
                }
                finally {
                    chooseProfile.disabled = saving;
                }
            });
            form.append(h("p", { class: "ocfp-person-id" }, `Id ${member.id}`), h("p", { class: "ocfp-people-note" }, "Login must match the name your proxy sends in X-Forwarded-User. A changed Discord id needs `users.linkChannelIdentity`. Role here is the plugin roster role; the Gateway role is set with `openclaw family access lan` and `users.setRole`."), field("Name", member.displayName, (value) => {
                member.displayName = value;
                edited.add(selected);
            }), field("Aliases", (member.aliases ?? []).join(", "), (value) => {
                const aliases = value.split(",").map((part) => part.trim().toLowerCase()).filter((part) => part !== "");
                if (aliases.length === 0)
                    delete member.aliases;
                else
                    member.aliases = aliases;
                edited.add(selected);
            }), selectField("Role", member.role, ["parent", "kid", "guest"], (value) => {
                member.role = value;
                edited.add(selected);
            }), field("Color", member.color ?? "", (value) => {
                if (value === "")
                    delete member.color;
                else
                    member.color = value;
                edited.add(selected);
            }), selectField("Reminders", member.reminders, ["dm", "channel", "off"], (value) => {
                member.reminders = value;
                edited.add(selected);
            }), field("Login", member.login ?? "", (value) => {
                if (value === "")
                    delete member.login;
                else
                    member.login = value;
                edited.add(selected);
            }), field("Email", member.email ?? "", (value) => {
                if (value === "")
                    delete member.email;
                else
                    member.email = value;
                edited.add(selected);
            }), field("Phone", member.phone ?? "", (value) => {
                if (value === "")
                    delete member.phone;
                else
                    member.phone = value;
                edited.add(selected);
            }), field("Discord id", member.discordId ?? "", (value) => {
                if (value === "")
                    delete member.discordId;
                else
                    member.discordId = value;
                edited.add(selected);
            }), field("Home Assistant user id", member.haUserId ?? "", (value) => {
                const trimmed = value.trim();
                if (trimmed === "")
                    delete member.haUserId;
                else
                    member.haUserId = trimmed;
                edited.add(selected);
            }), field("Voice speaker id", member.speakerId ?? "", (value) => {
                const trimmed = value.trim();
                if (trimmed === "")
                    delete member.speakerId;
                else
                    member.speakerId = trimmed;
                edited.add(selected);
            }));
            const identity = h("section", { class: "ocfp-people-group" }, h("h3", {}, "Identity & role"));
            const signIn = h("section", { class: "ocfp-people-group" }, h("h3", {}, "Sign-in & linked accounts"), h("p", { class: "ocfp-people-note" }, "Changing your login also requires updating the proxy allowlist. Link Discord with users.linkChannelIdentity. Home Assistant user id and voice speaker id are optional and only match schedule reads on voice turns."));
            const contact = h("section", { class: "ocfp-people-group" }, h("h3", {}, "Contact card"), h("p", { class: "ocfp-people-note" }, delivery));
            for (const label of [...form.querySelectorAll("label.ocfp-field")]) {
                const key = label.querySelector("input, select")?.getAttribute("aria-label");
                (key === "Email" || key === "Phone" ? contact : key === "Login" || key === "Discord id" || key === "Home Assistant user id" || key === "Voice speaker id" || key === "Reminders" ? signIn : identity).append(label);
            }
            signIn.append(chooseProfile, profilePicker, profileStatus);
            const savedLogin = savedLogins.get(member.id);
            if (!demo && canReset && savedLogin && !newMembers.has(member.id) && document.location?.protocol === "https:") {
                signIn.append(proxyPasswordForm(host, member.id, savedLogin));
            }
            const chosen = applyLobsterChoices(member.lobsterPreferences);
            const unknown = (member.lobsterPreferences ?? []).filter((id, index, all) => !LOBSTERS.some((lobster) => lobster.id === id) && all.indexOf(id) === index);
            const bannerArt = h("div", { class: "ocfp-profile-banner-art" });
            for (const lobster of chosen.slice(0, 3))
                bannerArt.append(lobsterArt(lobster));
            const banner = h("div", { class: "ocfp-profile-banner" }, bannerArt, h("div", {}, h("p", { class: "ocfp-kicker" }, `Profile · ${member.role}`), h("h2", { class: "ocfp-people-title" }, `${member.displayName}’s space`), h("p", { class: "ocfp-people-note" }, chosen.length > 0 ? `${chosen.map((lobster) => lobster.name).join(", ")} · lobster companion${chosen.length === 1 ? "" : "s"}` : "No lobster chosen yet.")));
            if (member.color)
                banner.style.setProperty("--ocfp-person-color", member.color);
            const picker = h("div", { class: "ocfp-lobster-grid", role: "group", "aria-label": "Lobster companions" });
            const saved = new Set(member.lobsterPreferences ?? []);
            const full = (member.lobsterPreferences ?? []).length >= LOBSTER_LIMIT;
            for (const lobster of LOBSTERS) {
                const pressed = saved.has(lobster.id);
                const button = h("button", {
                    type: "button",
                    class: "ocfp-lobster",
                    "data-lobster": lobster.id,
                    "aria-pressed": pressed ? "true" : "false",
                    "aria-label": lobster.name,
                    ...(full && !pressed ? { disabled: true } : {}),
                }, lobsterArt(lobster), h("span", {}, lobster.name));
                button.style.setProperty("--ocfp-lobster", lobster.shell);
                button.addEventListener("click", () => {
                    if (saving)
                        return;
                    const current = member.lobsterPreferences ?? [];
                    const next = current.includes(lobster.id)
                        ? current.filter((id) => id !== lobster.id)
                        : current.length >= LOBSTER_LIMIT
                            ? current
                            : [...current, lobster.id];
                    if (next.length === 0)
                        delete member.lobsterPreferences;
                    else
                        member.lobsterPreferences = next;
                    edited.add(selected);
                    const focus = lobster.id;
                    paintForm();
                    paintList();
                    form.querySelector(`[data-lobster="${focus}"]`)?.focus();
                });
                picker.append(button);
            }
            const lobsters = h("section", { class: "ocfp-people-group ocfp-lobster-picker" }, h("h3", {}, "Lobster companion"), h("p", { class: "ocfp-people-note" }, `Choose up to ${LOBSTER_LIMIT}. Click Save changes to save on this person's card, or preview the config patch.`), picker, unknown.length > 0 ? h("p", { class: "ocfp-people-note" }, `Saved, and not in this Lobsterdex: ${unknown.join(", ")}.`) : null);
            form.prepend(banner);
            form.append(identity, signIn, contact, lobsters, h("h3", { class: "ocfp-people-devices-title" }, "Network devices"), h("p", { class: "ocfp-people-note ocfp-people-wide" }, reservation));
            for (const device of member.devices) {
                const touch = () => edited.add(selected);
                form.append(h("fieldset", { class: "ocfp-device" }, h("legend", {}, device.label || "Device"), field("Device label", device.label, (value) => {
                    device.label = value;
                    touch();
                }), field("Hostname", device.hostname ?? "", (value) => {
                    if (value === "")
                        delete device.hostname;
                    else
                        device.hostname = value;
                    touch();
                }), field("MAC", device.primaryMac, (value) => {
                    device.primaryMac = value;
                    touch();
                }), field("Reserved IP", device.reservation?.address ?? "", (value) => {
                    touch();
                    if (value === "") {
                        delete device.reservation;
                        return;
                    }
                    device.reservation = { address: value, source: device.reservation?.source ?? "operator", ...(device.reservation?.network !== undefined ? { network: device.reservation.network } : {}) };
                }), field("Shared with", device.sharedWith.join(", "), (value) => {
                    device.sharedWith = value.split(",").map((part) => part.trim().toLowerCase()).filter((part) => part !== "");
                    touch();
                })));
            }
        };
        const paintList = () => {
            list.replaceChildren(...members.map((member, index) => {
                const companion = applyLobsterChoices(member.lobsterPreferences)[0];
                const avatar = h("span", { class: "ocfp-people-avatar", "aria-hidden": "true" }, member.displayName.slice(0, 1).toUpperCase());
                if (companion)
                    avatar.append(lobsterArt(companion));
                const online = isOnline(member);
                const button = h("button", { type: "button", class: "ocfp-person", "aria-label": `Open ${member.displayName}'s profile` }, avatar, h("strong", {}, member.displayName), ...(online ? [h("span", { class: "ocfp-presence-dot", role: "img", "aria-label": "Online", title: "Online in OpenClaw" })] : []), h("span", { class: "ocfp-people-role" }, member.role), h("span", { class: "ocfp-people-note" }, companion ? companion.name : (member.aliases ?? []).join(", ") || "No aliases"), h("span", { class: "ocfp-people-status" }, member.gatewayProfileId ? "OpenClaw connected" : member.login ? "Proxy login configured" : "Roster only", " · ", member.discordId ? "Discord linked" : "No Discord", ` · ${member.devices.length} devices`), ...(edited.has(index) ? [h("span", { class: "ocfp-people-dirty" }, "Edited")] : []));
                if (member.color)
                    button.style.setProperty("--ocfp-person-color", member.color);
                button.addEventListener("click", () => {
                    selected = index;
                    profileOpen = true;
                    paintForm();
                    syncView();
                    back.focus();
                });
                return button;
            }));
        };
        const back = h("button", { type: "button", class: "ocfp-btn ocfp-people-back" }, "← Everyone");
        const add = h("button", { type: "button", class: "ocfp-btn ocfp-people-add", disabled: demo }, "Add person");
        add.addEventListener("click", () => {
            const bytes = crypto.getRandomValues(new Uint8Array(16));
            const id = `person-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
            selected = members.length;
            members.push({ id, displayName: "", role: "guest", reminders: "off", devices: [] });
            newMembers.add(id);
            edited.add(selected);
            profileOpen = true;
            paintForm();
            syncView();
            form.querySelector('input[aria-label="Name"]')?.focus();
        });
        back.addEventListener("click", () => {
            if (saving)
                return;
            const member = members[selected];
            if (member && newMembers.has(member.id)) {
                newMembers.delete(member.id);
                linkEdits.delete(member.id);
                members.splice(selected, 1);
                const remaining = [...edited].filter((index) => index !== selected);
                edited.clear();
                for (const index of remaining)
                    edited.add(index > selected ? index - 1 : index);
                selected = 0;
            }
            profileOpen = false;
            form.replaceChildren();
            paintList();
            syncView();
            list.querySelector("button")?.focus();
        });
        const actions = h("div", { class: "ocfp-people-actions" });
        const syncView = () => {
            list.hidden = profileOpen;
            add.hidden = profileOpen;
            form.hidden = !profileOpen;
            back.hidden = !profileOpen;
            back.textContent = newMembers.has(members[selected]?.id ?? "") ? "Discard new person" : "← Everyone";
            actions.hidden = !profileOpen;
        };
        const save = h("button", { type: "button", class: "ocfp-btn ocfp-btn-today", ...(demo ? { disabled: true } : {}) }, "Save changes");
        const preview = h("button", { type: "button" }, "Preview patch");
        const migrate = h("button", { type: "button" }, "Preview id migration");
        const setSaving = (busy) => {
            saving = busy;
            for (const control of form.querySelectorAll("input, select, button, fieldset")) {
                if (busy) {
                    control.setAttribute("disabled", "");
                }
                else if (control.hasAttribute("data-lobster")) {
                    const member = members[selected];
                    const savedSet = new Set(member?.lobsterPreferences ?? []);
                    const isFull = (member?.lobsterPreferences ?? []).length >= LOBSTER_LIMIT;
                    const id = control.getAttribute("data-lobster") ?? "";
                    if (isFull && !savedSet.has(id))
                        control.setAttribute("disabled", "");
                    else
                        control.removeAttribute("disabled");
                }
                else {
                    control.removeAttribute("disabled");
                }
            }
            for (const button of [back, preview, migrate]) {
                if (busy)
                    button.setAttribute("disabled", "");
                else
                    button.removeAttribute("disabled");
            }
            if (busy || demo)
                save.setAttribute("disabled", "");
            else
                save.removeAttribute("disabled");
        };
        save.addEventListener("click", () => {
            if (saving || demo)
                return;
            const targets = edited.size > 0 ? [...edited] : [selected];
            const edits = targets.flatMap((index) => {
                const member = members[index];
                return member === undefined ? [] : [editWithLink(member)];
            });
            if (edits.length === 0)
                return;
            setSaving(true);
            result.textContent = `Saving ${edits.length} ${edits.length === 1 ? "card" : "cards"}…`;
            void host.request(DIRECTORY_PREVIEW_METHOD, { op: "edit", edits, save: true }).then((body) => {
                if (disposed)
                    return;
                setSaving(false);
                if (body?.ok === false) {
                    result.textContent = body.error ?? "That change was not accepted.";
                    return;
                }
                if (Array.isArray(body?.members)) {
                    members.splice(0, members.length, ...body.members.map(memberDraft));
                    savedLogins.clear();
                    for (const member of members)
                        savedLogins.set(member.id, member.login);
                    edited.clear();
                    linkEdits.clear();
                    newMembers.clear();
                    paintList();
                    paintForm();
                    syncView();
                }
                result.textContent = body?.note ?? "Saved roster changes to the Gateway config.";
            }, () => {
                if (disposed)
                    return;
                setSaving(false);
                result.textContent = "The changes could not be saved.";
            });
        });
        preview.addEventListener("click", () => {
            const targets = edited.size > 0 ? [...edited] : [selected];
            const edits = targets.flatMap((index) => {
                const member = members[index];
                return member === undefined ? [] : [editWithLink(member)];
            });
            if (edits.length === 0)
                return;
            result.textContent = `Checking ${edits.length} ${edits.length === 1 ? "card" : "cards"}…`;
            void host.request(DIRECTORY_PREVIEW_METHOD, { op: "edit", edits }).then((body) => {
                if (disposed)
                    return;
                if (body?.ok === false) {
                    result.textContent = body.error ?? "That change was not accepted.";
                    return;
                }
                result.textContent = [body?.note ?? persistence, body?.changed ? (body.patch ?? "") : ""].filter((line) => line !== "").join("\n\n");
            }, () => {
                if (!disposed)
                    result.textContent = "The patch could not be checked.";
            });
        });
        migrate.addEventListener("click", () => {
            result.textContent = "Checking ids…";
            void host.request(DIRECTORY_PREVIEW_METHOD, { op: "materialize" }).then((body) => {
                if (disposed)
                    return;
                if (body?.ok === false) {
                    result.textContent = body.error ?? "The migration was not accepted.";
                    return;
                }
                result.textContent = [body?.note ?? persistence, body?.changed ? (body.patch ?? "") : ""].filter((line) => line !== "").join("\n\n");
            }, () => {
                if (!disposed)
                    result.textContent = "The migration could not be checked.";
            });
        });
        paintList();
        paintForm();
        if (!demo && host.connection.connected && members.some((member) => Boolean(member.gatewayProfileId))) {
            void host.request("system-presence", {}).then((presence) => {
                if (disposed || !host.connection.connected)
                    return;
                onlineProfiles = onlineProfileIds(presence);
                paintList();
                const member = members[selected];
                const status = form.querySelector("[data-ocfp-profile-status]");
                if (member && status?.textContent?.startsWith("OpenClaw profile connected")) {
                    status.textContent = isOnline(member) ? "OpenClaw profile connected · Online." : "OpenClaw profile connected.";
                }
            }, () => {
                if (!disposed)
                    onlineProfiles = new Set();
            });
        }
        actions.append(save, preview, migrate);
        syncView();
        section.replaceChildren(h("div", { class: "ocfp-masthead" }, h("div", {}, h("p", { class: "ocfp-kicker" }, "Family · a place for everyone"), h("h2", { class: "ocfp-title" }, "People"), h("p", { class: "ocfp-subtitle" }, "All your people, together in one place."))), h("p", { class: "ocfp-people-note" }, delivery), h("p", { class: "ocfp-people-note" }, persistence), h("p", { class: "ocfp-people-note" }, reservation), ...(demo ? [h("p", { class: "ocfp-people-note" }, "Demo mode shows the sample family. Turn demo off before previewing a roster patch.")] : []), add, list, back, form, actions, result);
    };
    load();
    let connected = host.connection.connected;
    let writable = host.connection.canWrite;
    let admin = host.connection.canAdmin;
    const stop = host.subscribe(() => {
        if (connected === host.connection.connected && writable === host.connection.canWrite && admin === host.connection.canAdmin)
            return;
        connected = host.connection.connected;
        writable = host.connection.canWrite;
        admin = host.connection.canAdmin;
        load();
    });
    const dispose = () => {
        if (disposed)
            return;
        disposed = true;
        stop();
    };
    initial.signal.addEventListener("abort", dispose, { once: true });
    return { dispose };
}
