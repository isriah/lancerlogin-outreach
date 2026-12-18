import { addCalendarDays, instantToCivil } from "@lancerlogin/module-sdk";
import type { D1Database } from "@lancerlogin/module-sdk/api";
import { HttpError } from "@lancerlogin/module-sdk/api";
import type { DiscordFormReply, DiscordModuleActionHandler, DiscordModuleAutocompleteHandler, DiscordModuleInteraction, DiscordModuleInteractionHandler, DiscordReply } from "@lancerlogin/module-sdk/api";
import { submitOutreachEntry } from "./outreach-entries.ts";
import { requestOutreachCorrection } from "./outreach-review.ts";
import { openCheckIns, outreachTimeZone } from "./outreach-check-in.ts";
import { buttonState, cardColors, type CardEntry as Entry, entryCard, entryTimes, shownTitle, unfinishedButton } from "./outreach-discord-cards.ts";
import { checkInView, outreachCheckInActions } from "./outreach-discord-check-in.ts";
import { displayDate, displayTime, parseDiscordTime, shortDate } from "../shared/outreach-discord-time.ts";
import { outreachDiscordReport, outreachReportHours, outreachReportUnlinked, type OutreachReportEntry, type OutreachReportTotals } from "../shared/outreach-discord-report.ts";

type Activity = { id: string; title: string; serviceDate: string };

function commandOptions(interaction: DiscordModuleInteraction, allowed: readonly string[]) {
  const values = new Map<string, string>();
  const options = interaction.data?.options ?? [];
  if (!Array.isArray(options) || options.length > allowed.length) throw new HttpError(400, "This Outreach command is malformed. Try it again.");
  for (const option of options) {
    if (!option || typeof option.name !== "string" || typeof option.value !== "string" || !allowed.includes(option.name) || values.has(option.name)) throw new HttpError(400, "This Outreach command is malformed. Try it again.");
    values.set(option.name, option.value.trim());
  }
  return values;
}

function discordUserId(interaction: DiscordModuleInteraction) {
  const value = interaction.member?.user?.id ?? interaction.user?.id;
  if (typeof value !== "string" || !/^\d{10,24}$/.test(value)) throw new HttpError(400, "Use this command from a linked Discord account.");
  return value;
}

function linkedIdentity(interaction: DiscordModuleInteraction) {
  const value = discordUserId(interaction);
  if (typeof interaction.id !== "string" || !/^\d{10,24}$/.test(interaction.id)) throw new HttpError(400, "This Discord request cannot be confirmed. Try the command again.");
  return { discordUserId: value, idempotencyKey: `discord:${interaction.id}` };
}


/** The activity a member named by its reference or exact title. A title several dated activities share means today's. */
async function namedActivity(db: D1Database, reference: string, today: string): Promise<Activity> {
  const result = await db.prepare(`SELECT id,title,service_date AS serviceDate FROM hours_activities
    WHERE installation_id='primary' AND archived=0 AND (id=? OR title=? COLLATE NOCASE) ORDER BY (id=?) DESC,(service_date=?) DESC,id LIMIT 3`).bind(reference, reference, reference, today).all<Activity>();
  const matches = result.results ?? [];
  const exact = matches.filter((activity) => activity.id === reference);
  const todays = matches.filter((activity) => activity.serviceDate === today);
  const chosen = exact.length ? exact : todays.length ? todays : matches;
  if (chosen.length !== 1) throw new HttpError(400, "Choose one eligible dated activity using its reference or exact title.");
  return chosen[0]!;
}

/** Discord's limits: 25 suggestions, and 100 characters for the text of each. */
const suggestedActivities = 25;
const suggestionLength = 100;

/** "Library Demo · Today" or "Library Demo · Dec 15", with the year when it is not this one. A long title is cut so the date always shows. */
function suggestionName(activity: Activity, today: string, date = activity.serviceDate === today ? "Today" : shortDate(activity.serviceDate, today)) {
  const title = activity.title.replace(/\s+/g, " ").trim() || "Untitled activity"; const room = suggestionLength - date.length - 3;
  return `${title.length > room ? `${title.slice(0, room - 1)}…` : title} · ${date}`;
}

type Loggable = { timeZone: string; today: string; activities: (Activity & { mode: string })[] };
/**
 * The activities a linked member may log now, by title: inside the reporting window or reopened, never archived or in the
 * future. Today's Events come first, then the newest. Undefined for an account that is not linked to exactly one active
 * member.
 */
async function loggableActivities(db: D1Database, account: string, search: string, now: number): Promise<Loggable | undefined> {
  const settings = await db.prepare(`SELECT e.reporting_days AS reportingDays,s.time_zone AS timeZone FROM hours_entry_settings e JOIN organization_settings s ON s.installation_id=e.installation_id
    WHERE e.installation_id='primary' AND (SELECT COUNT(*) FROM members WHERE installation_id='primary' AND discord_user_id=?)=1
      AND EXISTS(SELECT 1 FROM members WHERE installation_id='primary' AND discord_user_id=? AND active=1)`).bind(account, account).first<{ reportingDays: number; timeZone: string }>();
  if (!settings) return undefined;
  const today = instantToCivil(now, settings.timeZone).date; const earliest = addCalendarDays(today, 1 - Number(settings.reportingDays));
  const result = await db.prepare(`SELECT a.id,a.title,a.service_date AS serviceDate,a.mode FROM hours_activities a
    WHERE a.installation_id='primary' AND a.archived=0 AND a.service_date<=? AND instr(lower(a.title),lower(?))>0
      AND (a.service_date>=? OR EXISTS(SELECT 1 FROM hours_reopen_windows w WHERE w.installation_id='primary' AND w.revoked=0 AND w.starts_ms<=? AND w.expires_ms>? AND (w.activity_id IS NULL OR w.activity_id=a.id)))
    ORDER BY (a.service_date=? AND a.mode='event') DESC,a.service_date DESC,a.title COLLATE NOCASE,a.id LIMIT ?`).bind(today, search, earliest, now, now, today, suggestedActivities).all<Activity & { mode: string }>();
  return { timeZone: settings.timeZone, today, activities: result.results ?? [] };
}

/** Suggestions for the activity option of /outreach-submit. The value is the activity's reference, so shared and long titles stay exact. */
const suggestActivities: DiscordModuleAutocompleteHandler = async (db, { option, value, discordUserId: account }, now) => {
  if (option !== "activity") return [];
  const found = await loggableActivities(db, account, value.trim(), now);
  return (found?.activities ?? []).map((activity) => ({ name: suggestionName(activity, found!.today), value: activity.id }));
};

type Reply = string | DiscordReply | DiscordFormReply;
type LogDraft = { activityId?: string; start?: string; end?: string; notes?: string };
/** The form to log hours, with today's only Event chosen unless the member already named an activity. */
async function logForm(db: D1Database, account: string, draft: LogDraft, now: number): Promise<Reply> {
  const found = await loggableActivities(db, account, "", now);
  if (!found) return outreachReportUnlinked;
  const todays = found.activities.filter((activity) => activity.mode === "event" && activity.serviceDate === found.today);
  let listed: Activity[] = found.activities;
  if (draft.activityId && !listed.some((activity) => activity.id === draft.activityId)) {
    const named = await db.prepare("SELECT id,title,service_date AS serviceDate FROM hours_activities WHERE installation_id='primary' AND archived=0 AND service_date<=? AND id=?").bind(found.today, draft.activityId).first<Activity>();
    if (named) listed = [named, ...listed].slice(0, suggestedActivities);
  }
  if (!listed.length) return "There are no Outreach activities to log right now. Ask Staff to add yours.";
  const chosen = listed.some((activity) => activity.id === draft.activityId) ? draft.activityId : todays.length === 1 ? todays[0]!.id : undefined;
  const typed = (value: string | undefined, maximum: number) => value && value.length <= maximum ? { value } : {};
  return { form: { action: "log", title: "Log outreach hours", fields: [
    { id: "activity", kind: "dropdown", label: "Activity", placeholder: "Choose an activity", choices: listed.map((activity) => ({ label: suggestionName(activity, found.today), value: activity.id, ...(activity.id === chosen ? { selected: true } : {}) })) },
    { id: "start", kind: "text", label: "Start time", description: "In 5-minute steps", placeholder: "9:00 AM", maximum: 8, ...typed(draft.start, 8) },
    { id: "end", kind: "text", label: "End time", description: "In 5-minute steps", placeholder: "12:00 PM", maximum: 8, ...typed(draft.end, 8) },
    { id: "notes", kind: "text", label: "Notes for Staff", description: "Optional. Only Staff see this.", placeholder: "What you helped with", long: true, required: false, maximum: 4000, ...typed(draft.notes, 4000) },
  ] } };
}

/** Record the entry and answer with its receipt, or say why not with a way to try again. */
async function logEntry(db: D1Database, account: string, idempotencyKey: string, draft: LogDraft, choose: (today: string) => Promise<Activity>, now: number): Promise<Reply> {
  let activity: Activity | undefined;
  try {
    const startLocal = parseDiscordTime(draft.start ?? ""); const endLocal = parseDiscordTime(draft.end ?? "");
    if (!startLocal || !endLocal) throw new HttpError(400, timeHelp);
    const settings = await db.prepare("SELECT time_zone AS timeZone FROM organization_settings WHERE installation_id='primary'").first<{ timeZone: string }>();
    if (!settings) throw new HttpError(409, "Outreach settings are unavailable.");
    activity = await choose(instantToCivil(now, settings.timeZone).date);
    if (endLocal <= startLocal) throw new HttpError(400, "The end time must be after the start time.");
    const saved = await submitOutreachEntry(db, { channel: "discord", discordUserId: account }, {
      activityId: activity.id, serviceDate: activity.serviceDate, startLocal, endLocal, taskNotes: draft.notes ?? "", idempotencyKey, expectedTimeZone: settings.timeZone,
    }, now);
    const receipt = saved.body as { id: string; serviceDate: string; durationMinutes: number };
    return entryCard({ id: receipt.id, title: activity.title, serviceDate: receipt.serviceDate, startLocal, endLocal, timing: "clock", durationMinutes: receipt.durationMinutes }, saved.status === 200 ? "Hours already logged" : "Hours logged", { unfinished: await hasUnfinishedCheckIn(db, account, now) });
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) throw error;
    const state = buttonState(activity?.id ?? draft.activityId);
    return { card: { title: "Hours not logged", description: error.message, color: cardColors.refused }, rows: [{ buttons: [{ action: "log-hours", ...(state ? { state } : {}), label: "Try again", style: "primary" }] }] };
  }
}

/** Whether the member has a check-in from an earlier day without an end time. */
async function hasUnfinishedCheckIn(db: D1Database, account: string, now: number) {
  const open = await openCheckIns(db, account);
  return open.length > 0 && open[0]!.serviceDate < instantToCivil(now, await outreachTimeZone(db)).date;
}

/** One of the member's own entries, or undefined: the ID on a button proves nothing about who clicked it. */
async function ownEntry(db: D1Database, account: string, id: string): Promise<Entry | undefined> {
  return await db.prepare(`SELECT e.id,a.title,e.service_date AS serviceDate,e.start_local AS startLocal,e.end_local AS endLocal,e.timing,e.duration_minutes AS durationMinutes
    FROM hours_entries e JOIN hours_activities a ON a.installation_id=e.installation_id AND a.id=e.activity_id JOIN members m ON m.installation_id=e.installation_id AND m.id=e.member_id
    WHERE e.installation_id='primary' AND e.id=? AND e.status='counted' AND m.discord_user_id=? AND m.active=1`).bind(id, account).first<Entry>() ?? undefined;
}
const entryGone = "That entry is no longer counted or isn't yours. Run /outreach-report to see your current entries.";

const timeHelp = "Write each time with AM or PM, such as 9:00 AM or 2:30 PM. A 24-hour time such as 14:30 works too.";
const noteField = { id: "note", kind: "text" as const, label: "Note for Staff", description: "Optional.", long: true, required: false, maximum: 4000 };
/** "2.5" for 150 minutes: what a member types for a duration-only entry. Four decimals turn back into the same whole minutes. */
const hoursTyped = (minutes: number) => String(Number((minutes / 60).toFixed(4)));

/**
 * The correction form for one of the member's own entries. It asks for the change itself, with the entry's current times
 * filled in to edit, or for the entry's removal. Nothing has to be written.
 */
async function correctionForm(db: D1Database, account: string, id: string): Promise<Reply> {
  const entry = await ownEntry(db, account, id); const state = buttonState(entry?.id);
  if (!entry || !state) return entryGone;
  const when = [shortDate(entry.serviceDate, entry.serviceDate), entryTimes(entry) || outreachReportHours(entry.durationMinutes)].join(", ");
  const title = shownTitle(entry); const room = 100 - when.length - 2; const duration = entry.timing === "duration";
  return { form: { action: "send-correction", state, title: "Request a correction", fields: [
    { id: "change", kind: "dropdown", label: "What should change?", description: `${title.length > room ? `${title.slice(0, room - 1)}…` : title}, ${when}`, choices: [{ label: duration ? "Change the total" : "Change the times", value: "change", selected: true }, { label: "Remove this entry", value: "remove" }] },
    ...(duration ? [{ id: "hours", kind: "text" as const, label: "New total, in hours", placeholder: "2.5", value: hoursTyped(entry.durationMinutes), required: false, maximum: 6 }] : [
      { id: "start", kind: "text" as const, label: "Start time", description: "In 5-minute steps", value: displayTime(entry.startLocal), required: false, maximum: 8 },
      { id: "end", kind: "text" as const, label: "End time", description: "In 5-minute steps", value: displayTime(entry.endLocal), required: false, maximum: 8 },
    ]),
    noteField,
  ] } };
}

/** Minutes between two times of one day, for showing a requested total. The request route works out the real one. */
const minutesBetween = (start: string, end: string) => (Number(end.slice(0, 2)) - Number(start.slice(0, 2))) * 60 + Number(end.slice(3)) - Number(start.slice(3));
/** Send a request, answering a refusal the member can fix (wrong times, nothing changed) with its reason. */
async function sendCorrection(db: D1Database, account: string, interactionId: string, input: Record<string, unknown>, now: number): Promise<string | undefined> {
  try { await requestOutreachCorrection(db, { channel: "discord", discordUserId: account }, { ...input, idempotencyKey: `correction:discord:${interactionId}` }, now); return undefined; }
  catch (error) { if (error instanceof HttpError && error.status === 400) return error.message; throw error; }
}

async function submit(db: D1Database, interaction: DiscordModuleInteraction, now: number) {
  const options = commandOptions(interaction, ["activity", "start", "end", "notes"]); const identity = linkedIdentity(interaction);
  const reference = options.get("activity") ?? ""; const draft: LogDraft = { start: options.get("start"), end: options.get("end"), notes: options.get("notes") };
  const found = await loggableActivities(db, identity.discordUserId, "", now);
  if (!found) return outreachReportUnlinked;
  const todays = found.activities.filter((activity) => activity.mode === "event" && activity.serviceDate === found.today);
  // Without both times and one clear activity there is something to ask, so the form opens with what was typed.
  if (!draft.start || !draft.end || !reference && todays.length !== 1) {
    const named = reference ? await namedActivity(db, reference, found.today) : undefined;
    return logForm(db, identity.discordUserId, { ...draft, activityId: named?.id }, now);
  }
  return logEntry(db, identity.discordUserId, identity.idempotencyKey, draft, async (today) => reference ? namedActivity(db, reference, today) : todays[0]!, now);
}

/** The last choice in the entry list, for an entry that is missing or older than the list shows. */
const entryNotListed = "not-listed";
/** Discord shows 25 choices: the member's 24 newest counted entries, then the choice above. */
const listedEntries = 24;
const cut = (text: string, length: number) => text.length > length ? `${text.slice(0, length - 1)}…` : text;

/**
 * /outreach-correction: the member's own recent entries to choose from. Every request then names an entry or an activity,
 * so Staff can open it, and nobody types a receipt reference. An entry that already has an open request can be chosen
 * again: Staff may need more detail.
 */
async function correctionChoices(db: D1Database, discordUser: string): Promise<Reply> {
  const [context, recent] = await Promise.all([
    db.prepare(`SELECT (SELECT COUNT(*) FROM members WHERE installation_id='primary' AND discord_user_id=?) AS linked,
      (SELECT id FROM members WHERE installation_id='primary' AND discord_user_id=? AND active=1 ORDER BY id LIMIT 1) AS memberId`).bind(discordUser, discordUser).first<{ linked: number; memberId: string | null }>(),
    db.prepare(`WITH ${linkedMember}
      SELECT e.id,a.title,e.service_date AS serviceDate,e.start_local AS startLocal,e.end_local AS endLocal,e.timing,e.duration_minutes AS durationMinutes,
        EXISTS(SELECT 1 FROM hours_correction_requests r WHERE r.installation_id=e.installation_id AND r.entry_id=e.id AND r.status='open') AS requested
      FROM hours_entries e JOIN hours_activities a ON a.installation_id=e.installation_id AND a.id=e.activity_id
      WHERE e.installation_id='primary' AND e.status='counted' AND e.member_id IN (SELECT id FROM linked) ORDER BY e.start_ms DESC,e.id DESC LIMIT ${listedEntries}`).bind(discordUser).all<Entry & { requested: number }>(),
  ]);
  if (!context || Number(context.linked) !== 1 || !context.memberId) return outreachReportUnlinked;
  const entries = (recent.results ?? []).filter((entry) => buttonState(entry.id)).map((entry) => ({ ...entry, durationMinutes: Number(entry.durationMinutes) }));
  const choices = entries.map((entry) => ({
    label: cut(shownTitle(entry), 100), value: entry.id,
    description: cut([shortDate(entry.serviceDate, entries[0]!.serviceDate), entryTimes(entry), outreachReportHours(entry.durationMinutes), ...(Number(entry.requested) ? ["correction requested"] : [])].filter(Boolean).join(" · "), 100),
  }));
  return {
    content: entries.length ? "Which entry should Staff look at?" : "You have no counted entries yet. If one is missing, choose the activity it belongs to.",
    rows: [{ dropdown: { action: "correct-entry", placeholder: "Choose an entry", choices: [...choices, { label: "My entry isn't listed", value: entryNotListed, description: "Choose the activity instead" }] } }],
  };
}

/** For an entry that is not in the list: the activity it belongs to, newest first, and when the member was there. */
async function missingEntryForm(db: D1Database, now: number): Promise<Reply> {
  const today = instantToCivil(now, await outreachTimeZone(db)).date;
  const activities = (await db.prepare("SELECT id,title,service_date AS serviceDate FROM hours_activities WHERE installation_id='primary' AND archived=0 AND service_date<=? ORDER BY service_date DESC,id LIMIT ?").bind(today, suggestedActivities).all<Activity>()).results ?? [];
  if (!activities.length) return "There are no Outreach activities yet. Ask Staff to add yours.";
  return { form: { action: "send-missing", title: "Request a correction", fields: [
    { id: "activity", kind: "dropdown", label: "Activity", placeholder: "Choose an activity", choices: activities.map((activity) => ({ label: suggestionName(activity, today), value: activity.id })) },
    { id: "start", kind: "text", label: "Start time", description: "In 5-minute steps", placeholder: "9:00 AM", maximum: 8 },
    { id: "end", kind: "text", label: "End time", description: "In 5-minute steps", placeholder: "12:00 PM", maximum: 8 },
    noteField,
  ] } };
}

// The members linked to this Discord account that may report: exactly one must exist and be active, or the reply says so.
const linkedMember = "linked AS (SELECT id FROM members WHERE installation_id='primary' AND discord_user_id=? AND active=1)";
const baseline = "SELECT starts_on FROM module_report_baselines WHERE installation_id='primary' AND module_id='hour-tracking'";

/**
 * /outreach-report: the linked member's own counted participation, privately. Its five reads are independent and keyed by
 * the Discord account, so they start together and Core's module-scoped database sends them as one D1 batch. Reads made for
 * an account that is not linked to exactly one active member are discarded.
 */
async function report(db: D1Database, interaction: DiscordModuleInteraction, now: number) {
  commandOptions(interaction, []); return memberReport(db, discordUserId(interaction), now);
}
async function memberReport(db: D1Database, discordUser: string, now: number): Promise<Reply> {
  const [context, totals, recent, corrections, unfinished] = await Promise.all([
    db.prepare(`SELECT (SELECT COUNT(*) FROM members WHERE installation_id='primary' AND discord_user_id=?) AS linked,
      (SELECT id FROM members WHERE installation_id='primary' AND discord_user_id=? AND active=1 ORDER BY id LIMIT 1) AS memberId,
      (${baseline}) AS startsOn`).bind(discordUser, discordUser).first<{ linked: number; memberId: string | null; startsOn: string | null }>(),
    db.prepare(`WITH ${linkedMember}, period AS (SELECT (${baseline}) AS startsOn)
      SELECT a.mode,COUNT(*) AS entries,COUNT(DISTINCT e.activity_id) AS activities,SUM(e.duration_minutes) AS minutes,
        COUNT(CASE WHEN e.service_date>=p.startsOn THEN 1 END) AS periodEntries,
        COUNT(DISTINCT CASE WHEN e.service_date>=p.startsOn THEN e.activity_id END) AS periodActivities,
        COALESCE(SUM(CASE WHEN e.service_date>=p.startsOn THEN e.duration_minutes END),0) AS periodMinutes
      FROM hours_entries e JOIN hours_activities a ON a.installation_id=e.installation_id AND a.id=e.activity_id CROSS JOIN period p
      WHERE e.installation_id='primary' AND e.status='counted' AND e.member_id IN (SELECT id FROM linked) GROUP BY a.mode`).bind(discordUser).all<OutreachReportTotals>(),
    db.prepare(`WITH ${linkedMember}
      SELECT e.id,e.service_date AS serviceDate,a.title,a.mode,e.duration_minutes AS durationMinutes
      FROM hours_entries e JOIN hours_activities a ON a.installation_id=e.installation_id AND a.id=e.activity_id
      WHERE e.installation_id='primary' AND e.status='counted' AND e.member_id IN (SELECT id FROM linked) ORDER BY e.start_ms DESC,e.id DESC LIMIT 5`).bind(discordUser).all<OutreachReportEntry>(),
    db.prepare(`WITH ${linkedMember}
      SELECT COUNT(*) AS open FROM hours_correction_requests WHERE installation_id='primary' AND status='open' AND requester_member_id IN (SELECT id FROM linked)`).bind(discordUser).first<{ open: number }>(),
    db.prepare(`WITH ${linkedMember}
      SELECT MIN(c.service_date) AS serviceDate,(SELECT time_zone FROM organization_settings WHERE installation_id='primary') AS timeZone FROM hours_check_ins c
      WHERE c.installation_id='primary' AND c.member_id IN (SELECT id FROM linked)`).bind(discordUser).first<{ serviceDate: string | null; timeZone: string | null }>(),
  ]);
  if (!context || Number(context.linked) !== 1 || !context.memberId) return outreachReportUnlinked;
  const entries = (recent.results ?? []).map((row) => ({ ...row, durationMinutes: Number(row.durationMinutes) }));
  const choices = entries.filter((entry) => buttonState(entry.id)).map((entry) => ({ label: suggestionName(entry, "", shortDate(entry.serviceDate, entries[0]!.serviceDate)), value: entry.id }));
  const card = outreachDiscordReport({
    startsOn: context.startsOn ?? null,
    totals: (totals.results ?? []).map((row) => ({ ...row, entries: Number(row.entries), activities: Number(row.activities), minutes: Number(row.minutes), periodEntries: Number(row.periodEntries), periodActivities: Number(row.periodActivities), periodMinutes: Number(row.periodMinutes) })),
    recent: entries,
    openCorrections: Number(corrections?.open ?? 0),
  });
  return { card: { ...card, color: cardColors.report }, rows: [
    ...(choices.length ? [{ dropdown: { action: "correct-entry", placeholder: "Correct a recent entry", choices } }] : []),
    { buttons: [{ action: "log-hours", label: "Log hours", style: "primary" as const }, ...(unfinished?.serviceDate && unfinished.timeZone && unfinished.serviceDate < instantToCivil(now, unfinished.timeZone).date ? [unfinishedButton] : [])] },
  ] };
}

export const outreachDiscordHandlers: Readonly<Record<string, DiscordModuleInteractionHandler>> = Object.freeze({
  "outreach-submit": submit,
  "outreach-correction": async (db, interaction) => { commandOptions(interaction, []); return correctionChoices(db, discordUserId(interaction)); },
  "outreach-report": report,
  "outreach-checkin": async (db, interaction, now) => { commandOptions(interaction, []); return checkInView(db, discordUserId(interaction), now); },
});

/** Clicks on Outreach's own messages. Each reads its records again for the account that clicked, because a message can be old. */
export const outreachDiscordActions: Readonly<Record<string, DiscordModuleActionHandler>> = Object.freeze({
  "log-hours": (db, action, now) => logForm(db, action.discordUserId, { activityId: action.state || undefined }, now),
  log: (db, action, now) => {
    const activityId = action.picks.activity?.[0] ?? "";
    return logEntry(db, action.discordUserId, `discord:${action.interactionId}`, { activityId, start: action.fields.start, end: action.fields.end, notes: action.fields.notes?.trim() }, async () => {
      const activity = await db.prepare("SELECT id,title,service_date AS serviceDate FROM hours_activities WHERE installation_id='primary' AND archived=0 AND id=?").bind(activityId).first<Activity>();
      if (!activity) throw new HttpError(409, "That activity is no longer open. Choose another one.");
      return activity;
    }, now);
  },
  report: (db, action, now) => memberReport(db, action.discordUserId, now),
  ...outreachCheckInActions,
  correct: (db, action) => correctionForm(db, action.discordUserId, action.state),
  "correct-entry": (db, action, now) => action.values[0] === entryNotListed ? missingEntryForm(db, now) : correctionForm(db, action.discordUserId, action.values[0] ?? ""),
  "send-missing": async (db, action, now) => {
    const activity = await db.prepare("SELECT id,title,service_date AS serviceDate FROM hours_activities WHERE installation_id='primary' AND id=?").bind(action.picks.activity?.[0] ?? "").first<Activity>();
    if (!activity) return "That activity is no longer available. Run /outreach-correction again.";
    const startLocal = parseDiscordTime(action.fields.start ?? ""); const endLocal = parseDiscordTime(action.fields.end ?? ""); const note = action.fields.note?.trim();
    if (!startLocal || !endLocal) return timeHelp;
    if (endLocal <= startLocal) return "The end time must be after the start time.";
    const refused = await sendCorrection(db, action.discordUserId, action.interactionId, { kind: "add", activityId: activity.id, startLocal, endLocal, ...(note ? { note } : {}) }, now);
    if (refused) return refused;
    return { update: true, card: { title: "Correction requested", description: shownTitle(activity), color: cardColors.waiting, fields: [{ name: "Date", value: displayDate(activity.serviceDate), inline: true }, { name: "Requested", value: `${displayTime(startLocal)} to ${displayTime(endLocal)} · ${outreachReportHours(minutesBetween(startLocal, endLocal))}` }], footer: "Your hours change only after Staff review." }, rows: [{ buttons: [{ action: "report", label: "View my report" }] }] };
  },
  "send-correction": async (db, action, now) => {
    const entry = await ownEntry(db, action.discordUserId, action.state);
    if (!entry) return entryGone;
    const note = action.fields.note?.trim(); const remove = action.picks.change?.[0] === "remove";
    let input: Record<string, unknown>; let requested: string;
    if (remove) { input = { kind: "remove" }; requested = "Remove this entry"; }
    else if (entry.timing === "duration") {
      const minutes = Math.round(Number((action.fields.hours ?? "").trim()) * 60);
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) return "Enter the new total in hours, such as 2.5.";
      input = { kind: "change", durationMinutes: minutes }; requested = outreachReportHours(minutes);
    } else {
      const startLocal = parseDiscordTime(action.fields.start ?? ""); const endLocal = parseDiscordTime(action.fields.end ?? "");
      if (!startLocal || !endLocal) return timeHelp;
      if (endLocal <= startLocal) return "The end time must be after the start time.";
      input = { kind: "change", startLocal, endLocal }; requested = `${displayTime(startLocal)} to ${displayTime(endLocal)} · ${outreachReportHours(minutesBetween(startLocal, endLocal))}`;
    }
    const refused = await sendCorrection(db, action.discordUserId, action.interactionId, { ...input, receiptId: entry.id, ...(note ? { note } : {}) }, now);
    if (refused) return refused;
    const sent = entryCard(entry, "Correction requested", { correction: true });
    return { update: true, ...sent, card: { ...sent.card!, fields: [...sent.card!.fields ?? [], { name: "Requested", value: requested }] } };
  },
});

export const outreachDiscordAutocomplete: Readonly<Record<string, DiscordModuleAutocompleteHandler>> = Object.freeze({ "outreach-submit": suggestActivities });
