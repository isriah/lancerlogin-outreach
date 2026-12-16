// Dashboard routes for Discord check-in: the Admin setting, and Staff's list of check-ins without an end time.
import { instantToCivil } from "@lancerlogin/module-sdk";
import type { CoreModuleServices, D1Database } from "@lancerlogin/module-sdk/api";
import { HttpError } from "@lancerlogin/module-sdk/api";
import { checkInById, discardCheckIn, finishCheckIn, outreachTimeZone, readCheckInSettings, roundedLocalTime } from "./outreach-check-in.ts";
import { checkInPostProblem } from "./outreach-check-in-posts.ts";
import { outreachDiscordDenied } from "./outreach-publication-providers.ts";

type Discord = CoreModuleServices["discord"];
type RouteResult = { status: number; body: unknown };
type Row = Record<string, unknown>;
type RawChannel = { id?: unknown; name?: unknown; type?: unknown; guild_id?: unknown; position?: unknown };
const object = (value: unknown): value is Row => Boolean(value) && typeof value === "object" && !Array.isArray(value);
/** Text and announcement channels can hold the post. */
const usable = (channel: RawChannel) => [0, 5].includes(Number(channel.type)) && typeof channel.id === "string" && /^\d{10,24}$/.test(channel.id) && typeof channel.name === "string" && channel.name.length > 0;
const notConnected = () => new HttpError(409, "Discord is not set up. Set it up in Settings > Integrations first.");

async function settingsBody(db: D1Database, discord: Discord, now: number) {
  const settings = await readCheckInSettings(db); const local = instantToCivil(now, await outreachTimeZone(db));
  return { ...settings, discordReady: await discord.ready(), problem: settings.enabled && settings.postEvents ? await checkInPostProblem(db, local.date, local.time.slice(0, 5)) : null };
}

// The caller must require current Administrator authority.
export async function checkInSettingsRoute(db: D1Database, discord: Discord, actor: string, request: Request, input?: unknown, now = Date.now()): Promise<RouteResult> {
  const path = new URL(request.url).pathname;
  if (path === "/admin/hours/check-in-settings/channels") {
    if (request.method !== "GET") throw new HttpError(405, "Unsupported check-in channel operation");
    if (!await discord.ready()) return { status: 200, body: { channels: [] } };
    const client = await discord.client(); const listed = await client.request<RawChannel[]>(`/guilds/${encodeURIComponent(client.guildId)}/channels`, { method: "GET" });
    const channels = (Array.isArray(listed.body) ? listed.body : []).filter(usable).sort((left, right) => (Number(left.position) || 0) - (Number(right.position) || 0) || String(left.name).localeCompare(String(right.name)));
    return { status: 200, body: { channels: channels.map((channel) => ({ id: String(channel.id), name: String(channel.name) })) } };
  }
  if (path !== "/admin/hours/check-in-settings") throw new HttpError(404, "Outreach check-in setting not found");
  if (request.method === "GET") return { status: 200, body: await settingsBody(db, discord, now) };
  if (request.method !== "PUT") throw new HttpError(405, "Unsupported check-in settings operation");
  if (!object(input) || Object.keys(input).some((key) => !["enabled", "postEvents", "channelId", "revision"].includes(key)) || typeof input.enabled !== "boolean" || typeof input.postEvents !== "boolean"
    || !(input.channelId === null || typeof input.channelId === "string" && /^\d{10,24}$/.test(input.channelId)) || !Number.isSafeInteger(input.revision) || Number(input.revision) < 0 || Number(input.revision) >= Number.MAX_SAFE_INTEGER - 1) throw new HttpError(400, "Provide valid Discord check-in settings");
  if (input.postEvents && !input.channelId) throw new HttpError(400, "Choose a channel for the event posts");
  const channelId = input.channelId as string | null; const current = await readCheckInSettings(db); let channelName = channelId === current.channelId ? current.channelName : null;
  if (input.enabled && !current.enabled && !await discord.ready()) throw notConnected();
  if (channelId && channelId !== current.channelId) {
    if (!await discord.ready()) throw notConnected();
    const client = await discord.client();
    const channel = await client.request<RawChannel>(`/channels/${encodeURIComponent(channelId)}`, { method: "GET" }).then((result) => result.body, (error: unknown) => { const status = discord.providerStatus(error); if (status === 404 || outreachDiscordDenied(error, status)) return undefined; throw error; });
    if (!channel || !usable(channel) || String(channel.guild_id) !== client.guildId) throw new HttpError(409, "LancerLogin can't see that channel. Choose another, or give the bot permission to view it.");
    channelName = String(channel.name).slice(0, 100);
  }
  const at = new Date(now).toISOString(); const revision = Number(input.revision);
  const results = await db.batch([
    db.prepare(`INSERT INTO hours_check_in_settings(installation_id,enabled,post_events,channel_id,channel_name,revision,updated_at)
      SELECT 'primary',?,?,?,?,?,? WHERE ?=0 OR EXISTS(SELECT 1 FROM hours_check_in_settings WHERE installation_id='primary' AND revision=?)
      ON CONFLICT(installation_id) DO UPDATE SET enabled=excluded.enabled,post_events=excluded.post_events,channel_id=excluded.channel_id,channel_name=excluded.channel_name,revision=excluded.revision,updated_at=excluded.updated_at
      WHERE hours_check_in_settings.revision=excluded.revision-1`).bind(Number(input.enabled), Number(input.postEvents), channelId, channelName, revision + 1, at, revision, revision),
    db.prepare("INSERT INTO audit_log(id,installation_id,actor_user_id,action,target_type,target_id,metadata_json,created_at) SELECT ?,'primary',?,'outreach.check_in_settings_updated','outreach_settings','check-in',?,? WHERE changes()=1")
      .bind(crypto.randomUUID(), actor, JSON.stringify({ enabled: input.enabled, postEvents: input.postEvents, channelId }), at),
  ]);
  if (results[0]?.meta?.changes !== 1) throw new HttpError(409, "Discord check-in settings changed. Reload before saving.");
  // A new channel or a fixed permission deserves another try today.
  await db.prepare("UPDATE hours_check_in_posts SET attempts=1,next_attempt_ms=?,last_error=NULL WHERE installation_id='primary' AND message_id IS NULL AND last_error IS NOT NULL").bind(now).run();
  return { status: 200, body: await settingsBody(db, discord, now) };
}

// The caller must require current Administrator or Operator authority and, for changes, the dashboard origin.
export async function checkInStaffRoute(db: D1Database, actor: string, request: Request, input?: unknown, now = Date.now()): Promise<RouteResult> {
  const path = new URL(request.url).pathname; const timeZone = await outreachTimeZone(db);
  if (path === "/admin/hours/check-ins" && request.method === "GET") {
    const rows = (await db.prepare(`SELECT c.id,trim(m.first_name||' '||m.last_name) AS memberName,m.external_id AS externalId,a.title AS activityTitle,c.activity_id AS activityId,c.service_date AS serviceDate,c.checked_in_ms AS checkedInMs
      FROM hours_check_ins c JOIN members m ON m.installation_id=c.installation_id AND m.id=c.member_id JOIN hours_activities a ON a.installation_id=c.installation_id AND a.id=c.activity_id
      WHERE c.installation_id='primary' ORDER BY c.service_date,c.checked_in_ms,c.id LIMIT 200`).all<{ serviceDate: string; checkedInMs: number }>()).results ?? [];
    return { status: 200, body: { today: instantToCivil(now, timeZone).date, items: rows.map(({ checkedInMs, ...row }) => ({ ...row, checkedInAt: instantToCivil(Number(checkedInMs), timeZone).time.slice(0, 5), startLocal: roundedLocalTime(Number(checkedInMs), timeZone) })) } };
  }
  const match = /^\/admin\/hours\/check-ins\/([^/]+)(\/finish)?$/.exec(path); if (!match) throw new HttpError(404, "Outreach check-in not found");
  const finishing = match[2] !== undefined;
  if (finishing ? request.method !== "POST" : request.method !== "DELETE") throw new HttpError(405, "Unsupported check-in operation");
  const gone = () => new HttpError(409, "That check-in is already finished. Reload the page.");
  const checkIn = await checkInById(db, decodeURIComponent(match[1]!)); if (!checkIn) throw gone();
  if (!finishing) {
    if (!await discardCheckIn(db, { channel: "staff", actor }, checkIn, now)) throw gone();
    return { status: 200, body: { discarded: checkIn.id } };
  }
  if (!object(input) || Object.keys(input).some((key) => !["endLocal", "endOccurrence"].includes(key)) || input.endOccurrence !== undefined && input.endOccurrence !== "earlier" && input.endOccurrence !== "later" || typeof input.endLocal !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.endLocal)) throw new HttpError(400, "Choose an end time");
  const saved = await finishCheckIn(db, { channel: "staff", actor }, checkIn, { local: input.endLocal, ...(input.endOccurrence ? { occurrence: input.endOccurrence as "earlier" | "later" } : {}) }, "", `check-in:${crypto.randomUUID()}`, timeZone, now);
  return { status: 201, body: { entryId: saved.id, durationMinutes: saved.durationMinutes } };
}
