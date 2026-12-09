/* Update 52 — fill the login directory (username -> school) for every school, once, after deploying.
   Usage (on Render: Shell, or locally with the same .env):
     node scripts/buildLoginDirectory.js              all schools, two at a time
     node scripts/buildLoginDirectory.js kisumu_day   one school
     node scripts/buildLoginDirectory.js --check      only report how many usernames each school has in the directory
   Safe to run again at any time: it adds what is missing and removes usernames that no longer exist.
   The server also re-reads a school by itself after people are added, and once a day. */
require("dotenv").config();
const { registry } = require("../utils/tenancy/registry");

(async () => {
  const reg = registry();
  await reg.refresh(); // schools from the central school list too
  const db = require("../config/db");
  const args = process.argv.slice(2);
  if (args.includes("--check")) {
    const ov = await reg.overview();
    for (const s of ov.schools) console.log(`${s.key.padEnd(24)} ${String(s.directory.usernames).padStart(7)} usernames   ${s.directory.at || "never filled"}`);
    process.exit(0);
  }
  const keys = args.length ? args.map((k) => k.toLowerCase()) : db.listTenantKeys();
  const unknown = keys.filter((k) => !db.hasTenant(k));
  if (unknown.length) { console.error("Unknown school key(s):", unknown.join(", ")); process.exit(1); }
  console.log(`Filling the login directory for ${keys.length} school(s)...`);
  let failed = 0;
  for (const k of keys) {
    const r = await reg.rebuildTenant(k);
    if (r.error) { failed++; console.log(`✗ ${k}: ${r.error}`); }
    else console.log(`✓ ${k}: ${r.total} usernames (${r.added} added, ${r.removed} removed) in ${r.ms} ms`);
  }
  console.log(failed ? `Done with ${failed} problem(s).` : "Done.");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e.message); process.exit(1); });
