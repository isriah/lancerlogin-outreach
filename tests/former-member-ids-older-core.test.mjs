// On a Core whose module SDK has no typed member ID lookup (before SDK 1.19.0), the public form keeps working as before:
// it finds members by their exact current ID. All people, activities and dates here are synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/sdk.mjs";
import { outreachDatabase } from "./helpers/d1.mjs";

const { outreachPublicRoute } = await import("../src/api/outreach-public.ts");
const { coreTypedLookup } = await import("../src/api/outreach-member-lookup.ts");

const origin = "https://dashboard.example.test";
const now = Date.parse("2026-11-20T23:00:00.000Z"); const today = "2026-11-20";
let sequence = 0; const key = () => `synthetic-key-${String(++sequence).padStart(6, "0")}`;

test("without Core's lookup the form takes the exact current ID only", async () => {
  assert.equal(coreTypedLookup(), undefined);
  const db = outreachDatabase();
  db.raw.prepare("INSERT INTO hours_activities(installation_id,id,category_id,mode,service_date,title,archived,created_at,updated_at) VALUES ('primary','night','event','event',?,'Test Science Night',0,'2026-01-01','2026-01-01')").run(today);
  const log = (member) => outreachPublicRoute(db, new Request("https://api.example.test/public/hours/entries", { method: "POST", headers: { origin } }), origin, { memberExternalId: member, activityId: "night", serviceDate: today, startLocal: "09:00", endLocal: "10:00", idempotencyKey: key(), expectedTimeZone: "America/New_York" }, now);
  const logged = await log("TEST-A");
  assert.equal(logged.status, 201);
  assert.equal(db.raw.prepare("SELECT member_id AS member FROM hours_entries WHERE id=?").get(logged.body.id).member, "member-a");
  assert.equal((await log("test-a")).body.code, "identity_not_verified");
});
