// Discord check-in and check-out. All people, Discord accounts, channels, events and dates here are synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/sdk.mjs";
import { outreachDatabase } from "./helpers/d1.mjs";

const { outreachDiscordActions, outreachDiscordHandlers } = await import("../src/api/outreach-discord.ts");
const { roundedLocalTime } = await import("../src/api/outreach-check-in.ts");
const { postTime, processCheckInPosts } = await import("../src/api/outreach-check-in-posts.ts");
const { checkInSettingsRoute, checkInStaffRoute } = await import("../src/api/outreach-check-in-routes.ts");
const { outreachBackupAdapter, outreachBackupTables } = await import("../src/api/outreach-backup.ts");
const manifest = (await import("../src/manifest.ts")).default;

const accountA = "100000000000000001"; const accountB = "100000000000000002"; const channel = "700000000000000001"; const today = "2026-12-15";
/** An instant on a New York winter day. */
const at = (time, date = today) => Date.parse(`${date}T${time}:00.000-05:00`);
let sequence = 0;
const interactionId = () => String(200000000000000000n + BigInt(++sequence));

function database({ enabled = 1, posts = 0 } = {}) {
  const db = outreachDatabase();
  db.raw.prepare("UPDATE members SET discord_user_id=? WHERE id='member-a'").run(accountA); db.raw.prepare("UPDATE members SET discord_user_id=? WHERE id='member-b'").run(accountB);
  db.raw.prepare("INSERT INTO hours_check_in_settings(installation_id,enabled,post_events,channel_id,channel_name,revision,updated_at) VALUES('primary',?,?,?,'test-outreach',1,'2026-12-01T00:00:00.000Z')").run(enabled, posts, channel);
  return db;
}
function event(db, id, { date = today, title = `Test ${id}`, start = "09:00", end = "12:00", archived = 0 } = {}) {
  db.raw.prepare("INSERT INTO hours_activities(installation_id,id,category_id,mode,service_date,title,location,archived,event_start_local,event_end_local,created_at,updated_at) VALUES ('primary',?,'event','event',?,?,'Test Library',?,?,?,'2026-01-01','2026-01-01')").run(id, date, title, archived, start, end);
}
const run = (db, now, account = accountA) => outreachDiscordHandlers["outreach-checkin"](db, { id: interactionId(), type: 2, member: { user: { id: account } }, data: { name: "outreach-checkin" } }, now);
const act = (db, id, now, { state = "", values = [], fields = {}, account = accountA } = {}) => outreachDiscordActions[id](db, { id, state, values, fields, picks: {}, discordUserId: account, interactionId: interactionId() }, now, {});
const open = (db) => db.raw.prepare("SELECT id,member_id AS member,activity_id AS activity,service_date AS date FROM hours_check_ins ORDER BY checked_in_ms").all().map((row) => ({ ...row }));
const entries = (db) => db.raw.prepare("SELECT member_id AS member,activity_id AS activity,start_local AS start,end_local AS end,duration_minutes AS minutes,channel FROM hours_entries ORDER BY start_ms").all().map((row) => ({ ...row }));
const audits = (db) => db.raw.prepare("SELECT action FROM audit_log ORDER BY rowid").all().map((row) => row.action);
const buttons = (reply) => reply.rows.flatMap((row) => row.buttons ?? []).map((button) => button.action);

test("a member checks in, sees it, and checks out into one entry", async () => {
  const db = database(); event(db, "parade", { title: "Test Robot Parade" });
  const ready = await run(db, at("09:01"));
  assert.deepEqual([ready.card.title, ready.card.description, buttons(ready)], ["Test Robot Parade", "Today, 9:00 AM to 12:00 PM\nTest Library", ["check-in"]]);
  const checkedIn = await act(db, "check-in", at("09:02"), { state: "parade" });
  assert.equal(checkedIn.update, true); assert.equal(checkedIn.card.title, "Checked in at 9:02 AM"); assert.deepEqual(buttons(checkedIn), ["check-out"]);
  assert.equal((await run(db, at("10:00"))).card.title, "Checked in at 9:02 AM", "the command rebuilds a message Discord removed");
  const [{ id }] = open(db);
  const done = await act(db, "check-out", at("12:04"), { state: id });
  assert.equal(done.update, true); assert.equal(done.card.title, "Hours logged"); assert.deepEqual(done.card.fields.map((field) => field.value), ["Dec 15, 2026", "9:00 AM to 12:05 PM", "3.08 hours"]); assert.match(done.card.footer, /nearest 5 minutes/);
  assert.deepEqual(entries(db), [{ member: "member-a", activity: "parade", start: "09:00", end: "12:05", minutes: 185, channel: "discord" }]);
  assert.deepEqual(open(db), []);
  assert.match(await act(db, "check-out", at("12:04"), { state: id }), /already finished/, "a second click logs nothing more");
  assert.equal(entries(db).length, 1); assert.deepEqual(audits(db), ["outreach.checked_in", "outreach.entry_created"]);
});

test("clicking Check in twice, or at a second event, keeps the first check-in", async () => {
  const db = database(); event(db, "a"); event(db, "b");
  const choose = await run(db, at("09:00")); assert.deepEqual(choose.rows[0].dropdown.choices.map((choice) => [choice.value, choice.description]), [["a", "Starts at 9:00 AM"], ["b", "Starts at 9:00 AM"]]);
  assert.equal((await act(db, "check-in-choose", at("09:00"), { values: ["b"] })).card.description, "Test b");
  for (const state of ["b", "a"]) assert.equal((await act(db, "check-in", at("09:30"), { state })).card.title, "Checked in at 9:00 AM");
  assert.deepEqual(open(db).map((row) => row.activity), ["b"]);
  await act(db, "event-check-in", at("09:31"), { state: "a", account: accountB }); assert.equal(open(db).length, 2, "another member is separate");
});

test("nothing is recorded for another day's event, an archived one, an unlinked account or while check-in is off", async () => {
  const db = database(); event(db, "yesterday", { date: "2026-12-14" }); event(db, "gone", { archived: 1 });
  assert.match(await run(db, at("09:00")), /no Outreach event today/);
  event(db, "today");
  assert.match(await act(db, "event-check-in", at("09:00"), { state: "yesterday" }), /isn't today, so you weren't checked in/); assert.match(await act(db, "check-in", at("09:00"), { state: "gone" }), /weren't checked in/);
  for (const account of ["100000000000000099"]) { assert.match(await run(db, at("09:00"), account), /not linked/); assert.match(await act(db, "event-check-in", at("09:00"), { state: "today", account }), /not linked/); }
  db.raw.exec("UPDATE members SET active=0 WHERE id='member-b'"); assert.match(await act(db, "event-check-in", at("09:00"), { state: "today", account: accountB }), /not linked/);
  db.raw.exec("UPDATE hours_check_in_settings SET enabled=0");
  assert.match(await run(db, at("09:00")), /turned off/); assert.match(await act(db, "event-check-in", at("09:00"), { state: "today" }), /turned off/);
  assert.deepEqual(open(db), []);
});

test("turning check-in off still lets a member finish", async () => {
  const db = database(); event(db, "today"); await act(db, "check-in", at("09:00"), { state: "today" });
  db.raw.exec("UPDATE hours_check_in_settings SET enabled=0");
  assert.equal((await run(db, at("10:00"))).card.title, "Checked in at 9:00 AM");
  assert.equal((await act(db, "event-check-out", at("11:00"), { state: "today" })).card.title, "Hours logged");
});

test("a forgotten check-out logs nothing until the member gives an end time", async () => {
  const db = database(); event(db, "toys", { date: "2026-12-12", title: "Test Toy Drive" }); event(db, "today");
  await act(db, "check-in", at("09:02", "2026-12-12"), { state: "toys" }); const [{ id }] = open(db);
  const reminder = await run(db, at("08:30"));
  assert.equal(reminder.card.title, "You didn't check out"); assert.deepEqual(buttons(reminder), ["end-time", "not-there", "check-in-view"]);
  assert.equal((await act(db, "check-out", at("08:30"), { state: id })).card.title, "You didn't check out", "an old Check out button does not use today's time");
  assert.deepEqual(entries(db), []);
  const report = await outreachDiscordHandlers["outreach-report"](db, { id: interactionId(), member: { user: { id: accountA } }, data: { name: "outreach-report" } }, at("08:30")); assert.ok(buttons(report).includes("check-in-view"));

  assert.equal((await act(db, "check-in", at("08:55"), { state: "today" })).card.title, "Checked in at 8:55 AM", "it does not block today's event");
  assert.deepEqual(buttons(await run(db, at("09:00"))), ["check-out", "check-in-view"]);
  const { form } = await act(db, "end-time", at("09:00"), { state: id });
  assert.deepEqual([form.action, form.state, form.fields[0].description], ["finish-check-in", id, "Test Toy Drive, Dec 12, from 9:00 AM"]);
  assert.match(await act(db, "finish-check-in", at("09:00"), { state: id, fields: { end: "2:00" } }), /AM or PM/);
  for (const [end, reason] of [["8 AM", /at least 5 minutes/], ["12:02 PM", /five-minute/]]) { const refused = await act(db, "finish-check-in", at("09:00"), { state: id, fields: { end } }); assert.match(refused.card.description, reason); assert.match(refused.card.description, /still open/); assert.deepEqual(buttons(refused), ["end-time", "not-there"]); }
  assert.equal(open(db).length, 2);
  const done = await act(db, "finish-check-in", at("09:00"), { state: id, fields: { end: "12 PM", notes: " Synthetic note " } }); assert.equal(done.card.title, "Hours logged");
  assert.deepEqual(entries(db).map((entry) => [entry.activity, entry.start, entry.end]), [["toys", "09:00", "12:00"]]); assert.equal(db.raw.prepare("SELECT task_notes AS notes FROM hours_entries").get().notes, "Synthetic note");
});

test("I wasn't there removes the check-in, and only for the member whose it is", async () => {
  const db = database(); event(db, "today"); await act(db, "check-in", at("09:00"), { state: "today" }); const [{ id }] = open(db);
  for (const [action, options] of [["not-there", {}], ["end-time", {}], ["check-out", {}], ["finish-check-in", { fields: { end: "10 AM" } }]]) assert.match(await act(db, action, at("10:30"), { state: id, account: accountB, ...options }), /isn't yours/, action);
  assert.equal(await act(db, "event-check-out", at("10:30"), { state: "today", account: accountB }), "You aren't checked in to this event.");
  assert.equal(open(db).length, 1);
  assert.equal((await act(db, "not-there", at("10:30"), { state: id })).card.title, "Check-in removed");
  assert.deepEqual([open(db), entries(db)], [[], []]); assert.equal(audits(db).at(-1), "outreach.check_in_discarded");
});

test("a check-out the entry rules refuse leaves the check-in open", async () => {
  const db = database(); event(db, "today"); await act(db, "check-in", at("09:00"), { state: "today" }); const [{ id }] = open(db);
  assert.match((await act(db, "check-out", at("09:02"), { state: id })).card.description, /at least 5 minutes/);
  await outreachDiscordActions.log(db, { id: "log", state: "", values: [], picks: { activity: ["today"] }, fields: { start: "9:30 AM", end: "10 AM" }, discordUserId: accountA, interactionId: interactionId() }, at("10:30"), {});
  assert.match((await act(db, "check-out", at("11:00"), { state: id })).card.description, /overlaps/);
  assert.equal(open(db).length, 1); assert.equal(entries(db).length, 1);
  db.raw.exec("UPDATE hours_entry_settings SET reporting_days=1"); assert.match((await act(db, "finish-check-in", at("09:00", "2026-12-20"), { state: id, fields: { end: "9:30 AM" } })).card.description, /reporting window/);
});

test("times round to the nearest five minutes and stay on the event's day", () => {
  for (const [time, rounded] of [["09:02", "09:00"], ["09:03", "09:05"], ["00:01", "00:00"], ["23:59", "23:55"]]) assert.equal(roundedLocalTime(at(time), "America/New_York"), rounded, time);
});

test("archiving or moving an event does not strand its check-ins", async () => {
  const db = database(); event(db, "moved"); event(db, "ended"); await act(db, "check-in", at("09:00"), { state: "moved" }); await act(db, "check-in", at("09:00"), { state: "ended", account: accountB });
  const [moved, ended] = ["member-a", "member-b"].map((member) => open(db).find((row) => row.member === member));
  db.raw.exec("UPDATE hours_activities SET service_date='2026-12-16',revision=revision+1 WHERE id='moved'; UPDATE hours_activities SET archived=1,revision=revision+1 WHERE id='ended'");
  assert.equal((await act(db, "event-check-in", at("09:00", "2026-12-16"), { state: "moved" })).card.title, "Checked in at 9:00 AM");
  assert.equal((await act(db, "event-check-out", at("10:00", "2026-12-16"), { state: "moved" })).card.fields[0].value, "Dec 16, 2026", "the post's button finishes today's, not the older one");
  assert.equal((await act(db, "finish-check-in", at("11:00", "2026-12-16"), { state: moved.id, fields: { end: "11 AM" } })).card.fields[0].value, "Dec 15, 2026");
  assert.equal((await staff(db, "POST", `/${ended.id}/finish`, { endLocal: "10:00" }, at("11:00", "2026-12-16"))).status, 201);
  assert.deepEqual(open(db), []); assert.equal(entries(db).length, 3);
  const { submitOutreachEntry } = await import("../src/api/outreach-entries.ts");
  await assert.rejects(submitOutreachEntry(db, { channel: "discord", discordUserId: accountB }, { activityId: "ended", serviceDate: today, startLocal: "13:00", endLocal: "14:00", taskNotes: "", idempotencyKey: "synthetic-archived-entry", expectedTimeZone: "America/New_York" }, at("15:00")), { status: 409 }, "an ordinary entry still needs an active activity");
});

test("the hour that repeats when clocks go back can be finished", async () => {
  const day = "2026-11-01"; const first = (time) => Date.parse(`${day}T${time}:00.000-04:00`); const second = (time) => Date.parse(`${day}T${time}:00.000-05:00`);
  const db = database(); event(db, "night", { date: day, start: "00:00", end: "03:00" }); const stay = async (from, to) => { await act(db, "check-in", from, { state: "night" }); const result = await act(db, "check-out", to, { state: open(db)[0].id }); return result.card.title; };
  assert.equal(await stay(first("01:40"), second("01:20")), "Hours logged"); assert.equal(entries(db).at(-1).minutes, 40);
  assert.equal(await stay(second("01:30"), second("02:30")), "Hours logged"); assert.equal(entries(db).at(-1).minutes, 60);
  const late = database(); event(late, "night", { date: day, start: "00:00", end: "03:00" }); await act(late, "check-in", first("00:30"), { state: "night" });
  assert.equal((await staff(late, "POST", `/${open(late)[0].id}/finish`, { endLocal: "01:30", endOccurrence: "later" }, second("04:00"))).body.durationMinutes, 120);
});

const staff = (db, method, path, body, now = at("12:00")) => checkInStaffRoute(db, "admin", new Request(`https://api.example.test/admin/hours/check-ins${path}`, { method }), body, now);
test("Staff see open check-ins, enter an end time at any age or discard", async () => {
  const db = database(); event(db, "old", { date: "2026-01-10" }); event(db, "today"); db.raw.exec("UPDATE hours_entry_settings SET reporting_days=30");
  await act(db, "check-in", at("09:02", "2026-01-10"), { state: "old" }); await act(db, "check-in", at("09:07"), { state: "today", account: accountB }); const [old, current] = open(db);
  const listed = await staff(db, "GET", ""); assert.equal(listed.body.today, today);
  assert.deepEqual(listed.body.items.map((item) => [item.memberName, item.serviceDate, item.checkedInAt, item.startLocal]), [["Test Student A", "2026-01-10", "09:02", "09:00"], ["Test Student B", today, "09:07", "09:05"]]);
  await assert.rejects(staff(db, "POST", `/${old.id}/finish`, { endLocal: "09:00" }), { status: 400 }); await assert.rejects(staff(db, "POST", `/${current.id}/finish`, { endLocal: "13:00" }), { status: 400, message: /future/ }); await assert.rejects(staff(db, "POST", `/${old.id}/finish`, { endLocal: "noon" }), { status: 400 });
  assert.equal((await staff(db, "POST", `/${old.id}/finish`, { endLocal: "11:00" })).body.durationMinutes, 120);
  assert.deepEqual(entries(db).map((entry) => [entry.member, entry.channel]), [["member-a", "staff"]]);
  await assert.rejects(staff(db, "POST", `/${old.id}/finish`, { endLocal: "11:00" }), { status: 409 });
  assert.equal((await staff(db, "DELETE", `/${current.id}`)).status, 200); assert.deepEqual(open(db), []); await assert.rejects(staff(db, "DELETE", `/${current.id}`), { status: 409 }); await assert.rejects(staff(db, "PATCH", `/${current.id}`), { status: 405 });
});

function discord({ ready = true, failure, channels = [{ id: channel, name: "test-outreach", type: 0, guild_id: "g" }, { id: "700000000000000002", name: "voice", type: 2, guild_id: "g" }] } = {}) {
  const sent = []; const refuse = (status) => status === 403 ? Object.assign(new Error("Discord denied this request. secret detail"), { status: 502 }) : Object.assign(new Error("secret detail"), { discord: status });
  return { sent, ready: async () => ready, providerStatus: (error) => error.discord, retryAfterMs: (error) => error.retryAfterMs, message: (message) => ({ message, allowed_mentions: { parse: [] } }),
    client: async () => ({ guildId: "g", async request(path, init) {
      if (init.method === "POST") { sent.push({ path, body: JSON.parse(init.body) }); const status = typeof failure === "function" ? failure(sent.length) : failure; if (status) throw refuse(status); return { body: { id: "800000000000000001" } }; }
      if (path.endsWith("/channels")) return { body: channels }; const found = channels.find((item) => path === `/channels/${item.id}`); if (!found) throw refuse(404); return { body: found };
    } }) };
}
test("each event is posted once on its day, with buttons for anyone in the channel", async () => {
  const db = database({ posts: 1 }); event(db, "later", { start: "13:00", end: "15:00" }); event(db, "early", { start: "07:30", end: "08:30" }); event(db, "tomorrow", { date: "2026-12-16" }); event(db, "archived", { archived: 1 });
  const service = discord();
  assert.deepEqual(await processCheckInPosts(db, service, at("06:25")), { posted: 0 }); assert.deepEqual(await processCheckInPosts(db, service, at("06:30")), { posted: 1 });
  assert.deepEqual(await processCheckInPosts(db, service, at("07:55")), { posted: 0 }); assert.deepEqual(await processCheckInPosts(db, service, at("08:00")), { posted: 1 }); assert.deepEqual(await processCheckInPosts(db, service, at("08:05")), { posted: 0 });
  assert.deepEqual(service.sent.map(({ path, body }) => [path, body.message.rows[0].buttons.map((button) => [button.action, button.state]), body.enforce_nonce, body.nonce.length <= 25, body.allowed_mentions]), ["early", "later"].map((id) => [`/channels/${channel}/messages`, [["event-check-in", id], ["event-check-out", id]], true, true, { parse: [] }]));
  assert.deepEqual([null, "09:00", "08:59", "07:30", "00:30"].map(postTime), ["08:00", "08:00", "07:59", "06:30", "00:00"]);
});

test("a post that fails is retried a few times, explained to Admins and tried again after a change", async () => {
  const db = database({ posts: 1 }); event(db, "today"); const service = discord({ failure: 403 }); let now = at("08:00");
  for (let round = 0; round < 8; round += 1) { await processCheckInPosts(db, service, now); await processCheckInPosts(db, service, now + 60_000); now += 300_000; }
  assert.equal(service.sent.length, 5, "one try per run, five in all");
  const settings = (body, method = "PUT", use = discord()) => checkInSettingsRoute(db, use, "admin", new Request("https://api.example.test/admin/hours/check-in-settings", { method }), body, now);
  const shown = await settings(undefined, "GET"); assert.match(shown.body.problem, /can't post in that channel/); assert.doesNotMatch(JSON.stringify(shown.body), /secret/);
  const ended = now; now = at("12:30"); assert.equal((await settings(undefined, "GET")).body.problem, null, "an event that has ended is never posted, so there is nothing to try again"); now = ended;
  assert.equal((await settings({ enabled: true, postEvents: true, channelId: channel, revision: 1 })).body.problem, null);
  assert.deepEqual(await processCheckInPosts(db, discord(), now), { posted: 1 });
  for (const options of [{ posts: 0 }, { enabled: 0, posts: 1 }]) { const off = database(options); event(off, "today"); assert.deepEqual(await processCheckInPosts(off, discord(), at("09:00")), { posted: 0 }); }
  const paused = database({ posts: 1 }); event(paused, "today"); assert.deepEqual(await processCheckInPosts(paused, discord({ ready: false }), at("09:00")), { posted: 0 }); assert.equal(paused.raw.prepare("SELECT COUNT(*) AS count FROM hours_check_in_posts").get().count, 0);
});

test("check-in is off until an Admin turns it on with a channel the bot can see", async () => {
  const db = outreachDatabase(); const call = (method, body, use = discord(), path = "") => checkInSettingsRoute(db, use, "admin", new Request(`https://api.example.test/admin/hours/check-in-settings${path}`, { method }), body, at("09:00"));
  assert.deepEqual((await call("GET")).body, { enabled: false, postEvents: false, channelId: null, channelName: null, revision: 0, discordReady: true, problem: null });
  assert.deepEqual((await call("GET", undefined, discord(), "/channels")).body.channels, [{ id: channel, name: "test-outreach" }], "voice channels cannot hold the post");
  const on = { enabled: true, postEvents: false, channelId: null, revision: 0 };
  const denied = discord(); const client = await denied.client(); denied.client = async () => ({ ...client, request: async () => { throw Object.assign(new Error("Discord denied this request"), { status: 502 }); } });
  await assert.rejects(call("PUT", { ...on, channelId: channel }, denied), { status: 409, message: /can't see that channel/ });
  for (const [body, status] of [[{ ...on, postEvents: true }, 400], [{ ...on, enabled: 1 }, 400], [{ ...on, channelId: "general" }, 400], [{ ...on, extra: 1 }, 400], [{ ...on, channelId: "700000000000000009" }, 409], [{ ...on, channelId: "700000000000000002" }, 409]]) await assert.rejects(call("PUT", body), { status }, JSON.stringify(body));
  await assert.rejects(call("PUT", on, discord({ ready: false })), { status: 409, message: /not set up/ });
  assert.deepEqual((await call("PUT", { ...on, postEvents: true, channelId: channel })).body, { enabled: true, postEvents: true, channelId: channel, channelName: "test-outreach", revision: 1, discordReady: true, problem: null });
  await assert.rejects(call("PUT", on), { status: 409, message: /changed/ }, "someone else saved first");
  assert.equal((await call("PUT", { enabled: false, postEvents: false, channelId: channel, revision: 1 }, discord({ ready: false }))).body.enabled, false, "it can be turned off while Discord is not set up");
});

test("backups carry check-ins and the setting, and older ones leave check-in off", () => {
  const db = database({ posts: 1 }); event(db, "today"); db.raw.exec(`INSERT INTO hours_check_ins VALUES('primary','open-1','member-a','today','${today}',${at("09:00")},'2026-12-15T14:00:00.000Z')`);
  const exported = Object.fromEntries(Object.entries(outreachBackupTables).map(([table, columns]) => [table, db.raw.prepare(`SELECT ${columns.join(",")} FROM ${table}`).all().map((row) => ({ ...row }))]));
  assert.doesNotThrow(() => outreachBackupAdapter.validate(exported)); assert.equal(exported.hours_check_ins.length, 1); assert.equal(outreachBackupAdapter.version, manifest.backup.version);
  for (const table of ["hours_check_in_settings", "hours_check_ins"]) assert.deepEqual(outreachBackupTables[table], db.raw.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((row) => row.name), `${table} leaves no column out`);
  const { hours_check_in_settings: _settings, hours_check_ins: _open, ...version5 } = structuredClone(exported);
  const upgraded = outreachBackupAdapter.normalize(version5, 5, { backupSchemaVersion: 44, coreSection: false, exportedAt: "2026-12-15T00:00:00.000Z" });
  assert.deepEqual([upgraded.hours_check_in_settings, upgraded.hours_check_ins, upgraded.hours_activities], [[], [], exported.hours_activities]);
  const restored = outreachBackupAdapter.neutralize(exported); assert.deepEqual([restored.hours_check_in_settings[0].enabled, restored.hours_check_in_settings[0].post_events, restored.hours_check_ins.length], [1, 0, 1], "a restore never posts to a channel by itself");
  const bad = (table, change) => assert.throws(() => outreachBackupAdapter.validate({ ...exported, [table]: [{ ...exported[table][0], ...change }] }), { status: 400 });
  bad("hours_check_in_settings", { enabled: 2 }); bad("hours_check_in_settings", { channel_id: null }); bad("hours_check_in_settings", { channel_id: "../x" }); bad("hours_check_ins", { checked_in_ms: 0 }); bad("hours_check_ins", { service_date: "today" });
});

test("deleting Outreach's data removes every check-in table, whatever order the steps run in", async () => {
  const { outreachCleanupSteps } = await import("../src/api/outreach-lifecycle.ts");
  const db = database({ posts: 1 }); event(db, "today"); await act(db, "check-in", at("09:00"), { state: "today" }); await processCheckInPosts(db, discord(), at("09:00"));
  db.raw.exec("PRAGMA foreign_keys=ON");
  for (const step of outreachCleanupSteps) if (step.kind === "delete" && step.table.startsWith("hours_")) db.raw.exec(`DELETE FROM ${step.table}`);
  for (const table of manifest.persistence.tables.filter((name) => name.startsWith("hours_check_in"))) assert.equal(db.raw.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 0, table);
});
