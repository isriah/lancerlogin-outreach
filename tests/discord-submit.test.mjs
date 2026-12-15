// /outreach-submit: choosing the activity a linked member logs. All people, Discord accounts, activities and dates here
// are synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/sdk.mjs";
import { outreachDatabase } from "./helpers/d1.mjs";

const { outreachDiscordAutocomplete, outreachDiscordHandlers } = await import("../src/api/outreach-discord.ts");
const manifest = (await import("../src/manifest.ts")).default;

const discordUser = "100000000000000001";
// 23:30 on 2026-11-20 in New York, and already 2026-11-21 in UTC.
const now = Date.parse("2026-11-21T04:30:00.000Z"); const today = "2026-11-20";
let sequence = 0;
function submit(db, options = {}) {
  const values = { start: "09:00", end: "11:00", ...options };
  return outreachDiscordHandlers["outreach-submit"](db, { id: String(200000000000000000n + BigInt(++sequence)), type: 2, member: { user: { id: discordUser } },
    data: { name: "outreach-submit", options: Object.entries(values).map(([name, value]) => ({ name, value })) } }, now);
}
function linkedDatabase() {
  const db = outreachDatabase();
  db.raw.prepare("UPDATE members SET discord_user_id=? WHERE id='member-a'").run(discordUser);
  return db;
}
function event(db, id, serviceDate, title, { archived = 0, mode = "event" } = {}) {
  db.raw.prepare("INSERT INTO hours_activities(installation_id,id,category_id,mode,service_date,title,archived,created_at,updated_at) VALUES ('primary',?,?,?,?,?,?,'2026-01-01','2026-01-01')")
    .run(id, mode === "event" ? "event" : "other-service", mode, serviceDate, title, archived);
}
const entries = (db) => db.raw.prepare("SELECT activity_id AS activityId,duration_minutes AS minutes FROM hours_entries ORDER BY created_at").all().map((row) => ({ ...row }));

test("required options come first, as Discord demands, and the activity is optional", () => {
  const { options } = manifest.discordCommands.find((command) => command.name === "outreach-submit");
  assert.deepEqual(options.map((option) => [option.name, Boolean(option.required)]), [["start", true], ["end", true], ["activity", false], ["notes", false]]);
});

test("without an activity, today's only Event in the organization's time zone is used and named", async () => {
  const db = linkedDatabase();
  event(db, "today", today, "Test Library Demo"); event(db, "utc-today", "2026-11-21", "Test Tomorrow");
  event(db, "yesterday", "2026-11-19", "Test Yesterday"); event(db, "archived", today, "Test Archived", { archived: 1 }); event(db, "service", today, "Test Service", { mode: "task" });
  assert.match(await submit(db), /^Participation recorded: 120 minutes for Test Library Demo on 2026-11-20\. Receipt: /);
  assert.deepEqual(entries(db), [{ activityId: "today", minutes: 120 }]);
});

test("without an activity and with no Event today, nothing is recorded", async () => {
  const db = linkedDatabase(); event(db, "yesterday", "2026-11-19", "Test Yesterday");
  await assert.rejects(submit(db), { status: 400, message: /no Outreach event today/ });
  assert.deepEqual(entries(db), []);
});

test("several Events today are listed to choose from, with references only where the title is not enough", async () => {
  const db = linkedDatabase();
  event(db, "a", today, "Test Expo"); event(db, "b", today, "Test Parade"); event(db, "c", today, "test parade"); event(db, "d", today, "Test @everyone");
  await assert.rejects(submit(db), (error) => {
    assert.equal(error.status, 400);
    assert.deepEqual(error.message.split("\n").slice(1).sort(), ["- Test Expo", "- Test Parade (reference b)", "- Test everyone (reference d)", "- test parade (reference c)"]);
    return true;
  });
  assert.deepEqual(entries(db), []);
  assert.match(await submit(db, { activity: "Test Expo" }), /for Test Expo on/);
  assert.match(await submit(db, { activity: "c", start: "12:00", end: "13:00" }), /for test parade on/);
});

test("the list of today's Events stays within Discord's message limit", async () => {
  const db = linkedDatabase();
  for (let index = 0; index < 12; index += 1) event(db, `00000000-0000-4000-8000-0000000000${10 + index}`, today, "T".repeat(150));
  await assert.rejects(submit(db), (error) => { assert.ok(error.message.length <= 2000, String(error.message.length)); assert.match(error.message, /- and more$/); return true; });
});

test("a title several dates share means today's; without one today it stays ambiguous", async () => {
  const db = linkedDatabase();
  event(db, "a-old", "2026-11-06", "Test Weekly"); event(db, "b-old", "2026-11-13", "Test Weekly");
  await assert.rejects(submit(db, { activity: "Test Weekly" }), { status: 400, message: /Choose one eligible/ });
  event(db, "c-today", today, "Test Weekly");
  await submit(db, { activity: "test weekly" });
  assert.deepEqual(entries(db).map((entry) => entry.activityId), ["c-today"]);
  event(db, "d-today", today, "Test Weekly");
  await assert.rejects(submit(db, { activity: "Test Weekly", start: "12:00", end: "13:00" }), { status: 400, message: /Choose one eligible/ });
});

const suggest = (db, value = "", account = discordUser) => outreachDiscordAutocomplete["outreach-submit"](db, { option: "activity", value, discordUserId: account }, now);
const reopen = (db, activityId, { expires = now + 60_000, revoked = 0 } = {}) => db.raw.prepare("INSERT INTO hours_reopen_windows(installation_id,id,activity_id,starts_ms,expires_ms,reason,revoked,actor_user_id,created_at,updated_at) VALUES ('primary',?,?,?,?,'Synthetic reopening',?,(SELECT id FROM users LIMIT 1),'2026-01-01','2026-01-01')").run(`window-${++sequence}`, activityId, now - 60_000, expires, revoked);

test("suggestion handlers exist for exactly the commands that declare them", () => {
  assert.deepEqual(Object.keys(outreachDiscordAutocomplete), manifest.discordCommands.filter((command) => command.options?.some((option) => option.autocomplete)).map((command) => command.name));
});

test("suggestions list what the member can log: today's Events first, then the newest", async () => {
  const db = linkedDatabase(); db.raw.exec("UPDATE hours_entry_settings SET reporting_days=30");
  event(db, "service", today, "A Test Service", { mode: "task" }); event(db, "event", today, "Test Expo"); event(db, "recent", "2026-11-06", "Test Fair"); event(db, "first-day", "2026-10-22", "Test First Day");
  event(db, "too-old", "2026-10-21", "Test Too Old"); event(db, "future", "2026-11-21", "Test Future"); event(db, "archived", today, "Test Archived", { archived: 1 });
  const all = [{ name: "Test Expo · Today", value: "event" }, { name: "A Test Service · Today", value: "service" }, { name: "Test Fair · Nov 6", value: "recent" }, { name: "Test First Day · Oct 22", value: "first-day" }];
  assert.deepEqual(await suggest(db), all);
  assert.deepEqual(await suggest(db, " FAIR "), [all[2]]);
  assert.deepEqual(await suggest(db, "%"), [], "typed text is not a pattern");
  assert.match(await submit(db, { activity: "recent" }), /for Test Fair on 2026-11-06/, "a picked suggestion is accepted");
});

test("reopened activities are suggested while the reopening lasts, with the year when it differs", async () => {
  const db = linkedDatabase();
  event(db, "reopened", "2025-12-31", "Test Reopened"); event(db, "expired", "2026-01-02", "Test Expired"); event(db, "revoked", "2026-01-03", "Test Revoked");
  reopen(db, "reopened"); reopen(db, "expired", { expires: now }); reopen(db, "revoked", { revoked: 1 });
  assert.deepEqual(await suggest(db), [{ name: "Test Reopened · Dec 31, 2025", value: "reopened" }]);
});

test("accounts not linked to one active member see no activities", async () => {
  const db = linkedDatabase(); event(db, "event", today, "Test Expo");
  assert.equal((await suggest(db)).length, 1);
  assert.deepEqual(await suggest(db, "", "100000000000000099"), []);
  db.raw.prepare("UPDATE members SET active=0 WHERE id='member-a'").run();
  assert.deepEqual(await suggest(db), []);
});

test("suggestions stay within Discord's limits and keep the date", async () => {
  const db = linkedDatabase();
  for (let index = 0; index < 30; index += 1) event(db, `long-${index}`, today, "T".repeat(150));
  const suggestions = await suggest(db);
  assert.equal(suggestions.length, 25);
  for (const { name } of suggestions) { assert.equal(name.length, 100); assert.match(name, /… · Today$/); }
});
