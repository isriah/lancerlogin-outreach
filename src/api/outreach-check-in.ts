// Discord check-in: who is checked in to today's Event, and turning a check-in into an Outreach entry. Discord messages are
// built in outreach-discord-check-in.ts and Staff routes in outreach-check-in-routes.ts; both record hours only through
// finishCheckIn, which uses the same entry rules as every other submission.
import { type CivilTimeOccurrence, instantToCivil, resolveCivilTime } from "@lancerlogin/module-sdk";
import type { D1Database } from "@lancerlogin/module-sdk/api";
import { HttpError } from "@lancerlogin/module-sdk/api";
import { submitOutreachEntry } from "./outreach-entries.ts";

export type CheckInSettings = { enabled: boolean; postEvents: boolean; channelId: string | null; channelName: string | null; revision: number };
export type CheckInEvent = { id: string; title: string; serviceDate: string; location: string; startLocal: string | null; endLocal: string | null };
export type OpenCheckIn = { id: string; memberId: string; activityId: string; title: string; serviceDate: string; checkedInMs: number };

const step = 300_000;
const openColumns = "c.id,c.member_id AS memberId,c.activity_id AS activityId,a.title,c.service_date AS serviceDate,c.checked_in_ms AS checkedInMs";
const openTables = "hours_check_ins c JOIN hours_activities a ON a.installation_id=c.installation_id AND a.id=c.activity_id JOIN members m ON m.installation_id=c.installation_id AND m.id=c.member_id";

export async function readCheckInSettings(db: D1Database): Promise<CheckInSettings> {
  const row = await db.prepare("SELECT enabled,post_events AS postEvents,channel_id AS channelId,channel_name AS channelName,revision FROM hours_check_in_settings WHERE installation_id='primary'")
    .first<{ enabled: number; postEvents: number; channelId: string | null; channelName: string | null; revision: number }>();
  return { enabled: Boolean(row?.enabled), postEvents: Boolean(row?.postEvents), channelId: row?.channelId ?? null, channelName: row?.channelName ?? null, revision: Number(row?.revision ?? 0) };
}

export async function outreachTimeZone(db: D1Database): Promise<string> {
  const row = await db.prepare("SELECT time_zone AS timeZone FROM organization_settings WHERE installation_id='primary'").first<{ timeZone: string }>();
  if (!row) throw new HttpError(409, "Outreach settings are unavailable.");
  return row.timeZone;
}

/** The Events on one day, in the order they start. */
export async function eventsOn(db: D1Database, date: string): Promise<CheckInEvent[]> {
  return (await db.prepare(`SELECT id,title,service_date AS serviceDate,location,event_start_local AS startLocal,event_end_local AS endLocal FROM hours_activities
    WHERE installation_id='primary' AND archived=0 AND mode='event' AND service_date=? ORDER BY event_start_local,title COLLATE NOCASE,id LIMIT 25`).bind(date).all<CheckInEvent>()).results ?? [];
}

/** A linked member's check-ins that still need an end time, oldest first. */
export async function openCheckIns(db: D1Database, discordUserId: string): Promise<OpenCheckIn[]> {
  return (await db.prepare(`SELECT ${openColumns} FROM ${openTables} WHERE c.installation_id='primary' AND m.discord_user_id=? AND m.active=1 ORDER BY c.checked_in_ms,c.id LIMIT 25`).bind(discordUserId).all<OpenCheckIn>()).results ?? [];
}
export async function checkInById(db: D1Database, id: string): Promise<OpenCheckIn | undefined> {
  return await db.prepare(`SELECT ${openColumns} FROM ${openTables} WHERE c.installation_id='primary' AND c.id=?`).bind(id).first<OpenCheckIn>() ?? undefined;
}

/**
 * Check a linked member in to one of today's Events. False when nothing was recorded: check-in is off, the Event is not
 * today's, or the member is already checked in to an Event today. The insert decides, so two clicks record one check-in.
 */
export async function startCheckIn(db: D1Database, discordUserId: string, activityId: string, today: string, now: number): Promise<boolean> {
  const id = crypto.randomUUID(); const at = new Date(now).toISOString();
  const results = await db.batch([
    db.prepare(`INSERT OR IGNORE INTO hours_check_ins(installation_id,id,member_id,activity_id,service_date,checked_in_ms,created_at)
      SELECT 'primary',?,m.id,a.id,a.service_date,?,? FROM members m JOIN hours_activities a ON a.installation_id=m.installation_id
      WHERE m.installation_id='primary' AND m.discord_user_id=? AND m.active=1 AND a.id=? AND a.mode='event' AND a.archived=0 AND a.service_date=?
        AND EXISTS(SELECT 1 FROM hours_check_in_settings WHERE installation_id='primary' AND enabled=1)`).bind(id, now, at, discordUserId, activityId, today),
    db.prepare("INSERT INTO audit_log(id,installation_id,actor_user_id,action,target_type,target_id,metadata_json,created_at) SELECT ?,'primary',NULL,'outreach.checked_in','outreach_check_in',?,?,? WHERE changes()=1").bind(crypto.randomUUID(), id, JSON.stringify({ activityId }), at),
  ]);
  return results[0]?.meta?.changes === 1;
}

/** An instant as the nearest five-minute local time, kept on its own day. Outreach stores times in five-minute steps. */
export function roundedLocalTime(milliseconds: number, timeZone: string): string {
  const rounded = instantToCivil(Math.round(milliseconds / step) * step, timeZone);
  return rounded.date === instantToCivil(milliseconds, timeZone).date ? rounded.time.slice(0, 5) : "23:55";
}

/** Which of two identical local times is meant when clocks go back; undefined for a time that happens once. */
function occurrenceOf(date: string, time: string, timeZone: string, choose: (epochs: readonly number[]) => number): { at: number | undefined; occurrence: CivilTimeOccurrence | undefined } {
  const epochs = resolveCivilTime({ date, time, timeZone }).map((candidate) => candidate.epochMilliseconds);
  if (epochs.length < 2) return { at: epochs[0], occurrence: undefined };
  const index = choose(epochs); return { at: epochs[index], occurrence: index === 0 ? "earlier" : "later" };
}
const nearest = (milliseconds: number) => (epochs: readonly number[]) => Math.abs(epochs[0]! - milliseconds) <= Math.abs(epochs.at(-1)! - milliseconds) ? 0 : epochs.length - 1;

/** When the member left: a click's instant, or a time someone entered, with the occurrence when they chose one. */
export type CheckOut = { atMs: number } | { local: string; occurrence?: CivilTimeOccurrence };
type Finisher = { channel: "discord"; discordUserId: string } | { channel: "staff"; actor: string };
/**
 * Record the hours of a check-in and remove it, in one transaction. Every rule for Outreach entries applies: no overlap, no
 * future time, and for a member the reporting window. When one refuses, the check-in stays open.
 */
export async function finishCheckIn(db: D1Database, by: Finisher, checkIn: OpenCheckIn, end: CheckOut, notes: string, idempotencyKey: string, timeZone: string, now: number) {
  const startLocal = roundedLocalTime(checkIn.checkedInMs, timeZone);
  const endLocal = "atMs" in end ? roundedLocalTime(end.atMs, timeZone) : end.local;
  const start = occurrenceOf(checkIn.serviceDate, startLocal, timeZone, nearest(checkIn.checkedInMs));
  const finish = occurrenceOf(checkIn.serviceDate, endLocal, timeZone, "atMs" in end ? nearest(end.atMs) : (epochs) => end.occurrence ? end.occurrence === "earlier" ? 0 : epochs.length - 1 : Math.max(0, epochs.findIndex((epoch) => epoch > (start.at ?? 0))));
  // A time the clocks skip has no instant; the entry rules explain that one.
  if (start.at !== undefined && finish.at !== undefined && finish.at <= start.at) throw new HttpError(400, "The end time must be at least 5 minutes after the check-in.");
  const saved = await submitOutreachEntry(db, { ...by, checkIn: { id: checkIn.id, memberId: checkIn.memberId } }, {
    activityId: checkIn.activityId, serviceDate: checkIn.serviceDate, startLocal, endLocal, taskNotes: notes, idempotencyKey, expectedTimeZone: timeZone,
    ...(start.occurrence ? { startOccurrence: start.occurrence } : {}), ...(finish.occurrence ? { endOccurrence: finish.occurrence } : {}),
    ...(by.channel === "staff" ? { memberId: checkIn.memberId, staffReason: "End time entered by Staff for a Discord check-in" } : {}),
  }, now);
  return { ...(saved.body as { id: string; durationMinutes: number }), startLocal, endLocal };
}

/** Remove a check-in without recording hours. False when it was already gone. */
export async function discardCheckIn(db: D1Database, by: Finisher, checkIn: OpenCheckIn, now: number): Promise<boolean> {
  const actor = by.channel === "staff" ? by.actor : null;
  const results = await db.batch([
    db.prepare("DELETE FROM hours_check_ins WHERE installation_id='primary' AND id=? AND member_id=?").bind(checkIn.id, checkIn.memberId),
    db.prepare("INSERT INTO audit_log(id,installation_id,actor_user_id,action,target_type,target_id,metadata_json,created_at) SELECT ?,'primary',?,'outreach.check_in_discarded','outreach_check_in',?,?,? WHERE changes()=1")
      .bind(crypto.randomUUID(), actor, checkIn.id, JSON.stringify({ activityId: checkIn.activityId, channel: by.channel }), new Date(now).toISOString()),
  ]);
  return results[0]?.meta?.changes === 1;
}
