# FAQ

## Why does weather only work in Canada?

Weather comes from the Environment Canada city page API
(`api.weather.gc.ca`). It needs no API key and gives both current conditions
and a written forecast. It only covers Canadian locations. Elsewhere the card
says so instead of showing stale or wrong data. Other providers may come later.

## Why gog for calendars?

[gog](https://github.com/openclaw/gogcli) already handles Google OAuth and token
refresh on the Gateway host. Reusing it means the plugin stores no Google
credentials of its own. The plugin uses gog's default account; if `gog auth list`
holds several, make the family calendars available on that account. It runs
`gog calendar events <id> --from ... --to ... --json` once per configured
calendar, with a 20 second timeout and no shell. Adding, changing, moving, and
deleting an event use that same sign-in.

If gog is missing or not signed in, the Family page shows the next step. With
no people yet, that step is `openclaw family setup`. When calendars are not
connected, it is `openclaw family gog`. If the Gateway runs as a service
without your shell `PATH`, set `gogPath` to the full path of the binary.

## Why doesn't the Family page appear?

Family is a native Control UI page, so it needs three things:

- The plugin is installed and enabled, and the Gateway has restarted since.
- **Settings → Labs → Custom plugin UI** is on
  (`gateway.controlUi.experimental.customPlugins: true`). It is off by default.
- The Control UI is open over HTTPS or on `http://127.0.0.1` / `http://localhost`.
  Native plugin assets use secure cookies, so plain HTTP on a LAN address
  cannot load the page. For phones, use LAN mode. Caddy serves the Family
  page over HTTPS on your home network (`openclaw family access lan`).

Then **Family** appears in the sidebar. The page lives at
`/plugin?plugin=oc-family-pack&id=family` under your Control UI URL.

## Can I install it straight from Git?

Yes. `openclaw plugins install git:https://github.com/DonnieFi/oc-family-pack.git`
clones the repository and installs its dependencies, but it does not run a
build. The repository therefore ships the compiled `dist/` folder, and the
installer asks you to accept the plugin's capabilities first.

## Where does my family data go?

On a live Gateway, gog runs on that host and reads and writes Google Calendar.
The Control UI renders the week, and each page load requests the week. Calendar data can come from the cache until it expires or a change invalidates it.
Demo mode (`demo: true`) does not read real calendars. It shows a sample week.

The plugin also keeps a SQLite database on the Gateway host at
`$OPENCLAW_STATE_DIR/plugins/oc-family-pack/oc-family-pack.sqlite`. When
`OPENCLAW_STATE_DIR` is unset, that path is under `~/.openclaw`. The file holds:

- which schema updates have run
- an append-only log of calendar write outcomes
- an append-only log of brief and reminder delivery attempts
- each person's reminder-mode changes (`dm`, `channel`, or `off`). The latest change wins.

The page never shows the stored delivery target. It shows a sentence such as
"Daily brief sent."

Weather sends a box around your configured coordinates to Environment Canada.
If you set a collection calendar, the plugin fetches that link. The page loads
no fonts, scripts, or images from other sites.

## Does uninstall delete the family database?

No. Uninstall removes the plugin config and the installed copy of the code.
The database stays where it is, so a later install sees the same data. You
re-enter the config and enable the plugin again.

To delete the data, uninstall first, then remove the directory:

```bash
rm -rf "${OPENCLAW_STATE_DIR:-$HOME/.openclaw}/plugins/oc-family-pack"
```

## Why does `openclaw plugins pack` fail?

Pack builds one archive file. The family store loads `dist/store-worker.js`
next to the main plugin file, and pack rejects that layout, so a pack artifact
does not run. A git install or an npm install keeps both files and works.

## Is the calendar read-only?

No. The page and chat can add, change, move, and delete events.

A write from the page needs `operator.write`. The kid role does not have it, so
a kid cannot change events on the page. In Discord, a kid can change their own
personal calendar. A shared calendar or a school calendar waits for a parent.
A calendar the kid cannot read is refused before an approval.

Undo is not available. A change that already went through is not undone from
the page or from chat.

Chores are later. They are not in this version.

## Why does one appointment have two parent tags?

Two parents can enter the same timed appointment on their own personal calendars. Family Pack combines an unambiguous pair with matching titles, start and end times and compatible locations. Both original entries remain in Google Calendar. A title like **Riley dentist** adds Riley as a participant. A place name like **Meeting at Jordan Park** does not add Jordan. Use a participant override to correct a particular source event.

## Who can see the Family page?

Anyone signed in with `operator.read` — or a session-only Multiplayer role with
`operator.sessions.write` — can open Family week, Today, and delivery status
once custom plugin UI is on. What they see is always scoped on the server.

Parents, and the shared-token owner, see every calendar. Everyone sees shared
calendars. A school or personal calendar also goes to its owners when that
person is a member and not a guest. Guests, and people who are not on the
roster, see shared calendars only.

The member chips filter the week in the view. They are not a privacy control. A calendar that
even parents should not see does not belong in the config. A kid who is signed in sees
classes on school calendars they own. Pressing a chip does not grant that.

An appointment on someone else's calendar is also shown to a household member
when a clear title such as **Riley dentist** names them or a calendar invitation matches their email. A private appointment can then show its title, time and location. The calendar itself stays hidden,
and the event is not copied or turned into an invitation. A name that matches
two people is left unset until the config confirms one of them.

A shared school calendar can still mix a notice for every owner with a class
for one student. `audienceRules` picks the title. The first match wins, so the
narrower rule goes first. A rule only keeps people who already own that
calendar. Everyone else on the roster does not gain the event.

Family chat only offers the household agent. On a shared Gateway set `agentId` before upgrading. View invitations in OpenClaw’s sessions list.


## When do briefs and reminders go out?

This version posts them through Discord, using OpenClaw's existing bot. The
Family page works without Discord. There is no messaging-service picker.

The daily brief goes to the summary channel at 07:00 household time, until
noon. The weekly brief goes out Sunday at 20:00, until Monday noon. Both
require `summaryChannel`. Without it, they stay off.

A morning parent DM, an after-school post, and a weekend preview are separate
optional times. Each stays off until that time is set. The weekend preview
runs on Friday unless you set another day. `openclaw family setup` lists
those times, the Discord summary channel, and `garbageIcsUrl`. One that is
already set is Done. skip in `openclaw family setup --guide` leaves it off.

Reminders fire the lead time before a timed event, 15 minutes if you leave
that unset. Quiet hours default to 22:00–07:00. A reminder that comes due
during quiet hours waits, and goes out in the hour after they end. All-day
events are not reminders. Each person gets a direct message, a mention in the summary
channel, or nothing. Omitted means nothing, even when the person has a
Discord id. On Discord, `set_reminder_mode`
changes your own delivery. A parent can change someone else’s. A stored chat choice takes priority over the People default across restarts. Use the same tool to set it to off.

## Do the family commands change config?

Setup and LAN previews print patches. Saving a card in People writes the roster. The optional Windows install and confirmed Caddy password reset have separate effects described in [Household LAN](HOUSEHOLD-LAN.md). The gog sign-in flow can change calendar authorization.

## What can a kid ask?

A kid can ask what is on, whose class it is, what is due, when the bins go out, and what is urgent today. The answer comes from the calendars that kid can see.

Changing a shared calendar or a school calendar waits for a parent to approve it. A kid can change their own personal calendar. A calendar the kid cannot read is refused before an approval, so a parent has to make that change. Changing how someone else gets reminders also needs a parent.

A change that already went through is not undone from chat.

## Why can't I sign out?

LAN mode uses Caddy basic auth, which has no sign-out and no way to switch
accounts. A browser stays signed in as whoever used it first, until you clear
its saved data for this site. On a shared laptop, give each person their own
browser profile. If you want a sign-in page, sign-out or passkeys, upgrade to
Authelia.

## What is a family member?

A member is the household's record of a person, in `plugins.entries.oc-family-pack.config.members`. Only `name` is required. `id` is the household person id: an explicit `id`, otherwise the login, otherwise a lower-case slug of the name. Write the id down with `openclaw family setup --materialize-ids` before renaming someone or changing their login. `role` is `parent`, `kid`, or `guest`, and defaults to guest. Public roster responses replace email-shaped member IDs with stable opaque IDs. Optional fields are `haUserId`, `speakerId`, `profileId` (or `login`), `gatewayProfileId`, `aliases`, `email`, `phone`, `color`, `discordId`, `reminders` (`dm`, `channel`, or `off`), and `devices`. `displayName` is the older spelling of `name` and still loads.

`profileId` and `login` are the sign-in username, lower case, matched exactly to the trusted-proxy user. They are not the Gateway's internal profile id, and the login is never made up from the name. `gatewayProfileId` is that internal id, matched only when the host attests it on the connection. Someone with no login is not that person on the Family page unless a host-attested profile id matches; they still count in chat when their `discordId` matches. Setup's Members step stays To do until there is a parent. The chips on the Family page filter the week in the view. They do not add a person, and they are not identity. A kid sees their own classes because sign-in matches `profileId`. The fields and the steps are in [SETUP.md](SETUP.md).

## How does Family Pack integrate with OpenClaw Multiplayer?

Family Pack uses OpenClaw Multiplayer in four ways:

- **Profile linking in People:** Parents open a card in **People**, click **Choose OpenClaw profile** (or **Reload OpenClaw profiles** after a new sign-in), pick the person's native OpenClaw profile, and save it as `gatewayProfileId`. People suggests a unique email or display-name match without auto-linking.
- **Online presence:** Linked People cards show a live green online dot backed by OpenClaw's viewer-scoped `system-presence`, failing closed when presence is denied.
- **Native access presets.** `openclaw family access guest-preset` previews invite-only roles for a dedicated household agent. An administrator controls tool policy and assigns roles separately.
- **Session-only reads:** Household members with `operator.sessions.write` can read Family week, Today, and delivery status without needing broad `operator.read` access.

Creating or inviting a brand-new OpenClaw profile directly from inside People still waits on upstream OpenClaw enrollment hooks; invite or sign them in through OpenClaw first, then click **Reload OpenClaw profiles**.

## How do I add someone?

`openclaw family setup --parent alex --kid riley` prints a members patch and does not save it. Usernames are lower case: letters, numbers, dots, dashes, and underscores, up to 32 characters. `alex` is valid. `Alex Smith` is not. The display name becomes the username with the first letter capitalized. Someone already in the config is left unchanged. Pass `--guest sam` for a guest.

Apply it with `openclaw config patch --stdin --dry-run`, then again without `--dry-run`. The People page shows the same roster and lets a parent preview or save roster edits.

## Where do email and phone go?

An email can be stored on the member with `openclaw family setup --email alex=alex@example.com`. A phone can be stored as `phone` on the same member. Neither one sends mail or SMS. Sign-in is the `profileId` (or `login`). The week, briefs, and logs do not show the address or the number. The People page shows them to a parent, or to the shared owner in solo mode. `family_contact` can read one person's email and phone, and only for the operator. Reminders and briefs in this version go through Discord. A Discord user id goes in `discordId`, set with `openclaw family setup --discord alex=200000000000000001`. `--email person-id=address` finds that person by `id` even when the login is different. If the name matches more than one person, setup stops instead of guessing.

## How do I set a Discord user id?

Turn on Developer Mode, right-click the person, and Copy User ID. The id is 17 to 20 digits, not a mention. Pass `--discord NAME=ID` on `openclaw family setup`, alone or with the role flags. One id per person, for someone already in the family or added in the same command. The Family page never shows the id.

In LAN mode, setup also prints `users.linkChannelIdentity`. Run it after that person has signed in once. Replace `PROFILE_` with the Gateway profile id from `users.list`. Solo mode does not print it, because there is no per-person sign-in. Discord is how this version knows who "me" is in chat. The Family page works without Discord. The cutover from solo to LAN is in [HOUSEHOLD-LAN.md](HOUSEHOLD-LAN.md).

## Why does setup print a patch instead of saving?

`openclaw config patch` replaces a whole array. Setup copies the members you already have and appends the new ones, so a patch cannot drop someone by accident. You read it, dry-run it, then apply it.

`openclaw family gog` and `openclaw family access` also change nothing by themselves. gog never passes `--readonly`. `openclaw family access` reports solo or LAN, or prints steps.

## What does setup check?

Five lines, each Done or To do, then one next step.

- **Access mode.** `openclaw family access`.
- **Timezone.** Set `plugins.entries.oc-family-pack.config.timezone`, for example `America/Toronto`.
- **Location.** `lat` and `lon`. Weather is Canada only.
- **Members.** At least one parent. In LAN mode, at least one parent needs a configured sign-in. Proxy logins must be in `allowUsers` with matching Gateway scopes. Other members can stay roster-only.
- **Calendars.** `openclaw family gog`, then put calendar ids in config; every personal or school calendar needs an owner who is a parent or kid.
- **Agent.** When the Gateway has several agents, choose the household one explicitly with `openclaw family setup --agent HOUSEHOLD_AGENT_ID`. Review and apply the printed patch.

When all required steps are Done, no approval block is pending, and no id or LAN-mode warning remains, it prints "Everything is set up." A patch is not saved yet, so that run is not finished.

### Can speaker recognition unlock a personal calendar?

Only an authenticated Home Assistant user bound to the current Gateway conversation can receive member-specific voice reads. Set the unique HA user ID in People. A speaker label alone leaves the request at guest access, even immediately after a signed-in turn. Leave unmapped fields empty. The labels `unknown`, `unavailable` and `none` are reserved in both voice ID fields, regardless of case. Clear these placeholders before upgrading. Voice cannot write calendars or read contacts.
