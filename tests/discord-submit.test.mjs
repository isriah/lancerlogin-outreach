// /outreach-submit: choosing the activity a linked member logs. All people, Discord accounts, activities and dates here
// are synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/sdk.mjs";
import { outreachDatabase } from "./helpers/d1.mjs";

const { outreachDiscordActions, outreachDiscordAutocomplete, outreachDiscordHandlers } = await import("../src/api/outreach-discord.ts");
const { parseDiscordTime } = await import("../src/shared/outreach-discord-time.ts");
const manifest = (await import("../src/manifest.ts")).default;

const discordUser = "100000000000000001";
// 23:30 on 2026-11-20 in New York, and already 2026-11-21 in UTC.
const now = Date.parse("2026-11-21T04:30:00.000Z"); const today = "2026-11-20";
let sequence = 0;
function submit(db, options = {}) {
  const values = { start: "09:00", end: "11:00", ...options };
  return outreachDiscordHandlers["outreach-submit"](db, { id: String(200000000000000000n + BigInt(++sequence)), type: 2, member: { user: { id: discordUser } },
    data: { name: "outreach-submit", options: Object.entries(values).filter(([, value]) => value !== undefined).map(([name, value]) => ({ name, value })) } }, now);
}
/** A click, choice or sent form, as Core hands it to the plugin. */
function act(db, id, { state = "", values = [], fields = {}, picks = {}, account = discordUser, interactionId = String(200000000000000000n + BigInt(++sequence)) } = {}) {
  return outreachDiscordActions[id](db, { id, state, values, fields, picks, discordUserId: account, interactionId }, now, {});
}
const send = (db, activity, start, end, extra = {}) => act(db, "log", { picks: { activity: [activity] }, fields: { start, end, notes: "" }, ...extra });
const field = (reply, id) => reply.form.fields.find((item) => item.id === id);
const chosen = (reply) => field(reply, "activity").choices.filter((choice) => choice.selected).map((choice) => choice.value);
const corrections = (db) => db.raw.prepare("SELECT entry_id AS entryId,activity_id AS activityId,kind,proposed_start_local AS start,proposed_end_local AS end,proposed_duration_minutes AS minutes,member_note AS note,message,status FROM hours_correction_requests ORDER BY rowid").all().map((row) => ({ ...row }));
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

test("every option is optional, so the command alone can open the form", () => {
  const { options } = manifest.discordCommands.find((command) => command.name === "outreach-submit");
  assert.deepEqual(options.map((option) => [option.name, Boolean(option.required)]), [["activity", false], ["start", false], ["end", false], ["notes", false]]);
});

test("without an activity, today's only Event in the organization's time zone is used and named", async () => {
  const db = linkedDatabase();
  event(db, "today", today, "Test Library Demo"); event(db, "utc-today", "2026-11-21", "Test Tomorrow");
  event(db, "yesterday", "2026-11-19", "Test Yesterday"); event(db, "archived", today, "Test Archived", { archived: 1 }); event(db, "service", today, "Test Service", { mode: "task" });
  const { card, rows } = await submit(db); const id = db.raw.prepare("SELECT id FROM hours_entries").get().id;
  assert.deepEqual(card, { title: "Hours logged", description: "Test Library Demo", color: "#23a55a", fields: [{ name: "Date", value: "Nov 20, 2026", inline: true }, { name: "Time", value: "9:00 AM to 11:00 AM", inline: true }, { name: "Total", value: "2.00 hours", inline: true }] });
  assert.deepEqual(rows, [{ buttons: [{ action: "correct", state: id, label: "Request a correction" }, { action: "report", label: "View my report" }] }]);
  assert.deepEqual(entries(db), [{ activityId: "today", minutes: 120 }]);
});

test("with no Event today, or several, the form opens with the times already typed and nothing is recorded", async () => {
  const db = linkedDatabase(); event(db, "yesterday", "2026-11-19", "Test Yesterday");
  const none = await submit(db, { notes: "Synthetic note" });
  assert.deepEqual([field(none, "start").value, field(none, "end").value, field(none, "notes").value, chosen(none)], ["09:00", "11:00", "Synthetic note", []]);
  event(db, "a", today, "Test Expo"); event(db, "b", today, "Test Parade");
  const several = await submit(db);
  assert.deepEqual(chosen(several), [], "Outreach does not guess between two Events");
  assert.deepEqual(field(several, "activity").choices.map((choice) => choice.label), ["Test Expo · Today", "Test Parade · Today", "Test Yesterday · Nov 19"]);
  assert.deepEqual(entries(db), []);
});

test("a title several dates share means today's; without one today it stays ambiguous", async () => {
  const db = linkedDatabase();
  event(db, "a-old", "2026-11-06", "Test Weekly"); event(db, "b-old", "2026-11-13", "Test Weekly");
  assert.match((await submit(db, { activity: "Test Weekly" })).card.description, /Choose one eligible/);
  event(db, "c-today", today, "Test Weekly");
  await submit(db, { activity: "test weekly" });
  assert.deepEqual(entries(db).map((entry) => entry.activityId), ["c-today"]);
  event(db, "d-today", today, "Test Weekly");
  assert.match((await submit(db, { activity: "Test Weekly", start: "12:00", end: "13:00" })).card.description, /Choose one eligible/);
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
  assert.equal((await submit(db, { activity: "recent" })).card.description, "Test Fair", "a picked suggestion is accepted");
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

test("the command alone opens a form with today's only Event chosen and no times filled in", async () => {
  const db = linkedDatabase(); event(db, "today", today, "Test Library Demo"); event(db, "older", "2026-11-06", "Test Fair"); event(db, "service", today, "Test Service", { mode: "task" });
  const opened = await submit(db, { start: undefined, end: undefined });
  assert.equal(opened.form.action, "log"); assert.deepEqual(chosen(opened), ["today"]);
  assert.deepEqual([field(opened, "start").value, field(opened, "end").value], [undefined, undefined], "the Event's own hours are never assumed");
  assert.deepEqual(chosen(await submit(db, { activity: "Test Fair", end: undefined })), ["older"], "a named activity wins");
  assert.equal(await act(linkedDatabase(), "log-hours"), "There are no Outreach activities to log right now. Ask Staff to add yours.");
  assert.match(await act(db, "log-hours", { account: "100000000000000099" }), /not linked/);
});

test("a chosen activity stays in the form when 25 newer ones would push it out", async () => {
  const db = linkedDatabase(); db.raw.exec("UPDATE hours_entry_settings SET reporting_days=30");
  event(db, "oldest", "2026-11-01", "Test Oldest"); for (let index = 0; index < 30; index += 1) event(db, `new-${index}`, "2026-11-19", `Test New ${index}`);
  const opened = await act(db, "log-hours", { state: "oldest" });
  assert.equal(field(opened, "activity").choices.length, 25); assert.deepEqual(chosen(opened), ["oldest"]);
});

test("a sent form records the entry once, with times as people write them", async () => {
  const db = linkedDatabase(); event(db, "today", today, "Test Library Demo");
  const interactionId = "300000000000000001";
  const first = await send(db, "today", "1:30 pm", "14:30", { interactionId });
  assert.equal(first.card.title, "Hours logged"); assert.equal(first.card.fields[1].value, "1:30 PM to 2:30 PM");
  assert.equal((await send(db, "today", "1:30 pm", "14:30", { interactionId })).card.title, "Hours already logged");
  assert.deepEqual(entries(db), [{ activityId: "today", minutes: 60 }]);
});

test("a refused form records nothing, says why and offers the same activity again", async () => {
  const db = linkedDatabase(); event(db, "today", today, "Test Library Demo"); await send(db, "today", "9 AM", "10 AM");
  for (const [start, end, reason] of [["2:00", "3:00", /AM or PM/], ["noon", "1 PM", /AM or PM/], ["10 AM", "9 AM", /after the start/], ["10 AM", "10 AM", /after the start/], ["9:02 AM", "10 AM", /five-minute/], ["9:30 AM", "10:30 AM", /overlaps/], ["11 PM", "11:55 PM", /future/]]) {
    const { card, rows } = await send(db, "today", start, end);
    assert.equal(card.title, "Hours not logged"); assert.match(card.description, reason, `${start} to ${end}`);
    assert.deepEqual(rows, [{ buttons: [{ action: "log-hours", state: "today", label: "Try again", style: "primary" }] }]);
  }
  assert.match((await send(db, "missing", "11 AM", "12 PM")).card.description, /no longer open/);
  assert.match((await send(db, "today", "11 AM", "12 PM", { account: "100000000000000099" })).card.description, /identity is unavailable/);
  assert.equal(entries(db).length, 1);
});

test("typed times never turn an afternoon into the early morning", () => {
  for (const [typed, time] of [["9 AM", "09:00"], ["9am", "09:00"], [" 9:05 a.m. ", "09:05"], ["12 AM", "00:00"], ["12:30 PM", "12:30"], ["2:30 PM", "14:30"], ["14:30", "14:30"], ["09:00", "09:00"], ["00:15", "00:15"]]) assert.equal(parseDiscordTime(typed), time, typed);
  for (const typed of ["2:00", "9", "13 PM", "0 AM", "24:00", "9:60 AM", "930", "", "9:00 XM", "9:0 AM"]) assert.equal(parseDiscordTime(typed), undefined, typed);
});

test("a correction carries the new times for the member's own entry and changes nothing until Staff review", async () => {
  const db = linkedDatabase(); event(db, "today", today, `Test ${"L".repeat(120)}`); await send(db, "today", "9 AM", "11 AM");
  const id = db.raw.prepare("SELECT id FROM hours_entries").get().id;
  for (const opened of [await act(db, "correct", { state: id }), await act(db, "correct-entry", { values: [id] })]) {
    assert.deepEqual([opened.form.action, opened.form.state], ["send-correction", id]);
    assert.deepEqual(opened.form.fields.map((item) => [item.id, item.required !== false]), [["change", true], ["start", false], ["end", false], ["note", false]]);
    assert.ok(field(opened, "change").description.length <= 100); assert.match(field(opened, "change").description, /…, Nov 20, 9:00 AM to 11:00 AM$/);
    assert.deepEqual(field(opened, "change").choices, [{ label: "Change the times", value: "change", selected: true }, { label: "Remove this entry", value: "remove" }]);
    // The entry's own times are filled in to edit, and nothing has to be written.
    assert.deepEqual([field(opened, "start").value, field(opened, "end").value], ["9:00 AM", "11:00 AM"]);
  }
  const sent = await act(db, "send-correction", { state: id, picks: { change: ["change"] }, fields: { start: "9:00 AM", end: "11:30 am", note: "" } });
  assert.equal(sent.update, true); assert.equal(sent.card.title, "Correction requested"); assert.equal(sent.card.footer, "Your hours change only after Staff review.");
  assert.deepEqual(sent.card.fields.at(-1), { name: "Requested", value: "9:00 AM to 11:30 AM · 2.50 hours" });
  assert.deepEqual(sent.rows, [{ buttons: [{ action: "report", label: "View my report" }] }]);
  assert.deepEqual(corrections(db), [{ entryId: id, activityId: null, kind: "change", start: "09:00", end: "11:30", minutes: 150, note: null, message: "Change hours: 9:00 AM to 11:30 AM", status: "open" }]);
  assert.equal(entries(db)[0].minutes, 120);

  // What the member can fix is said plainly, and nothing is stored.
  assert.match(await act(db, "send-correction", { state: id, picks: { change: ["change"] }, fields: { start: "9", end: "11 AM" } }), /AM or PM/);
  assert.equal(await act(db, "send-correction", { state: id, picks: { change: ["change"] }, fields: { start: "11 AM", end: "9 AM" } }), "The end time must be after the start time.");
  assert.equal(await act(db, "send-correction", { state: id, picks: { change: ["change"] }, fields: { start: "9 AM", end: "11 AM" } }), "Those are the entry's current times");
  assert.match(await act(db, "send-correction", { state: id, picks: { change: ["change"] }, fields: { start: "9:02 AM", end: "11 AM" } }), /five-minute/);
  assert.equal(corrections(db).length, 1);

  // Removal needs no times, and a note is kept when given.
  const removal = await act(db, "send-correction", { state: id, picks: { change: ["remove"] }, fields: { start: "9:00 AM", end: "11:00 AM", note: " Wrong event. " } });
  assert.deepEqual(removal.card.fields.at(-1), { name: "Requested", value: "Remove this entry" });
  assert.deepEqual(corrections(db)[1], { entryId: id, activityId: null, kind: "remove", start: null, end: null, minutes: null, note: "Wrong event.", message: "Remove this entry", status: "open" });

  db.raw.prepare("UPDATE members SET discord_user_id='100000000000000002' WHERE id='member-b'").run();
  for (const reply of [await act(db, "correct", { state: id, account: "100000000000000002" }), await act(db, "send-correction", { state: id, picks: { change: ["remove"] }, account: "100000000000000002" }), await act(db, "correct-entry"), await act(db, "correct", { state: "missing" })]) assert.match(reply, /isn't yours/, "another member's entry, or none");
  assert.equal(corrections(db).length, 2);
});

test("every action the messages use is declared with its kind and has a handler", () => {
  assert.deepEqual(Object.keys(outreachDiscordActions).sort(), manifest.discordActions.map((action) => action.id).sort());
  assert.deepEqual(Object.fromEntries(manifest.discordActions.map((action) => [action.id, action.kind])), { "log-hours": "button", log: "form", report: "button", correct: "button", "correct-entry": "dropdown", "send-correction": "form", "send-missing": "form",
    "check-in": "button", "check-in-choose": "dropdown", "check-in-view": "button", "check-out": "button", "event-check-in": "button", "event-check-out": "button", "end-time": "button", "finish-check-in": "form", "not-there": "button" });
});

const correctionCommand = (db, account = discordUser) => outreachDiscordHandlers["outreach-correction"](db, { id: String(200000000000000000n + BigInt(++sequence)), type: 2, member: { user: { id: account } }, data: { name: "outreach-correction" } }, now);
const requests = (db) => db.raw.prepare("SELECT entry_id AS entryId,activity_id AS activityId,message,status FROM hours_correction_requests ORDER BY rowid").all().map((row) => ({ ...row }));

test("/outreach-correction lists the member's own entries, newest first, and asks for no receipt", async () => {
  assert.equal(manifest.discordCommands.find((command) => command.name === "outreach-correction").options, undefined);
  const db = linkedDatabase(); event(db, "older", "2026-11-18", "Test Library Demo"); event(db, "today", today, "Test Science Night");
  await send(db, "older", "1 PM", "4 PM"); await send(db, "today", "9 AM", "11 AM");
  db.raw.prepare("UPDATE members SET discord_user_id='100000000000000002' WHERE id='member-b'").run();
  await send(db, "today", "9 AM", "10 AM", { account: "100000000000000002" });
  const ids = db.raw.prepare("SELECT e.id FROM hours_entries e WHERE e.member_id='member-a' ORDER BY e.start_ms DESC").all().map((row) => row.id);
  assert.equal(ids.length, 2);

  const listed = await correctionCommand(db);
  assert.equal(listed.content, "Which entry should Staff look at?"); assert.equal(listed.card, undefined);
  const { action, choices } = listed.rows[0].dropdown;
  assert.equal(action, "correct-entry");
  assert.deepEqual(choices.map((choice) => choice.value), [...ids, "not-listed"]);
  assert.deepEqual(choices.map((choice) => choice.label), ["Test Science Night", "Test Library Demo", "My entry isn't listed"]);
  assert.match(choices[0].description, /^Nov 20 · 9:00 AM to 11:00 AM · /); assert.match(choices[1].description, /^Nov 18 · 1:00 PM to 4:00 PM · /);
  assert.ok(choices.every((choice) => choice.label.length <= 100 && choice.description.length <= 100));

  // An entry with an open request says so and can still be chosen.
  await act(db, "send-correction", { state: ids[0], picks: { change: ["change"] }, fields: { start: "9 AM", end: "12 PM" } });
  const again = (await correctionCommand(db)).rows[0].dropdown.choices;
  assert.match(again[0].description, / · correction requested$/); assert.doesNotMatch(again[1].description, /correction requested/);

  // Someone with no entries is offered the activity list, and an account that is not linked is told so.
  db.raw.prepare("UPDATE members SET discord_user_id='100000000000000003' WHERE id='member-c'").run();
  const none = await correctionCommand(db, "100000000000000003");
  if (typeof none !== "string") { assert.match(none.content, /no counted entries yet/); assert.deepEqual(none.rows[0].dropdown.choices.map((choice) => choice.value), ["not-listed"]); }
  assert.match(await correctionCommand(db, "100000000000000009"), /not linked/);
});

test("an entry that isn't listed is requested as a new entry on its activity", async () => {
  const db = linkedDatabase(); event(db, "past", "2026-11-10", "Test Toy Drive"); event(db, "today", today, "Test Science Night");
  event(db, "future", "2026-11-25", "Test Future Fair"); event(db, "gone", "2026-11-12", "Test Archived", { archived: 1 });
  const opened = await act(db, "correct-entry", { values: ["not-listed"] });
  assert.equal(opened.form.action, "send-missing");
  assert.deepEqual(field(opened, "activity").choices.map((choice) => choice.value), ["today", "past"]);
  assert.deepEqual(opened.form.fields.map((item) => [item.id, item.required !== false]), [["activity", true], ["start", true], ["end", true], ["note", false]]);

  const sent = await act(db, "send-missing", { picks: { activity: ["past"] }, fields: { start: "9 AM", end: "12 PM", note: " Forgot to log. " } });
  assert.equal(sent.update, true); assert.equal(sent.card.title, "Correction requested"); assert.equal(sent.card.description, "Test Toy Drive");
  assert.deepEqual(sent.card.fields.at(-1), { name: "Requested", value: "9:00 AM to 12:00 PM · 3.00 hours" });
  assert.deepEqual(corrections(db), [{ entryId: null, activityId: "past", kind: "add", start: "09:00", end: "12:00", minutes: 180, note: "Forgot to log.", message: "Add a missing entry: 9:00 AM to 12:00 PM", status: "open" }]);
  assert.equal(entries(db).length, 0);

  assert.match(await act(db, "send-missing", { picks: { activity: ["past"] }, fields: { start: "", end: "12 PM" } }), /AM or PM/);
  assert.match(await act(db, "send-missing", { picks: { activity: ["nowhere"] }, fields: { start: "9 AM", end: "12 PM" } }), /no longer available/);
  assert.match(await act(db, "send-missing", { fields: { start: "9 AM", end: "12 PM" } }), /no longer available/);
  assert.match(await act(db, "send-missing", { picks: { activity: ["future"] }, fields: { start: "9 AM", end: "12 PM" } }), /valid Outreach activity/);
  assert.equal(corrections(db).length, 1);
});

test("a duration-only entry's form is filled with a total that means the same minutes", async () => {
  const db = linkedDatabase();
  db.raw.prepare("INSERT INTO hours_activities(installation_id,id,category_id,mode,service_date,title,archived,created_at,updated_at) VALUES ('primary','flyers','other-service','task','2026-11-19','Test Flyer Design',0,'2026-01-01','2026-01-01')").run();
  const { outreachPublicRoute } = await import("../src/api/outreach-public.ts"); const origin = "https://dashboard.example.test";
  const receipt = (await outreachPublicRoute(db, new Request("https://api.example.test/public/hours/entries", { method: "POST", headers: { origin } }), origin, { kind: "other", memberExternalId: "TEST-A", serviceDate: "2026-11-19", durationMinutes: 25, taskNotes: "Synthetic flyer design", idempotencyKey: "synthetic-duration-key-1", expectedTimeZone: "America/New_York" }, now)).body;
  const opened = await act(db, "correct", { state: receipt.id });
  assert.deepEqual(opened.form.fields.map((item) => item.id), ["change", "hours", "note"]);
  assert.equal(field(opened, "change").choices[0].label, "Change the total");
  // Sent back untouched, the total is the entry's own 25 minutes, not a rounded 24.
  assert.equal(await act(db, "send-correction", { state: receipt.id, picks: { change: ["change"] }, fields: { hours: field(opened, "hours").value } }), "That is the entry's current total");
  const sent = await act(db, "send-correction", { state: receipt.id, picks: { change: ["change"] }, fields: { hours: "1.5" } });
  assert.deepEqual(sent.card.fields.at(-1), { name: "Requested", value: "1.50 hours" });
  assert.equal(corrections(db)[0].minutes, 90);
  assert.match(await act(db, "send-correction", { state: receipt.id, picks: { change: ["change"] }, fields: { hours: "lots" } }), /in hours/);
});
