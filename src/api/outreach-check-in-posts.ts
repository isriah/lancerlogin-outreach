// The optional channel post on each Event's day, with buttons that anyone in the channel can use for themselves.
import { instantToCivil } from "@lancerlogin/module-sdk";
import type { CoreModuleServices, D1Database } from "@lancerlogin/module-sdk/api";
import { type CheckInEvent, outreachTimeZone, readCheckInSettings } from "./outreach-check-in.ts";
import { buttonState } from "./outreach-discord-cards.ts";
import { outreachDiscordDenied } from "./outreach-publication-providers.ts";
import { eventCard } from "./outreach-discord-check-in.ts";

type Discord = CoreModuleServices["discord"];
const attemptLimit = 5;
const retryMs = 240_000;

/** 8:00 AM, or an hour before an Event that starts earlier than 9:00 AM. */
export function postTime(startLocal: string | null): string {
  const minutes = startLocal ? Math.max(0, Number(startLocal.slice(0, 2)) * 60 + Number(startLocal.slice(3, 5)) - 60) : 480;
  return minutes >= 480 ? "08:00" : `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** Post at most one Event per run. The claim is written first, so two runs never post the same Event at once. */
export async function processCheckInPosts(db: D1Database, discord: Discord, now = Date.now()): Promise<{ posted: number; more?: true }> {
  const settings = await readCheckInSettings(db);
  if (!settings.enabled || !settings.postEvents || !settings.channelId) return { posted: 0 };
  const local = instantToCivil(now, await outreachTimeZone(db)); const time = local.time.slice(0, 5);
  const waiting = (await db.prepare(`SELECT a.id,a.title,a.service_date AS serviceDate,a.location,a.event_start_local AS startLocal,a.event_end_local AS endLocal FROM hours_activities a
    LEFT JOIN hours_check_in_posts p ON p.installation_id=a.installation_id AND p.activity_id=a.id AND p.service_date=a.service_date
    WHERE a.installation_id='primary' AND a.archived=0 AND a.mode='event' AND a.service_date=? AND (a.event_end_local IS NULL OR a.event_end_local>?)
      AND (p.activity_id IS NULL OR (p.message_id IS NULL AND p.attempts<? AND p.next_attempt_ms<=?)) ORDER BY a.event_start_local,a.id LIMIT 25`).bind(local.date, time, attemptLimit, now).all<CheckInEvent>()).results ?? [];
  const due = waiting.filter((event) => buttonState(event.id) && postTime(event.startLocal) <= time); const event = due[0];
  if (!event || !await discord.ready()) return { posted: 0 };
  const claimed = await db.prepare(`INSERT INTO hours_check_in_posts(installation_id,activity_id,service_date,channel_id,attempts,next_attempt_ms,created_at) VALUES('primary',?,?,?,1,?,?)
    ON CONFLICT(installation_id,activity_id,service_date) DO UPDATE SET attempts=attempts+1,channel_id=excluded.channel_id,next_attempt_ms=excluded.next_attempt_ms WHERE message_id IS NULL AND attempts<? AND next_attempt_ms<=?`)
    .bind(event.id, event.serviceDate, settings.channelId, now + retryMs, new Date(now).toISOString(), attemptLimit, now).run();
  if (claimed.meta?.changes !== 1) return { posted: 0 };
  const key = [event.id, event.serviceDate];
  let messageId: string;
  try {
    const client = await discord.client();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`outreach-check-in:${key.join(":")}`)));
    const body = discord.message({ card: eventCard(event, "Only you see the reply when you check in or out."), rows: [{ buttons: [{ action: "event-check-in", state: event.id, label: "Check in", style: "success" }, { action: "event-check-out", state: event.id, label: "Check out", style: "primary" }] }] });
    // With the nonce, Discord drops a repeat of the same post for a few minutes.
    const nonce = Array.from(digest.slice(0, 12), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const sent = await client.request<{ id?: unknown }>(`/channels/${encodeURIComponent(settings.channelId)}/messages`, { method: "POST", body: JSON.stringify({ ...body, nonce, enforce_nonce: true }) });
    messageId = String(sent.body?.id ?? "");
    if (!/^\d{10,24}$/.test(messageId)) throw new Error("Discord did not return the message");
  } catch (error) {
    const status = discord.providerStatus(error);
    const problem = outreachDiscordDenied(error, status) || status === 404 ? "LancerLogin can't post in that channel. Choose another, or give the bot permission to view it and send messages." : status === 429 ? "Discord is rate limiting posts." : "Discord did not accept the post.";
    await db.prepare("UPDATE hours_check_in_posts SET last_error=?,next_attempt_ms=? WHERE installation_id='primary' AND activity_id=? AND service_date=?").bind(problem, now + Math.max(retryMs, discord.retryAfterMs(error) ?? 0), ...key).run();
    return { posted: 0 };
  }
  await db.prepare("UPDATE hours_check_in_posts SET message_id=?,last_error=NULL WHERE installation_id='primary' AND activity_id=? AND service_date=?").bind(messageId, ...key).run();
  return { posted: 1, ...(due.length > 1 ? { more: true as const } : {}) };
}

/** Why the newest of today's posts failed, for the settings page. An Event that has ended or been archived is never posted, so its failure no longer matters. */
export async function checkInPostProblem(db: D1Database, today: string, time: string): Promise<string | null> {
  return (await db.prepare(`SELECT p.last_error AS problem FROM hours_check_in_posts p JOIN hours_activities a ON a.installation_id=p.installation_id AND a.id=p.activity_id AND a.service_date=p.service_date
    WHERE p.installation_id='primary' AND p.service_date=? AND p.message_id IS NULL AND p.last_error IS NOT NULL AND a.archived=0 AND (a.event_end_local IS NULL OR a.event_end_local>?) ORDER BY p.next_attempt_ms DESC LIMIT 1`).bind(today, time).first<{ problem: string }>())?.problem ?? null;
}
