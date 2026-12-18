// Correction requests that carry the change they ask for, and resolving them: applied as sent, with an optional note.
// All people, activities and dates here are synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/sdk.mjs";
import { outreachDatabase } from "./helpers/d1.mjs";

const { outreachPublicRoute } = await import("../src/api/outreach-public.ts");
const { outreachEntryRoute, submitOutreachEntry } = await import("../src/api/outreach-entries.ts");
const { outreachReviewRoute, requestOutreachCorrection, noResolutionNote } = await import("../src/api/outreach-review.ts");
const { outreachBackupAdapter, outreachBackupTables } = await import("../src/api/outreach-backup.ts");

const origin = "https://dashboard.example.test";
// 18:00 on 2026-11-20 in New York.
const now = Date.parse("2026-11-20T23:00:00.000Z"); const today = "2026-11-20";
let sequence = 0; const key = () => `synthetic-key-${String(++sequence).padStart(6, "0")}`;
function database() {
  const db = outreachDatabase();
  db.raw.prepare("UPDATE members SET discord_user_id='100000000000000001' WHERE id='member-a'").run();
  for (const [id, date, title] of [["drive", "2026-11-18", "Test Toy Drive"], ["night", today, "Test Science Night"]]) db.raw.prepare("INSERT INTO hours_activities(installation_id,id,category_id,mode,service_date,title,archived,created_at,updated_at) VALUES ('primary',?,'event','event',?,?,0,'2026-01-01','2026-01-01')").run(id, date, title);
  return db;
}
const publicPost = (db, kind, input) => outreachPublicRoute(db, new Request(`https://api.example.test/public/hours/${kind}`, { method: "POST", headers: { origin } }), origin, input, now);
const logged = async (db, activityId, serviceDate, startLocal, endLocal, member = "TEST-A") => (await publicPost(db, "entries", { memberExternalId: member, activityId, serviceDate, startLocal, endLocal, idempotencyKey: key(), expectedTimeZone: "America/New_York" })).body;
const discord = (db, input) => requestOutreachCorrection(db, { channel: "discord", discordUserId: "100000000000000001" }, { idempotencyKey: key(), ...input }, now);
const review = (db, method, path, input) => outreachReviewRoute(db, "admin", new Request(`https://api.example.test/admin/hours/${path}`, { method }), input, now);
const resolve = (db, id, input) => review(db, "POST", `corrections/${id}/resolve`, input);
const open = async (db) => (await review(db, "GET", "corrections?status=open")).body.items;
const entry = (db, id) => ({ ...db.raw.prepare("SELECT start_local AS start,end_local AS end,duration_minutes AS minutes,status,revision FROM hours_entries WHERE id=?").get(id) });
const resolution = (db, id) => ({ ...db.raw.prepare("SELECT action,note,entry_id AS entryId,entry_revision AS entryRevision FROM hours_correction_resolutions WHERE request_id=?").get(id) });

test("a change is listed with the entry and the member's total, and approving applies it as sent", async () => {
  const db = database(); const first = await logged(db, "drive", "2026-11-18", "13:00", "15:00"); await logged(db, "night", today, "09:00", "10:00");
  assert.equal((await discord(db, { kind: "change", receiptId: first.id, startLocal: "13:00", endLocal: "16:00", note: "Stayed to pack up." })).status, 202);
  const [item] = await open(db);
  assert.deepEqual([item.kind, item.proposedStartLocal, item.proposedEndLocal, item.proposedDurationMinutes, item.memberNote], ["change", "13:00", "16:00", 180, "Stayed to pack up."]);
  assert.deepEqual([item.startLocal, item.endLocal, item.durationMinutes, item.memberTotalMinutes, item.activityTitle], ["13:00", "15:00", 120, 180, "Test Toy Drive"]);
  assert.equal(item.message, "Change hours: 1:00 PM to 4:00 PM");

  // A stale view is refused; the current one applies exactly the requested times with no note typed.
  await assert.rejects(resolve(db, item.id, { action: "applied", requestRevision: 0, entryRevision: 5 }), (error) => error.status === 409);
  const applied = await resolve(db, item.id, { action: "applied", requestRevision: 0, entryRevision: item.entryRevision });
  assert.equal(applied.status, 200);
  assert.deepEqual(entry(db, first.id), { start: "13:00", end: "16:00", minutes: 180, status: "counted", revision: 1 });
  assert.deepEqual(resolution(db, item.id), { action: "corrected", note: noResolutionNote, entryId: first.id, entryRevision: 1 });
  assert.equal(db.raw.prepare("SELECT reason FROM hours_entry_revisions WHERE entry_id=? AND revision=1").get(first.id).reason, "");
  assert.equal((await open(db)).length, 0);
  await assert.rejects(resolve(db, item.id, { action: "applied", requestRevision: 0, entryRevision: 1 }), (error) => error.status === 409);
});

test("a removal voids the entry, and a rejection changes nothing; neither needs a note", async () => {
  const db = database(); const first = await logged(db, "drive", "2026-11-18", "13:00", "15:00"); const second = await logged(db, "night", today, "09:00", "10:00");
  await discord(db, { kind: "remove", receiptId: first.id }); await discord(db, { kind: "remove", receiptId: second.id, note: "Wrong event." });
  const items = await open(db); const byEntry = (id) => items.find((item) => item.entryId === id);
  assert.deepEqual(items.map((item) => [item.kind, item.message]).sort(), [["remove", "Remove this entry"], ["remove", "Remove this entry"]]);
  await resolve(db, byEntry(first.id).id, { action: "applied", requestRevision: 0, entryRevision: 0 });
  assert.equal(entry(db, first.id).status, "void"); assert.equal(resolution(db, byEntry(first.id).id).action, "voided");
  await resolve(db, byEntry(second.id).id, { action: "dismissed", requestRevision: 0 });
  assert.deepEqual(entry(db, second.id), { start: "09:00", end: "10:00", minutes: 60, status: "counted", revision: 0 });
  assert.deepEqual(resolution(db, byEntry(second.id).id), { action: "dismissed", note: noResolutionNote, entryId: null, entryRevision: null });
  // A note Staff do write is kept.
  await discord(db, { kind: "change", receiptId: second.id, startLocal: "09:00", endLocal: "11:00" });
  const [last] = await open(db);
  await resolve(db, last.id, { action: "dismissed", note: " Checked the sign-in sheet. ", requestRevision: 0 });
  assert.equal(resolution(db, last.id).note, "Checked the sign-in sheet.");
});

test("a missing entry is added when approved, once, and counts as Staff-recorded", async () => {
  const db = database();
  await discord(db, { kind: "add", activityId: "drive", startLocal: "09:00", endLocal: "12:00", note: "Forgot to log." });
  const [item] = await open(db);
  assert.deepEqual([item.kind, item.entryId, item.activityId, item.proposedDurationMinutes, item.memberTotalMinutes], ["add", null, "drive", 180, 0]);
  const applied = await resolve(db, item.id, { action: "applied", requestRevision: 0 });
  assert.equal(applied.body.action, "applied");
  const rows = db.raw.prepare("SELECT id,member_id AS member,activity_id AS activity,start_local AS start,end_local AS end,duration_minutes AS minutes,attribution,task_notes AS notes FROM hours_entries").all().map((row) => ({ ...row }));
  assert.deepEqual(rows.map(({ id: _id, ...row }) => row), [{ member: "member-a", activity: "drive", start: "09:00", end: "12:00", minutes: 180, attribution: "staff_recorded", notes: "Forgot to log." }]);
  assert.deepEqual(resolution(db, item.id), { action: "corrected", note: noResolutionNote, entryId: rows[0].id, entryRevision: 0 });
  await assert.rejects(resolve(db, item.id, { action: "applied", requestRevision: 0 }), (error) => error.status === 409);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS count FROM hours_entries").get().count, 1);

  // An addition that would overlap counted time is refused and the request stays open.
  await discord(db, { kind: "add", activityId: "drive", startLocal: "11:00", endLocal: "13:00" });
  const [overlap] = await open(db);
  await assert.rejects(resolve(db, overlap.id, { action: "applied", requestRevision: 0 }), (error) => error.status === 409 && /overlap/.test(error.message));
  assert.equal((await open(db)).length, 1);
});

test("a written request from before proposals is approved without changing hours, and cannot be applied", async () => {
  const db = database(); const first = await logged(db, "drive", "2026-11-18", "13:00", "15:00");
  await discord(db, { receiptId: first.id, message: "Please check my hours." });
  db.raw.prepare("INSERT INTO hours_correction_requests(installation_id,id,channel,attribution,requester_member_id,message,key_hash,fingerprint,status,revision,created_at) VALUES ('primary','unplaced','discord','linked_discord','member-a','No activity named.','k','f','open',0,'2026-11-01T00:00:00.000Z')").run();
  const items = await open(db);
  assert.deepEqual(items.map((item) => item.kind).sort(), ["message", "message"]);
  const written = items.find((item) => item.entryId === first.id);
  await assert.rejects(resolve(db, written.id, { action: "applied", requestRevision: 0, entryRevision: 0 }), (error) => error.status === 409 && /names no change/.test(error.message));
  await resolve(db, written.id, { action: "acknowledged", requestRevision: 0 });
  await resolve(db, "unplaced", { action: "acknowledged", requestRevision: 0 });
  assert.deepEqual([resolution(db, written.id).note, resolution(db, "unplaced").note, entry(db, first.id).minutes], [noResolutionNote, noResolutionNote, 120]);
});

test("requests are refused when they ask for nothing new, mix kinds, or name an entry that is not counted or not theirs", async () => {
  const db = database(); const first = await logged(db, "drive", "2026-11-18", "13:00", "15:00"); const other = await logged(db, "drive", "2026-11-18", "13:00", "15:00", "TEST-B");
  const refused = (input, pattern) => assert.rejects(discord(db, input), (error) => error.status === 400 && pattern.test(error.message), JSON.stringify(input));
  await refused({ kind: "change", receiptId: first.id, startLocal: "13:00", endLocal: "15:00" }, /current times/);
  await refused({ kind: "change", receiptId: first.id, startLocal: "15:00", endLocal: "13:00" }, /./);
  await refused({ kind: "change", receiptId: first.id, startLocal: "13:02", endLocal: "15:00" }, /five-minute/);
  await refused({ kind: "change", receiptId: first.id, durationMinutes: 90 }, /start and end times/);
  await refused({ kind: "change", receiptId: first.id }, /./);
  await refused({ kind: "change", receiptId: first.id, startLocal: "13:00", endLocal: "16:00", message: "Also this" }, /supported correction fields/);
  await refused({ kind: "remove", receiptId: first.id, startLocal: "13:00", endLocal: "16:00" }, /supported correction fields/);
  await refused({ kind: "remove" }, /activity/);
  await refused({ kind: "add", receiptId: first.id, startLocal: "09:00", endLocal: "10:00" }, /no receipt/);
  await refused({ kind: "add", activityId: "night", startLocal: "19:00", endLocal: "20:00" }, /future/);
  await refused({ kind: "change", receiptId: other.id, startLocal: "13:00", endLocal: "16:00" }, /Receipt identity/);
  await refused({ kind: "rename", receiptId: first.id }, /supported correction/);
  await outreachEntryRoute(db, "admin", new Request(`https://api.example.test/admin/hours/entries/${first.id}`, { method: "PATCH" }), { revision: 0, action: "voided", reason: "Synthetic duplicate" }, now);
  await refused({ kind: "remove", receiptId: first.id }, /no longer counted/);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS count FROM hours_correction_requests").get().count, 0);
});

test("a duration-only entry is changed by its total", async () => {
  const db = database();
  const receipt = (await publicPost(db, "entries", { kind: "other", memberExternalId: "TEST-A", serviceDate: "2026-11-19", durationMinutes: 45, taskNotes: "Synthetic flyer design", idempotencyKey: key(), expectedTimeZone: "America/New_York" })).body;
  await assert.rejects(discord(db, { kind: "change", receiptId: receipt.id, startLocal: "09:00", endLocal: "10:00" }), (error) => error.status === 400 && /duration only/.test(error.message));
  await assert.rejects(discord(db, { kind: "change", receiptId: receipt.id, durationMinutes: 45 }), (error) => error.status === 400 && /current total/.test(error.message));
  await discord(db, { kind: "change", receiptId: receipt.id, durationMinutes: 90 });
  const [item] = await open(db);
  assert.deepEqual([item.timing, item.proposedStartLocal, item.proposedDurationMinutes, item.message], ["duration", null, 90, "Change hours: 1.50 hours"]);
  await resolve(db, item.id, { action: "applied", requestRevision: 0, entryRevision: item.entryRevision });
  assert.equal(entry(db, receipt.id).minutes, 90);
});

test("on the public form the activity finds the member's entry; with none, a change becomes an addition", async () => {
  const db = database(); const first = await logged(db, "drive", "2026-11-18", "13:00", "15:00");
  const send = (input) => publicPost(db, "corrections", { memberExternalId: "TEST-A", idempotencyKey: key(), ...input });
  assert.equal((await send({ activityId: "drive", kind: "change", startLocal: "13:00", endLocal: "16:00" })).status, 202);
  assert.equal((await send({ activityId: "night", kind: "change", startLocal: "09:00", endLocal: "10:00", note: "Never logged it." })).status, 202);
  const items = await open(db);
  assert.deepEqual(items.map((item) => [item.kind, item.entryId, item.activityId, item.proposedDurationMinutes, item.memberNote]).sort(), [["add", null, "night", 60, "Never logged it."], ["change", first.id, "drive", 180, null]]);
  const reply = await send({ activityId: "drive", kind: "remove" });
  assert.deepEqual(Object.keys(reply.body).sort(), ["createdAt", "reference", "status"]);
  // With two entries on one activity the request is kept for Staff to place, and cannot be applied until they do.
  await logged(db, "drive", "2026-11-18", "16:00", "17:00");
  await send({ activityId: "drive", kind: "change", startLocal: "16:00", endLocal: "18:00" });
  const unplaced = (await open(db)).find((item) => item.kind === "change" && item.entryId === null);
  assert.ok(unplaced);
  await assert.rejects(resolve(db, unplaced.id, { action: "applied", requestRevision: 0, entryRevision: 0 }), (error) => error.status === 409 && /Choose the entry/.test(error.message));
});

test("what a request asks for cannot be edited after it is sent", async () => {
  const db = database(); const first = await logged(db, "drive", "2026-11-18", "13:00", "15:00");
  await discord(db, { kind: "change", receiptId: first.id, startLocal: "13:00", endLocal: "16:00" });
  for (const change of ["kind='remove'", "proposed_start_local='12:00'", "proposed_end_local='17:00'", "proposed_duration_minutes=600", "member_note='Edited'"]) assert.throws(() => db.raw.prepare(`UPDATE hours_correction_requests SET ${change},status='resolved',revision=1,resolved_at='2026-11-21T00:00:00.000Z'`).run(), /hours_correction_request_immutable/, change);
});

test("backups carry proposals, and older sections restore as written requests", async () => {
  const db = database(); const first = await logged(db, "drive", "2026-11-18", "13:00", "15:00");
  await discord(db, { kind: "change", receiptId: first.id, startLocal: "13:00", endLocal: "16:00", note: "Stayed late." }); await discord(db, { kind: "remove", receiptId: first.id });
  await discord(db, { receiptId: first.id, message: "Please check." });
  const exported = Object.fromEntries(Object.entries(outreachBackupTables).map(([table, columns]) => [table, db.raw.prepare(`SELECT ${columns.join(",")} FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row }))]));
  assert.equal(outreachBackupAdapter.version, 7);
  outreachBackupAdapter.validate(structuredClone(exported));
  assert.deepEqual(exported.hours_correction_requests.map((row) => [row.kind, row.proposed_start_local, row.proposed_end_local, row.proposed_duration_minutes, row.member_note]), [["change", "13:00", "16:00", 180, "Stayed late."], ["remove", null, null, null, null], ["message", null, null, null, null]]);
  const source = { backupSchemaVersion: 44, coreSection: false, exportedAt: "2026-12-17T00:00:00.000Z" };
  const version6 = structuredClone(exported); version6.hours_correction_requests = version6.hours_correction_requests.map(({ kind: _k, proposed_start_local: _s, proposed_end_local: _e, proposed_duration_minutes: _m, member_note: _n, ...row }) => row);
  const upgraded = outreachBackupAdapter.normalize(version6, 6, source);
  assert.deepEqual(upgraded.hours_correction_requests.map((row) => [row.kind, row.proposed_start_local, row.proposed_duration_minutes, row.member_note]), [["message", null, null, null], ["message", null, null, null], ["message", null, null, null]]);
  outreachBackupAdapter.validate(upgraded);
  for (const from of [3, 4, 5]) assert.ok(outreachBackupAdapter.normalize(structuredClone(version6), from, source).hours_correction_requests.every((row) => row.kind === "message"), `version ${from}`);
  const bad = (change) => { const tables = structuredClone(exported); Object.assign(tables.hours_correction_requests[0], change); assert.throws(() => outreachBackupAdapter.validate(tables), /correction requests are invalid/, JSON.stringify(change)); };
  bad({ kind: "rename" }); bad({ proposed_start_local: "25:00" }); bad({ proposed_end_local: null }); bad({ proposed_duration_minutes: 0 }); bad({ member_note: "" }); bad({ kind: "message" }); bad({ kind: "remove" });
});

test("the public form answers the same whether or not the member has an entry, and whatever it holds", async () => {
  // The member ID on that form is only typed, so an answer that depended on the entry would tell anyone about it.
  const db = database(); await logged(db, "drive", "2026-11-18", "13:00", "15:00");
  const send = (input) => publicPost(db, "corrections", { memberExternalId: "TEST-A", idempotencyKey: key(), ...input });
  for (const activityId of ["drive", "night"]) {
    for (const input of [{ kind: "remove" }, { kind: "change", startLocal: "13:00", endLocal: "15:00" }, { kind: "change", startLocal: "09:00", endLocal: "10:00" }, { kind: "change", durationMinutes: 120 }]) {
      const reply = await send({ activityId, ...input });
      assert.deepEqual([reply.status, Object.keys(reply.body).sort()], [202, ["createdAt", "reference", "status"]], `${activityId} ${JSON.stringify(input)}`);
    }
  }
  const rows = db.raw.prepare("SELECT activity_id AS activity,kind,entry_id IS NOT NULL AS placed,proposed_duration_minutes AS minutes FROM hours_correction_requests ORDER BY rowid").all().map((row) => ({ ...row }));
  assert.deepEqual(rows, [
    { activity: "drive", kind: "remove", placed: 1, minutes: null }, { activity: "drive", kind: "change", placed: 1, minutes: 120 }, { activity: "drive", kind: "change", placed: 1, minutes: 60 },
    // A total does not fit an entry recorded with times, so Staff place it.
    { activity: "drive", kind: "change", placed: 0, minutes: 120 },
    { activity: "night", kind: "remove", placed: 0, minutes: null }, { activity: "night", kind: "add", placed: 0, minutes: 120 }, { activity: "night", kind: "add", placed: 0, minutes: 60 }, { activity: "night", kind: "change", placed: 0, minutes: 120 },
  ]);
  outreachBackupAdapter.validate(Object.fromEntries(Object.entries(outreachBackupTables).map(([table, columns]) => [table, db.raw.prepare(`SELECT ${columns.join(",")} FROM ${table}`).all().map((row) => ({ ...row }))])));
  // A removal that found no entry cannot be applied; Staff reject it or place it.
  const unplaced = (await open(db)).find((item) => item.kind === "remove" && item.entryId === null);
  await assert.rejects(resolve(db, unplaced.id, { action: "applied", requestRevision: 0, entryRevision: 0 }), (error) => error.status === 409);
  // A linked Discord account is told plainly, because it is the member's own.
  await assert.rejects(discord(db, { kind: "remove", activityId: "night" }), (error) => error.status === 400 && /no counted entry/.test(error.message));
});

test("approving a missing entry again after its entry was added resolves against that entry, whoever retries", async () => {
  const db = database(); db.raw.prepare("INSERT INTO users VALUES ('operator')").run();
  await discord(db, { kind: "add", activityId: "drive", startLocal: "09:00", endLocal: "12:00" });
  const [item] = await open(db);
  // As if an earlier approval added the entry and then failed before resolving the request.
  const first = await submitOutreachEntry(db, { channel: "staff", actor: "admin" }, { memberId: "member-a", activityId: "drive", serviceDate: "2026-11-18", startLocal: "09:00", endLocal: "12:00", taskNotes: "", idempotencyKey: `correction-add:${item.id}`, expectedTimeZone: "America/New_York", staffReason: "Approved correction request" }, now);
  const retried = await outreachReviewRoute(db, "operator", new Request(`https://api.example.test/admin/hours/corrections/${item.id}/resolve`, { method: "POST" }), { action: "applied", note: "A different note", requestRevision: 0 }, now);
  assert.equal(retried.status, 200); assert.equal(retried.body.entryId, first.body.id);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS count FROM hours_entries").get().count, 1);
  assert.deepEqual(resolution(db, item.id), { action: "corrected", note: "A different note", entryId: first.body.id, entryRevision: 0 });
});

test("a second approval of the same missing entry leaves the entry counted", async () => {
  // Two Staff, two tabs or a retry: the second finds the request resolved against this entry and must not take it back.
  const db = database(); db.raw.prepare("INSERT INTO users VALUES ('operator')").run();
  await discord(db, { kind: "add", activityId: "drive", startLocal: "09:00", endLocal: "12:00" });
  const [item] = await open(db);
  // The second approval read the request while it was still open; the first resolves it between that read and the second's write.
  const raw = db.prepare.bind(db); let raced = false;
  db.prepare = (sql) => {
    const statement = raw(sql);
    if (!raced && sql.startsWith("SELECT k.entry_id")) { const first = statement.first.bind(statement); statement.first = async (...values) => { raced = true; const found = await first(...values); await resolve(db, item.id, { action: "applied", requestRevision: 0 }); return found; }; }
    return statement;
  };
  await assert.rejects(outreachReviewRoute(db, "operator", new Request(`https://api.example.test/admin/hours/corrections/${item.id}/resolve`, { method: "POST" }), { action: "applied", requestRevision: 0 }, now), (error) => error.status === 409);
  db.prepare = raw;
  assert.equal(raced, true);
  assert.deepEqual(db.raw.prepare("SELECT status,revision FROM hours_entries").all().map((row) => ({ ...row })), [{ status: "counted", revision: 0 }]);
  assert.equal(resolution(db, item.id).action, "corrected");
});

test("an entry added for a request that was rejected meanwhile is taken back", async () => {
  const db = database();
  await discord(db, { kind: "add", activityId: "drive", startLocal: "09:00", endLocal: "12:00" });
  const [item] = await open(db);
  const raw = db.prepare.bind(db); let raced = false;
  db.prepare = (sql) => {
    const statement = raw(sql);
    if (!raced && sql.startsWith("SELECT k.entry_id")) { const first = statement.first.bind(statement); statement.first = async (...values) => { raced = true; const found = await first(...values); await resolve(db, item.id, { action: "dismissed", requestRevision: 0 }); return found; }; }
    return statement;
  };
  await assert.rejects(resolve(db, item.id, { action: "applied", requestRevision: 0 }), (error) => error.status === 409 && /reload/.test(error.message));
  db.prepare = raw;
  assert.deepEqual(db.raw.prepare("SELECT status,revision FROM hours_entries").all().map((row) => ({ ...row })), [{ status: "void", revision: 1 }]);
  assert.equal(resolution(db, item.id).action, "dismissed");
});
