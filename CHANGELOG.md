# Changelog

All notable changes to the LancerLogin Outreach plugin. Versions follow LancerLogin's release rules: stable `X.Y.Z`, beta `X.Y.Z-beta.N`. Full patch notes for each release are in [docs/releases](docs/releases/README.md).

## [1.6.1] - 2026-12-27

No visible changes. The LancerLogin-side tests the plugin carries now also accept Core 2.1.0-beta.26, which has a newer backup format and sets up Discord commands in stages. Works with the same Core releases as 1.6.0; no migration. [Release notes](docs/releases/v1.6.1.md).

## [1.6.0] - 2026-12-21

After an Admin changes a member's ID in LancerLogin, the public form and public correction requests find the member by a former ID, and by an ID typed in different capitals, on Core 2.1.0-beta.24 or later (module SDK 1.19.0). The form's member ID check still answers for current IDs only, so it never reveals who used to hold an ID. Works with the same Core releases as 1.5.1 and matches only current IDs on an older Core; no migration. [Release notes](docs/releases/v1.6.0.md).

## [1.5.1] - 2026-12-19

No visible changes. The plugin now carries its LancerLogin-side tests, including its browser tests, so they change together with the behaviour they test. Needs Core 2.1.0-beta.23 or later, the first release that can build a plugin carrying them; installations on that release or later receive this version as a module update. No migration. [Release notes](docs/releases/v1.5.1.md).

## [1.5.0] - 2026-12-17

Members can log hours from a Discord form, check in to and out of an event with `/outreach-checkin`, and ask for a correction by editing their entry's times. Staff see each correction as a before and after with the member's new total and approve it in one click; a Staff note is optional. A Discord correction request without a receipt, which could never be resolved, can now be. Needs Core 2.1.0-beta.21 or later (module SDK 1.17.0). Adds two migrations; backups use version 7. [Release notes](docs/releases/v1.5.0.md).

## [1.4.2] - 2026-12-14

On a computer, a day with exactly one activity in the **Activity calendar** opens that activity, as a one-meeting day does on the Dashboard. An Event that has started no longer offers publishing to Discord, which Discord would refuse; an Event already there can still be unpublished. The public participation form lists a reopened activity by date and title only, without "- reopened by Staff". Works with the same Core releases as 1.4.1; no migration. [Release notes](docs/releases/v1.4.2.md).

## [1.4.1] - 2026-11-28

The two switches under **Automatic activity publication** in **Settings > Modules > Outreach** name their saved state ("Automatic publishing to Discord is on" or "is off") instead of showing one fixed label. They still save as soon as they are changed. Works with the same Core releases as 1.4.0. [Release notes](docs/releases/v1.4.1.md).

## [1.4.0] - 2026-11-20

Members can run **`/outreach-report`** in Discord to privately see their own counted Outreach participation: hours, distinct activities and entries since the Outreach reporting start date (operational baseline), by activity type, with an all-time line (all-time totals when no start date is set), their 5 most recent entries with full receipt references for `/outreach-correction`, and how many correction requests are still open. It needs a Discord account linked to exactly one active roster member. No migration; Outreach backup version 5 and the supported LancerLogin Core range `>=2.1.0-beta.7 <3.0.0` (module SDK 1.5.0) are unchanged. See [v1.4.0](docs/releases/v1.4.0.md).

## [1.3.1] - 2026-11-20

In the **Create Outreach activity** and **Edit Outreach activity** dialogs, Tab now moves from the hour to the minutes to AM/PM in **Event start time** and **Event end time** instead of skipping ahead after a typed hour or minutes, and the **Outreach labels (optional)** checkboxes sit in a compact grid instead of one tall row each. No migration; Outreach backup version 5 and the supported LancerLogin Core range `>=2.1.0-beta.7 <3.0.0` (module SDK 1.5.0) are unchanged. See [v1.3.1](docs/releases/v1.3.1.md).

## [1.3.0] - 2026-11-06

Events can publish automatically to each destination on its own: **Settings > Outreach > General** replaces **Automatically publish Events** with **Publish Events to Discord automatically** and **Publish Events to Google Calendar automatically**, each disabled with a link to **Settings > Integrations** until that destination is set up. Installations that had automatic publication on get both switches on. An Event already published to a destination is updated there whenever it is edited, even with that switch off. **Publish upcoming Events** queues up to 100 active Events that have not ended yet to the destinations that are on, and is offered once when a switch is turned on. Saving or publishing an Event makes its first delivery attempt right away, and the queue delivers at most 5 a run, within the Workers Free plan's limits. Under each switch the card shows its deliveries waiting and needing another attempt, and the latest problem. Deliveries now retry like meeting calendar sync: a Discord permission error or rate limit stops that run's Discord deliveries, a rate limit waits what Discord asks for without counting an attempt, other failures retry with backoff up to an hour instead of giving up after 6 attempts, and a refusal that repeats, such as Discord's limit of 100 scheduled events, waits for **Retry**. An Event's publication menu says when a failed delivery retries. A first Discord delivery creates its event without listing the server's events first. The Discord publication button uses Discord's current logo. Adds migration 0002 and Outreach backup version 5.

Outreach has its own reporting start date (operational baseline). **Settings > Outreach > General** shows **Outreach reporting start date (operational baseline)**, which Outreach reports use for the Operational baseline period, separately from Attendance's date. It warns when the date is in the future. **Reporting window in days** now says it does not affect reports.

**Import CSV** on the Outreach page imports up to 200 activities of any type from a CSV file or pasted spreadsheet rows, with a preview of every row, as Core imports meetings: rows with a problem are listed and skipped, rows matching an existing activity can be skipped or updated, and imported Events are queued to the destinations whose automatic switch is on. See [Importing activities from CSV](README.md#importing-activities-from-csv). Supports LancerLogin Core `>=2.1.0-beta.7 <3.0.0` (module SDK 1.5.0) and does not install on Core 2.1.0-beta.6 or earlier. See [v1.3.0](docs/releases/v1.3.0.md).

## [1.2.0] - 2026-11-01

Members can log **Team support** and **Other service** time from the public form without a Staff-created activity: a service date and minutes, with no start or end time, counted right away and shown to Staff as **Duration only**. A team a member adds is checked with FIRST through LancerLogin's shared FIRST connection, which fills in its name, and is marked **Added by a member** in **Settings > Outreach > Supported teams** until Staff mark it reviewed. The public form no longer has a Staff sign in link. Adds migration 0001 and Outreach backup version 4. Supports LancerLogin Core `>=2.1.0-beta.3 <3.0.0` (module SDK 1.2.0). See [v1.2.0](docs/releases/v1.2.0.md).

## [1.1.0] - 2026-10-28

Other plugins, such as Guest Visits, can record team support in Outreach through the `hour-tracking.team-support` interface once an Administrator grants access: find or add a supported team and create its Team Support activity. Supports LancerLogin Core `>=2.0.0-beta.15 <3.0.0` (module SDK 1.1.0). See [v1.1.0](docs/releases/v1.1.0.md).

## [1.0.0] - 2026-10-26

This first standalone release packages Outreach Participation as LancerLogin's first official module plugin. Supports LancerLogin Core `>=2.0.0-beta.11 <3.0.0`. See [v1.0.0](docs/releases/v1.0.0.md).
