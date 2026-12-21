import * as sdk from "@lancerlogin/module-sdk/api";
import type { D1Database } from "@lancerlogin/module-sdk/api";

/** An active member found by the member ID someone typed. `externalId` is the member's current ID; `formerId` is true when the typed ID is one they had before. Never send `formerId` to an anonymous caller. */
export type TypedMember = { id: string; externalId: string; firstName: string; lastName: string; formerId?: boolean };
type CoreTypedLookup = (db: D1Database, installationId: string, typedId: string) => Promise<TypedMember | null>;

/**
 * Core's lookup by typed member ID (module SDK 1.19.0), or undefined on an older Core. Read at run time rather than
 * imported by name, so this plugin still composes into a Core whose SDK does not have it yet.
 */
export function coreTypedLookup(): CoreTypedLookup | undefined {
  const lookup = (sdk as Record<string, unknown>).activeRosterIdentityByTypedId;
  return typeof lookup === "function" ? lookup as CoreTypedLookup : undefined;
}

/**
 * The active member a typed member ID names. On a Core with SDK 1.19.0 this is Core's own rule: case is ignored, the
 * member who holds an ID now wins, and an ID a member had before an Admin changed it still finds them. On an older
 * Core it is the exact current ID, as before.
 */
export async function activeMemberByTypedId(db: D1Database, installationId: string, typedId: string): Promise<TypedMember | null> {
  const typed = typedId.trim(); if (!typed) return null;
  const lookup = coreTypedLookup();
  if (lookup) {
    const member = await lookup(db, installationId, typed);
    return member ? { id: member.id, externalId: member.externalId, firstName: member.firstName, lastName: member.lastName, formerId: member.formerId === true } : null;
  }
  return await db.prepare("SELECT id,external_id AS externalId,first_name AS firstName,last_name AS lastName FROM members WHERE installation_id=? AND external_id=? AND active=1 LIMIT 1")
    .bind(installationId, typed).first<TypedMember>() ?? null;
}
