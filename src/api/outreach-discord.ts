import { addCalendarDays, instantToCivil } from "@lancerlogin/module-sdk";
import type { D1Database } from "@lancerlogin/module-sdk/api";
import { HttpError } from "@lancerlogin/module-sdk/api";
import type { DiscordModuleAutocompleteHandler, DiscordModuleInteraction, DiscordModuleInteractionHandler } from "@lancerlogin/module-sdk/api";
import { submitOutreachEntry } from "./outreach-entries.ts";
import { requestOutreachCorrection } from "./outreach-review.ts";
import { outreachDiscordReport, outreachReportText, outreachReportUnlinked, type OutreachReportEntry, type OutreachReportTotals } from "../shared/outreach-discord-report.ts";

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

/** Today's Events listed when the member has to choose one; 8 full-length titles with references fit Discord's limit. */
const listedEvents = 8;
const shownTitle = (activity: Activity) => outreachReportText(activity.title, 150) || "Untitled activity";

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

/** Today's only Event in the organization's time zone, for a member who named no activity. */
async function todaysEvent(db: D1Database, today: string): Promise<Activity> {
  const result = await db.prepare(`SELECT id,title,service_date AS serviceDate FROM hours_activities
    WHERE installation_id='primary' AND archived=0 AND mode='event' AND service_date=? ORDER BY event_start_local,title COLLATE NOCASE,id LIMIT ?`).bind(today, listedEvents + 1).all<Activity>();
  const events = result.results ?? [];
  if (!events.length) throw new HttpError(400, "There is no Outreach event today. To log another day, run /outreach-submit again and add the activity's exact title.");
  if (events.length === 1) return events[0]!;
  // A title that Discord formatting changes, or that two Events share, can only be chosen by its reference.
  const key = (activity: Activity) => activity.title.toLowerCase();
  const lines = events.slice(0, listedEvents).map((activity) => {
    const title = shownTitle(activity); const unique = title === activity.title && events.filter((other) => key(other) === key(activity)).length === 1;
    return `- ${title}${unique ? "" : ` (reference ${activity.id})`}`;
  });
  if (events.length > listedEvents) lines.push("- and more");
  throw new HttpError(400, `There is more than one Outreach event today. Run /outreach-submit again and add one as the activity:\n${lines.join("\n")}`);
}

/** Discord's limits: 25 suggestions, and 100 characters for the text of each. */
const suggestedActivities = 25;
const suggestionLength = 100;
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Library Demo · Today" or "Library Demo · Dec 15", with the year when it is not this one. A long title is cut so the date always shows. */
function suggestionName(activity: Activity, today: string) {
  const [year, month, day] = activity.serviceDate.split("-");
  const date = activity.serviceDate === today ? "Today" : `${months[Number(month) - 1]} ${Number(day)}${year === today.slice(0, 4) ? "" : `, ${year}`}`;
  const title = activity.title.replace(/\s+/g, " ").trim() || "Untitled activity"; const room = suggestionLength - date.length - 3;
  return `${title.length > room ? `${title.slice(0, room - 1)}…` : title} · ${date}`;
}

/**
 * The activities a linked member may log now, for the activity option of /outreach-submit: inside the reporting window or
 * reopened, never archived or in the future. Today's Events come first, then the newest. An account that is not linked to
 * exactly one active member gets none. The value is the activity's reference, so shared and long titles stay exact.
 */
const suggestActivities: DiscordModuleAutocompleteHandler = async (db, { option, value, discordUserId: account }, now) => {
  if (option !== "activity") return [];
  const settings = await db.prepare(`SELECT e.reporting_days AS reportingDays,s.time_zone AS timeZone FROM hours_entry_settings e JOIN organization_settings s ON s.installation_id=e.installation_id
    WHERE e.installation_id='primary' AND (SELECT COUNT(*) FROM members WHERE installation_id='primary' AND discord_user_id=?)=1
      AND EXISTS(SELECT 1 FROM members WHERE installation_id='primary' AND discord_user_id=? AND active=1)`).bind(account, account).first<{ reportingDays: number; timeZone: string }>();
  if (!settings) return [];
  const today = instantToCivil(now, settings.timeZone).date; const earliest = addCalendarDays(today, 1 - Number(settings.reportingDays));
  const result = await db.prepare(`SELECT a.id,a.title,a.service_date AS serviceDate FROM hours_activities a
    WHERE a.installation_id='primary' AND a.archived=0 AND a.service_date<=? AND instr(lower(a.title),lower(?))>0
      AND (a.service_date>=? OR EXISTS(SELECT 1 FROM hours_reopen_windows w WHERE w.installation_id='primary' AND w.revoked=0 AND w.starts_ms<=? AND w.expires_ms>? AND (w.activity_id IS NULL OR w.activity_id=a.id)))
    ORDER BY (a.service_date=? AND a.mode='event') DESC,a.service_date DESC,a.title COLLATE NOCASE,a.id LIMIT ?`).bind(today, value.trim(), earliest, now, now, today, suggestedActivities).all<Activity>();
  return (result.results ?? []).map((activity) => ({ name: suggestionName(activity, today), value: activity.id }));
};

async function submit(db: D1Database, interaction: DiscordModuleInteraction, now: number) {
  const options = commandOptions(interaction, ["activity", "start", "end", "notes"]); const identity = linkedIdentity(interaction);
  const reference = options.get("activity") ?? ""; const startLocal = options.get("start") ?? ""; const endLocal = options.get("end") ?? "";
  if (!startLocal || !endLocal) throw new HttpError(400, "Provide start and end times.");
  const settings = await db.prepare("SELECT time_zone AS timeZone FROM organization_settings WHERE installation_id='primary'").first<{ timeZone: string }>();
  if (!settings) throw new HttpError(409, "Outreach settings are unavailable.");
  const today = instantToCivil(now, settings.timeZone).date;
  const activity = reference ? await namedActivity(db, reference, today) : await todaysEvent(db, today);
  const saved = await submitOutreachEntry(db, { channel: "discord", discordUserId: identity.discordUserId }, {
    activityId: activity.id, serviceDate: activity.serviceDate, startLocal, endLocal,
    taskNotes: options.get("notes") ?? "", idempotencyKey: identity.idempotencyKey, expectedTimeZone: settings.timeZone,
  }, now);
  const receipt = saved.body as { id: string; serviceDate: string; durationMinutes: number };
  return `${saved.status === 200 ? "This exact submission was already recorded" : "Participation recorded"}: ${receipt.durationMinutes} minutes for ${shownTitle(activity)} on ${receipt.serviceDate}. Receipt: ${receipt.id}`;
}

async function correction(db: D1Database, interaction: DiscordModuleInteraction, now: number) {
  const options = commandOptions(interaction, ["message", "receipt", "date"]); const identity = linkedIdentity(interaction); const message = options.get("message") ?? "";
  if (!message) throw new HttpError(400, "Describe what Staff should review.");
  const saved = await requestOutreachCorrection(db, { channel: "discord", discordUserId: identity.discordUserId }, {
    message, ...(options.get("receipt") ? { receiptId: options.get("receipt") } : {}), ...(options.get("date") ? { serviceDate: options.get("date") } : {}),
    idempotencyKey: `correction:${identity.idempotencyKey}`,
  }, now);
  const receipt = saved.body as { reference: string };
  return `${saved.status === 200 ? "This exact correction request was already received" : "Correction request received"}. Staff review is required before totals change. Reference: ${receipt.reference}`;
}

// The members linked to this Discord account that may report: exactly one must exist and be active, or the reply says so.
const linkedMember = "linked AS (SELECT id FROM members WHERE installation_id='primary' AND discord_user_id=? AND active=1)";
const baseline = "SELECT starts_on FROM module_report_baselines WHERE installation_id='primary' AND module_id='hour-tracking'";

/**
 * /outreach-report: the linked member's own counted participation, privately. Its four reads are independent and keyed by
 * the Discord account, so they start together and Core's module-scoped database sends them as one D1 batch. Reads made for
 * an account that is not linked to exactly one active member are discarded.
 */
async function report(db: D1Database, interaction: DiscordModuleInteraction, _now: number) {
  commandOptions(interaction, []); const discordUser = discordUserId(interaction);
  const [context, totals, recent, corrections] = await Promise.all([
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
  ]);
  if (!context || Number(context.linked) !== 1 || !context.memberId) return outreachReportUnlinked;
  return outreachDiscordReport({
    startsOn: context.startsOn ?? null,
    totals: (totals.results ?? []).map((row) => ({ ...row, entries: Number(row.entries), activities: Number(row.activities), minutes: Number(row.minutes), periodEntries: Number(row.periodEntries), periodActivities: Number(row.periodActivities), periodMinutes: Number(row.periodMinutes) })),
    recent: (recent.results ?? []).map((row) => ({ ...row, durationMinutes: Number(row.durationMinutes) })),
    openCorrections: Number(corrections?.open ?? 0),
  });
}

export const outreachDiscordHandlers: Readonly<Record<string, DiscordModuleInteractionHandler>> = Object.freeze({
  "outreach-submit": submit,
  "outreach-correction": correction,
  "outreach-report": report,
});

export const outreachDiscordAutocomplete: Readonly<Record<string, DiscordModuleAutocompleteHandler>> = Object.freeze({ "outreach-submit": suggestActivities });
