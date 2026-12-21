// The public form finds a member by an ID they had before an Admin changed it, on a Core whose module SDK has the typed
// member ID lookup (SDK 1.19.0, LancerLogin ledger N34 c). tests/former-member-ids-older-core.test.mjs covers an older
// Core. All people, activities and dates here are synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/sdk-typed-lookup.mjs";
import { outreachDatabase } from "./helpers/d1.mjs";

const { outreachPublicRoute } = await import("../src/api/outreach-public.ts");

const origin = "https://dashboard.example.test";
// 18:00 on 2026-11-20 in New York.
const now = Date.parse("2026-11-20T23:00:00.000Z"); const today = "2026-11-20";
let sequence = 0; const key = () => `synthetic-key-${String(++sequence).padStart(6, "0")}`;

function database() {
  const db = outreachDatabase();
  // Test Student A was TEST-OLD before an Admin changed their ID to TEST-A; Test Student C, now inactive, was TEST-GONE.
  db.raw.exec(`CREATE TABLE member_former_ids (installation_id TEXT NOT NULL DEFAULT 'primary', external_id TEXT NOT NULL COLLATE NOCASE, member_id TEXT NOT NULL, changed_at TEXT NOT NULL, changed_by TEXT, PRIMARY KEY (installation_id, external_id));
    CREATE TABLE platform_modules (installation_id TEXT NOT NULL, module_id TEXT NOT NULL, generation INTEGER NOT NULL, phase TEXT NOT NULL, PRIMARY KEY (installation_id, module_id));
    INSERT INTO platform_modules VALUES ('primary','hour-tracking',1,'enabled');
    INSERT INTO members(id,installation_id,external_id,first_name,last_name,active) VALUES ('member-c','primary','TEST-C','Test Student','C',0);
    INSERT INTO member_former_ids(installation_id,external_id,member_id,changed_at) VALUES ('primary','TEST-OLD','member-a','2026-11-01'),('primary','TEST-GONE','member-c','2026-11-01');
    INSERT INTO hours_activities(installation_id,id,category_id,mode,service_date,title,archived,created_at,updated_at) VALUES ('primary','night','event','event','${today}','Test Science Night',0,'2026-01-01','2026-01-01');`);
  return db;
}
const publicPost = (db, kind, input) => outreachPublicRoute(db, new Request(`https://api.example.test/public/hours/${kind}`, { method: "POST", headers: { origin } }), origin, input, now);
const log = (db, member, startLocal = "09:00", endLocal = "10:00") => publicPost(db, "entries", { memberExternalId: member, activityId: "night", serviceDate: today, startLocal, endLocal, idempotencyKey: key(), expectedTimeZone: "America/New_York" });
const memberOf = (db, id) => db.raw.prepare("SELECT member_id AS member FROM hours_entries WHERE id=?").get(id).member;

test("an entry typed with a member's former ID, or their ID in other capitals, is theirs", async () => {
  const db = database();
  const former = await log(db, "test-old");
  assert.equal(former.status, 201);
  assert.equal(memberOf(db, former.body.id), "member-a");
  const capitals = await log(db, "Test-A", "10:00", "11:00");
  assert.equal(memberOf(db, capitals.body.id), "member-a");
  // A former ID of a member who is no longer active finds no one, as any inactive member's ID does.
  assert.equal((await log(db, "TEST-GONE", "11:00", "12:00")).body.code, "identity_not_verified");
  assert.equal((await log(db, "TEST-NOBODY", "11:00", "12:00")).body.code, "identity_not_verified");
});

test("a correction typed with a member's former ID is that member's", async () => {
  const db = database();
  const entry = (await log(db, "TEST-A")).body;
  const asked = await publicPost(db, "corrections", { memberExternalId: "TEST-OLD", receiptId: entry.id, kind: "message", message: "Synthetic correction", idempotencyKey: key() });
  assert.equal(asked.status, 202);
  assert.equal(db.raw.prepare("SELECT requester_member_id AS member FROM hours_correction_requests").get().member, "member-a");
});

test("the anonymous member ID check reveals nothing about former IDs: one checks as not valid, with the same answer shape", async () => {
  const db = database();
  const check = async (memberExternalId) => (await publicPost(db, "member-validation", { memberExternalId })).body;
  db.raw.exec("UPDATE hours_public_form_settings SET member_validation='validity',revision=1");
  assert.deepEqual(await check("TEST-OLD"), { mode: "validity", valid: false });
  assert.deepEqual(await check("TEST-GONE"), { mode: "validity", valid: false });
  assert.deepEqual(await check("test-a"), { mode: "validity", valid: true });
  db.raw.exec("UPDATE hours_public_form_settings SET member_validation='name',revision=2");
  assert.deepEqual(await check("TEST-OLD"), { mode: "name", valid: false });
  assert.deepEqual(await check("test-old"), { mode: "name", valid: false });
  assert.deepEqual(await check("TEST-A"), { mode: "name", valid: true, name: "Test Student A" });
  assert.deepEqual(await check("test-a"), { mode: "name", valid: true, name: "Test Student A" });
});
