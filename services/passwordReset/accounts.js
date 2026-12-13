/* =========================================================================
   FORGOT PASSWORD (update 96): finding the account and saving the new password, per portal.

   find({ username, school }) ->
     { status: "ok", account }   account = { portal, source, ref, tenant, label, phone, email, phoneOnly, payer, schools? }
     { status: "none" }          no account with that sign-in name
     { status: "choose", tenants } the username is used in more than one school (school only): ask which one
     { status: "refuse", message }
   update 97: nothing else is typed. The code goes only to the phone / email saved on the account.
   apply(account, password) -> saves the new password, clears wrong-password locks and ends old sign-ins where the portal can.

   school  — office staff (email only), teachers (phone or email), students (their own phone only) in every school;
             parents sign in with their phone number, so for them the phone IS the sign-in name. The master
             account and Doravo Finance (environment accounts) are never reset this way.
   tdocs   — Teacher Docs customers (phone sign-in; email kept on the profile)
   market  — independent Marketplace contributors (email sign-in; the M-Pesa payout number as the phone)
   live    — Live Classes learners (phone sign-in; email optional)
========================================================================= */
const sql = require("mssql");
const bcrypt = () => require("bcrypt");
const R = require("./rules");

const ROUNDS = 10;
const NO_CONTACT_SCHOOL = "There is no phone number on your account, so a code can't be sent. Ask the school admin to reset your password.";
const NO_CONTACT_STAFF = "There is no email address on your account, so a code can't be sent. Ask the school admin to reset your password.";
const NO_CONTACT_PLATFORM = "There is no phone number or email on your account, so a code can't be sent. Contact Doravo support.";

/* ---------------------------------------------------------------- school */
function schoolAccounts(deps = {}) {
  const db = () => deps.db || require("../../config/db");
  const LL = () => deps.loginLookup || require("../../utils/loginLookup");
  const REG = () => {
    if (deps.registry !== undefined) return deps.registry;
    try { return require("../../utils/tenancy/registry").registry(); } catch { return null; }
  };
  const isFinance = deps.isFinanceUsername || ((u) => { try { return require("../../utils/financeAccount").isFinanceUsername(u); } catch { return false; } });
  const parentSchools = deps.parentSchools || ((p9) => require("../parents/password").defaultDeps().schoolsFor(p9));
  const looksLikePhone = (u) => require("../parents/password").looksLikePhone(u);

  function keysFor(wanted) {
    const reg = REG();
    return db().listTenantKeys().filter((k) => k === wanted || !reg || !reg.isMini(k) || (reg.isShared && reg.isShared(k)));
  }

  /* update 97: no phone / email is typed any more. The code goes ONLY to the phone (or email) saved on the
     account. One username in several schools -> { status: "choose", tenants } so the person picks the school. */
  async function find({ username, school }) {
    let u = String(username || "").trim();
    if (!u || u.length > 200) return { status: "none" };
    if (isFinance(u)) return { status: "none" };
    let wanted = String(school || "").trim().toLowerCase();
    const reg = REG();
    const at = u.lastIndexOf("@");
    if (at > 0 && reg && reg.isMini(u.slice(at + 1).toLowerCase())) { wanted = u.slice(at + 1).toLowerCase(); u = u.slice(0, at); }
    const keys = keysFor(wanted);
    const cands = await LL().findCandidates({ username: u, keys, getPool: db().getPool, sql, wantedTenant: wanted });
    const found = [];
    for (const c of cands) {
      if (wanted && c.tenant !== wanted) continue; // the school the person picked
      const row = await LL().loadAccount({ getPool: db().getPool, tenant: c.tenant, source: c.source, id: c.id });
      if (!row) continue;
      let rec;
      if (c.source === "Users") {
        if (row.isMaster || String(row.role || "").toLowerCase() === "finance") continue; // protected: answered like no account
        rec = { phone: null, email: row.email || null };
      } else if (c.source === "Students") {
        rec = { phone: row.Phone || row.phone || null, email: null, phoneOnly: true };
      } else {
        rec = { phone: row.phone || row.Phone || null, email: row.email || null };
      }
      found.push({ c, rec });
    }
    if (found.length > 1) return { status: "choose", tenants: [...new Set(found.map((f) => f.c.tenant))] };
    if (found.length === 1) {
      const { c, rec } = found[0];
      if (!R.phone9(rec.phone) && !(rec.phoneOnly ? null : R.cleanEmail(rec.email))) {
        return { status: "refuse", message: c.source === "Users" ? NO_CONTACT_STAFF : NO_CONTACT_SCHOOL };
      }
      return { status: "ok", account: { portal: "school", source: c.source, ref: String(c.id), tenant: c.tenant, label: `${c.source} #${c.id}`,
        ...rec, payer: "school", username: u } };
    }
    if (cands.length) return { status: "none" };
    /* parents: the phone number is the sign-in name, so the code goes back to that same number */
    if (looksLikePhone(u)) {
      const p9 = R.phone9(u);
      let schools = [];
      try { schools = await parentSchools(p9); } catch { schools = []; }
      if (wanted) schools = schools.filter((s) => s.tenant === wanted);
      if (!schools.length) return { status: "none" };
      return { status: "ok", account: { portal: "school", source: "Parents", ref: p9, tenant: schools[0].tenant, label: "Parent", phone: `0${p9}`, email: null,
        phoneOnly: true, payer: "school", schools: schools.map((s) => ({ tenant: s.tenant, pool: s.pool })) } };
    }
    return { status: "none" };
  }

  function passwordProblem(account, pw) {
    if (account.source === "Parents") return require("../parents/password").passwordProblem(pw, account.ref);
    return R.passwordProblem("school", pw);
  }

  async function apply(account, password, now = Date.now()) {
    const hash = await bcrypt().hash(String(password), ROUNDS);
    if (account.source === "Parents") {
      let schools = account.schools;
      if (!schools) { try { schools = await parentSchools(account.ref); } catch { schools = []; } }
      let saved = 0;
      for (const s of schools || []) {
        const pool = s.pool || (await db().getPool(s.tenant));
        await pool.request().input("p", sql.NVarChar(9), account.ref).input("h", sql.NVarChar(200), hash)
          .input("t", sql.DateTime, new Date(now)).input("r", sql.DateTime, new Date(now - 1000))
          .query(`IF NOT EXISTS (SELECT 1 FROM parent_accounts WHERE phone9 = @p) INSERT INTO parent_accounts (phone9, created_at) VALUES (@p, @t);
            UPDATE parent_accounts SET password_hash = @h, must_change = 0, password_set_at = @t, fail_count = 0, locked_until = NULL, revoked_at = @r WHERE phone9 = @p;`);
        saved++;
      }
      return saved > 0;
    }
    const table = { Users: "Users", Students: "Students", Teachers: "Teachers" }[account.source];
    if (!table) return false;
    const pool = await db().getPool(account.tenant);
    const id = Number(account.ref);
    // a new password hash ends every other sign-in at its next refresh (pwv in utils/sessionToken.js)
    await pool.request().input("id", sql.Int, id).input("h", sql.NVarChar, hash).query(`UPDATE ${table} SET password = @h, mustChangePassword = 0 WHERE id = @id`);
    try {
      await pool.request().input("s", sql.NVarChar(20), account.source).input("a", sql.Int, id)
        .query("IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='UserPasskeys' AND xtype='U') DELETE FROM UserPasskeys WHERE source=@s AND accountId=@a");
    } catch (e) { console.error("FORGOT PASSWORD: passkey clear failed:", e.message); }
    return true;
  }

  /* the pool that keeps the codes for this account (and pays for the SMS) */
  async function poolOf(tenant) {
    if (!tenant || !db().listTenantKeys().includes(tenant)) return null;
    return db().getPool(tenant);
  }

  /* rebuild the account from the stored code row (complete step) */
  async function fromCode(row, tenant) {
    const base = { portal: "school", source: row.source, ref: row.account_ref, tenant };
    if (row.source === "Parents") return { ...base, schools: null };
    return base;
  }

  return { find, apply, passwordProblem, poolOf, fromCode };
}

/* ---------------------------------------------------------------- Doravo's portals */
function platformAccounts(portal, deps = {}) {
  const db = () => deps.db || require("../../config/db");
  const msisdn = (v) => require("../../utils/market/rules").msisdn(v);
  const tenantOf = () => {
    if (portal === "tdocs") return String(process.env.DOCSHOP_DB_TENANT || process.env.MARKET_DB_TENANT || "default").toLowerCase();
    if (portal === "market") return String(process.env.MARKET_DB_TENANT || "default").toLowerCase();
    return String(process.env.LIVE_DB_TENANT || process.env.MARKET_DB_TENANT || "default").toLowerCase();
  };
  const poolFor = deps.pool ? async () => deps.pool : async () => {
    if (portal === "market") return require("../../utils/market/service").marketPool(db());
    if (portal === "live") return require("../../utils/live/service").livePool(db());
    const pool = await db().getPool(tenantOf());
    await require("../../utils/docShop/store").ensureDocShopSchema(pool);
    return pool;
  };
  const TABLE = { tdocs: "ds_customers", market: "mkt_contributors", live: "live_learners" }[portal];

  async function find({ username }) {
    const pool = await poolFor();
    let row = null;
    if (portal === "market") {
      const e = R.cleanEmail(username);
      if (!e) return { status: "none" };
      row = (await pool.request().input("e", sql.NVarChar(254), e)
        .query(`SELECT TOP 1 id, email, payout_phone AS phone, status FROM mkt_contributors WHERE email = @e AND kind = 'independent'`)).recordset[0];
    } else {
      const p = msisdn(username);
      if (!p) return { status: "none" };
      row = (await pool.request().input("p", sql.NVarChar(16), p).query(`SELECT TOP 1 id, phone, email, status FROM ${TABLE} WHERE phone = @p`)).recordset[0];
    }
    if (!row) return { status: "none" };
    // the same rule as each portal's own sign-in: Teacher Docs and Live Classes refuse suspended accounts; the Marketplace signs every contributor in
    if (portal !== "market" && row.status && String(row.status).toLowerCase() !== "active") {
      return { status: "refuse", message: "This account is suspended. Contact Doravo." };
    }
    const rec = { phone: row.phone || null, email: row.email || null };
    if (!R.phone9(rec.phone) && !R.cleanEmail(rec.email)) return { status: "refuse", message: NO_CONTACT_PLATFORM };
    // the sign-in name is already the phone (tdocs, live) or the email (market); the code goes to the contact saved on the account
    return { status: "ok", account: { portal, source: portal, ref: String(row.id), tenant: null, label: `${R.PORTAL_LABEL[portal]} #${row.id}`, ...rec, payer: "doravo" } };
  }

  const passwordProblem = (_account, pw) => R.passwordProblem(portal, pw);

  async function apply(account, password) {
    const pool = await poolFor();
    const hash = await bcrypt().hash(String(password), ROUNDS);
    const r = await pool.request().input("id", sql.Int, Number(account.ref)).input("h", sql.NVarChar(200), hash)
      .query(`UPDATE ${TABLE} SET password_hash = @h, failed_logins = 0, locked_until = NULL WHERE id = @id`);
    return !r.rowsAffected || r.rowsAffected[0] !== 0;
  }

  return { find, apply, passwordProblem, fromCode: async (row) => ({ portal, source: portal, ref: row.account_ref, tenant: null }) };
}

module.exports = { schoolAccounts, platformAccounts, NO_CONTACT_SCHOOL, NO_CONTACT_STAFF, NO_CONTACT_PLATFORM };
