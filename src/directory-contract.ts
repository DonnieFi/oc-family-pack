import type { DirectoryMember } from "./directory.ts";

/** Gateway methods for the People page. The page bundle imports this file only. */
export const DIRECTORY_METHOD = "family.directory";
export const DIRECTORY_PREVIEW_METHOD = "family.directory.preview";
export const PROXY_PASSWORD_METHOD = "family.directory.resetProxyPassword";
export const PEOPLE_PAGE_ID = "people";

/**
 * Saving writes the updated roster to `plugins.entries["oc-family-pack"].config.members`.
 * You can also preview a patch and apply it with `openclaw config patch --stdin --dry-run`, then again without `--dry-run`.
 */
export const DIRECTORY_PERSISTENCE =
  "Save changes writes the roster to the Gateway config. Preview patch does not write the Gateway config; apply it with `openclaw config patch --stdin --dry-run`, then again without `--dry-run`.";

export const DIRECTORY_SAVED_NOTE = "Saved roster changes to the Gateway config.";

export const DIRECTORY_MIGRATED_NOTE =
  "Saved member and device ids to the Gateway config. Calendar owners and reminder history keep those same ids.";

/** Discord is the only delivery path in this version. */
export const DELIVERY_NOTE =
  "This version sends reminders and briefs through Discord. Email and phone are stored on the contact card and are not delivery routes.";

/** A reservation is config. Nothing here talks to a router. */
export const RESERVATION_NOTE = "A reserved address is stored on the device. Saving it does not change the router.";

/** The edit the preview method applies. Devices are sent in full so a field change does not drop a MAC. */
export function editFrom(member: DirectoryMember): Record<string, unknown> {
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

/** Include only changed values and their originals for conflict detection at save time. */
export function changedFields(original: DirectoryMember, draft: DirectoryMember, link?: string | null) {
  const before = { ...editFrom(original), gatewayProfileId: original.gatewayProfileId ?? null } as Record<string, unknown>;
  const after = editFrom(draft);
  if (link !== undefined) after.gatewayProfileId = link;
  const expected: Record<string, unknown> = {};
  const edit: Record<string, unknown> = { id: draft.id, expected };
  for (const [key, value] of Object.entries(after)) {
    if (JSON.stringify(value) === JSON.stringify(before[key])) continue;
    edit[key] = value;
    expected[key] = before[key];
  }
  return edit;
}

export function validProxyPassword(value: string): boolean {
  return Array.from(value).length >= 12 && new TextEncoder().encode(value).length <= 72 && !/[\u0000-\u001f\u007f]/u.test(value);
}

export function validCaddyPassword(value: string): boolean {
  return validProxyPassword(value) && value === value.trim();
}
