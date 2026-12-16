// What members see when they check in and out in Discord. Private messages are replaced as the member's state changes;
// Discord removes them when the app reloads, so /outreach-checkin always rebuilds the current one.
import { instantToCivil } from "@lancerlogin/module-sdk";
import type { D1Database, DiscordFormReply, DiscordModuleActionHandler, DiscordReply } from "@lancerlogin/module-sdk/api";
import { HttpError } from "@lancerlogin/module-sdk/api";
import { displayDate, displayTime, parseDiscordTime, shortDate } from "../shared/outreach-discord-time.ts";
import { outreachReportText, outreachReportUnlinked } from "../shared/outreach-discord-report.ts";
import { type CheckInEvent, type CheckOut, discardCheckIn, eventsOn, finishCheckIn, type OpenCheckIn, openCheckIns, outreachTimeZone, readCheckInSettings, roundedLocalTime, startCheckIn } from "./outreach-check-in.ts";
import { buttonState, cardColors, entryCard, reportButton, shownTitle, unfinishedButton } from "./outreach-discord-cards.ts";

type Reply = string | DiscordReply | DiscordFormReply;
const checkInOff = "Discord check-in is turned off. Use /outreach-submit to log hours.";
const checkInGone = "That check-in is already finished or isn't yours. Run /outreach-checkin to see where you are.";

/** Replace the message a button was on. Text and forms are answered beside it. */
const replace = (reply: Reply): Reply => typeof reply === "string" || "form" in reply ? reply : { ...reply, update: true };
const clock = (milliseconds: number, timeZone: string) => displayTime(instantToCivil(milliseconds, timeZone).time.slice(0, 5));

/** An Event as today's message and the channel post show it. */
export function eventCard(event: CheckInEvent, note?: string) {
  const place = outreachReportText(event.location ?? "", 200); const times = event.startLocal && event.endLocal ? `, ${displayTime(event.startLocal)} to ${displayTime(event.endLocal)}` : "";
  return { title: shownTitle(event), description: [`Today${times}`, place].filter(Boolean).join("\n"), color: cardColors.report, ...(note ? { footer: note } : {}) };
}

function todayMessage(events: readonly CheckInEvent[]): Reply {
  const usable = events.filter((event) => buttonState(event.id));
  if (!usable.length) return "There is no Outreach event today. Use /outreach-submit to log hours for another day.";
  if (usable.length === 1) return { card: eventCard(usable[0]!), rows: [{ buttons: [{ action: "check-in", state: usable[0]!.id, label: "Check in", style: "success" }] }] };
  return { card: { title: "Which event are you at?", color: cardColors.report }, rows: [{ dropdown: { action: "check-in-choose", placeholder: "Choose an event to check in", choices: usable.map((event) => ({ label: shownTitle(event), value: event.id, ...(event.startLocal ? { description: `Starts at ${displayTime(event.startLocal)}` } : {}) })) } }] };
}

function checkedInMessage(open: OpenCheckIn, timeZone: string, older: boolean): DiscordReply {
  return {
    card: { title: `Checked in at ${clock(open.checkedInMs, timeZone)}`, description: shownTitle(open), color: cardColors.done, footer: "Check out when you leave. If this message is gone, run /outreach-checkin again." },
    rows: [{ buttons: [{ action: "check-out", state: open.id, label: "Check out", style: "primary" }, ...(older ? [unfinishedButton] : [])] }],
  };
}

const unfinishedActions = (open: OpenCheckIn) => [{ action: "end-time", state: open.id, label: "Enter end time", style: "primary" as const }, { action: "not-there", state: open.id, label: "I wasn't there" }];

function forgottenMessage(open: OpenCheckIn, timeZone: string, today: boolean): DiscordReply {
  return {
    card: { title: "You didn't check out", description: shownTitle(open), color: cardColors.waiting, fields: [{ name: "Date", value: displayDate(open.serviceDate), inline: true }, { name: "Checked in", value: clock(open.checkedInMs, timeZone), inline: true }], footer: "No hours are logged until you enter when you left." },
    rows: [{ buttons: [...unfinishedActions(open), ...(today ? [{ action: "check-in-view", state: "today", label: "Check in for today" }] : [])] }],
  };
}

/** Where a member is now: checked in, left with an unfinished check-in, or ready to check in. */
export async function checkInView(db: D1Database, account: string, now: number, focus: "current" | "older" | "today" = "current"): Promise<Reply> {
  const timeZone = await outreachTimeZone(db); const today = instantToCivil(now, timeZone).date;
  const [settings, member, open, events] = await Promise.all([
    readCheckInSettings(db), db.prepare("SELECT id FROM members WHERE installation_id='primary' AND discord_user_id=? AND active=1").bind(account).first<{ id: string }>(), openCheckIns(db, account), eventsOn(db, today),
  ]);
  if (!member) return outreachReportUnlinked;
  const current = open.find((item) => item.serviceDate === today); const older = open.filter((item) => item.serviceDate !== today);
  if (older.length && (focus === "older" || focus === "current" && !current)) return forgottenMessage(older[0]!, timeZone, !current && settings.enabled && events.length > 0);
  if (current) return checkedInMessage(current, timeZone, older.length > 0);
  return settings.enabled ? todayMessage(events) : checkInOff;
}

async function checkIn(db: D1Database, account: string, activityId: string, now: number): Promise<Reply> {
  const today = instantToCivil(now, await outreachTimeZone(db)).date;
  const recorded = await startCheckIn(db, account, activityId, today, now); const state = await checkInView(db, account, now, "today");
  // Nothing recorded means already checked in, check-in turned off, or an old message. The current state explains the first
  // two; a click on another day's message needs saying, so it is not mistaken for a check-in.
  if (recorded || typeof state === "string" || (await eventsOn(db, today)).some((event) => event.id === activityId)) return state;
  return (await openCheckIns(db, account)).some((open) => open.serviceDate === today) ? state : "That event isn't today, so you weren't checked in. Run /outreach-checkin to see today's.";
}

async function finish(db: D1Database, account: string, open: OpenCheckIn, end: CheckOut, notes: string, interactionId: string, timeZone: string, now: number): Promise<Reply> {
  try {
    const saved = await finishCheckIn(db, { channel: "discord", discordUserId: account }, open, end, notes, `discord:${interactionId}`, timeZone, now);
    const today = instantToCivil(now, timeZone).date; const unfinished = (await openCheckIns(db, account)).some((item) => item.serviceDate !== today);
    return entryCard({ id: saved.id, title: open.title, serviceDate: open.serviceDate, startLocal: saved.startLocal, endLocal: saved.endLocal, timing: "clock", durationMinutes: saved.durationMinutes }, "Hours logged", { footer: "Times are rounded to the nearest 5 minutes.", unfinished });
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) throw error;
    // A second click on Check out finds the hours already logged; saying "still checked in" would be wrong.
    if (!(await openCheckIns(db, account)).some((item) => item.id === open.id)) return checkInGone;
    return { card: { title: "Hours not logged", description: `${error.message}\nYour check-in to ${shownTitle(open)} is still open.`, color: cardColors.refused }, rows: [{ buttons: unfinishedActions(open) }] };
  }
}

async function checkOut(db: D1Database, account: string, find: (open: OpenCheckIn) => boolean, interactionId: string, now: number, missing: string): Promise<Reply> {
  const timeZone = await outreachTimeZone(db); const today = instantToCivil(now, timeZone).date;
  const matches = (await openCheckIns(db, account)).filter(find); const open = matches.find((item) => item.serviceDate === today) ?? matches[0];
  if (!open) return missing;
  // After the Event's day, now is not when they left.
  if (open.serviceDate !== today) return forgottenMessage(open, timeZone, false);
  return finish(db, account, open, { atMs: now }, "", interactionId, timeZone, now);
}

const ownCheckIn = async (db: D1Database, account: string, id: string) => (await openCheckIns(db, account)).find((item) => item.id === id);

export const outreachCheckInActions: Readonly<Record<string, DiscordModuleActionHandler>> = Object.freeze({
  // On the member's own messages, which change in place.
  "check-in": async (db, action, now) => replace(await checkIn(db, action.discordUserId, action.state, now)),
  "check-in-choose": async (db, action, now) => replace(await checkIn(db, action.discordUserId, action.values[0] ?? "", now)),
  "check-in-view": async (db, action, now) => replace(await checkInView(db, action.discordUserId, now, action.state === "older" ? "older" : "today")),
  "check-out": async (db, action, now) => replace(await checkOut(db, action.discordUserId, (open) => open.id === action.state, action.interactionId, now, checkInGone)),
  // On the channel post, which everyone shares: the answer is private and the post stays as it is.
  "event-check-in": (db, action, now) => checkIn(db, action.discordUserId, action.state, now),
  "event-check-out": (db, action, now) => checkOut(db, action.discordUserId, (open) => open.activityId === action.state, action.interactionId, now, "You aren't checked in to this event."),
  "end-time": async (db, action) => {
    const open = await ownCheckIn(db, action.discordUserId, action.state);
    if (!open) return checkInGone;
    const when = `, ${shortDate(open.serviceDate, open.serviceDate)}, from ${displayTime(roundedLocalTime(open.checkedInMs, await outreachTimeZone(db)))}`; const title = shownTitle(open); const room = 100 - when.length;
    return { form: { action: "finish-check-in", state: open.id, title: "Finish your check-in", fields: [
      { id: "end", kind: "text", label: "When did you leave?", description: `${title.length > room ? `${title.slice(0, room - 1)}…` : title}${when}`, placeholder: "12:00 PM", maximum: 8 },
      { id: "notes", kind: "text", label: "Notes for Staff", description: "Optional. Only Staff see this.", placeholder: "What you helped with", long: true, required: false, maximum: 4000 },
    ] } };
  },
  "finish-check-in": async (db, action, now) => {
    const open = await ownCheckIn(db, action.discordUserId, action.state);
    if (!open) return checkInGone;
    const endLocal = parseDiscordTime(action.fields.end ?? "");
    if (!endLocal) return "Write the time with AM or PM, such as 12:00 PM. Nothing was logged; click Enter end time to try again.";
    return replace(await finish(db, action.discordUserId, open, { local: endLocal }, action.fields.notes?.trim() ?? "", action.interactionId, await outreachTimeZone(db), now));
  },
  "not-there": async (db, action, now) => {
    const open = await ownCheckIn(db, action.discordUserId, action.state);
    if (!open || !await discardCheckIn(db, { channel: "discord", discordUserId: action.discordUserId }, open, now)) return checkInGone;
    return { update: true, card: { title: "Check-in removed", description: shownTitle(open), color: cardColors.report, footer: "No hours were logged." }, rows: [{ buttons: [reportButton] }] };
  },
});
