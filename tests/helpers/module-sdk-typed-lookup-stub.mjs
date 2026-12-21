// The test stand-in for a Core whose module SDK has the typed member ID lookup (SDK 1.19.0): everything the older stand-in
// has, plus activeRosterIdentityByTypedId with Core's rules. Former IDs live in Core's member_former_ids table, which a test
// that uses this stand-in creates. Core's own tests cover the rules; this copy only lets Outreach's tests reach them.
export * from "./module-sdk-stub.mjs";

export async function activeRosterIdentitiesByTypedIds(db, installationId, typedIds) {
  const ids = [...new Set(typedIds.filter((value) => typeof value === "string" && value.trim() !== ""))];
  const found = new Map();
  if (!ids.length) return found;
  const json = JSON.stringify(ids);
  const columns = "m.id,m.external_id AS externalId,m.first_name AS firstName,m.last_name AS lastName,m.active";
  const current = (await db.prepare(`SELECT ${columns} FROM members m WHERE m.installation_id=? AND m.external_id COLLATE NOCASE IN (SELECT value FROM json_each(?))`).bind(installationId, json).all()).results ?? [];
  const former = (await db.prepare(`SELECT ${columns},f.external_id AS formerId FROM member_former_ids f JOIN members m ON m.installation_id=f.installation_id AND m.id=f.member_id WHERE f.installation_id=? AND f.external_id IN (SELECT value FROM json_each(?))`).bind(installationId, json).all()).results ?? [];
  const identity = (row, formerId) => ({ id: row.id, externalId: row.externalId, firstName: row.firstName, lastName: row.lastName, email: null, formerId });
  for (const typed of ids) {
    const lower = typed.toLowerCase();
    const holders = current.filter((row) => row.externalId.toLowerCase() === lower);
    const holder = holders.find((row) => row.externalId === typed) ?? (holders.length === 1 ? holders[0] : undefined);
    if (holder) { if (Number(holder.active) === 1) found.set(typed, identity(holder, false)); continue; }
    if (holders.length) continue;
    const formerHolders = former.filter((row) => String(row.formerId).toLowerCase() === lower);
    if (formerHolders.length === 1 && Number(formerHolders[0].active) === 1) found.set(typed, identity(formerHolders[0], true));
  }
  return found;
}

export async function activeRosterIdentityByTypedId(db, installationId, typedId) {
  if (typeof typedId !== "string" || typedId.trim() === "") return null;
  return (await activeRosterIdentitiesByTypedIds(db, installationId, [typedId])).get(typedId) ?? null;
}
