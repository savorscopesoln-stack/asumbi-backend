/* =========================================================================
   CONTRIBUTORS MARKETPLACE — database work (update 33)
   Every function takes the MARKET pool (see marketPool) and plain values, so the
   routes stay thin and the tests run the real SQL text against tests/helpers/mockPool.

   Money rules (decided by the school owner):
     • a sale is recorded ONLY from the M-Pesa callback or a Finance confirmation
       with an M-Pesa receipt, never from a status query;
     • 70% to the contributor / 30% to Doravo (commissionPct in settings);
     • the contributor's share is held for holdDays (refund window), then paid in
       the monthly payout once the balance is at least minPayout (KSh 500).
========================================================================= */
const sql = require("mssql");
const bcrypt = require("bcryptjs");
const R = require("./rules");
const { ensureMarketSchema } = require("./schema");

const marketTenant = () => String(process.env.MARKET_DB_TENANT || "default").toLowerCase();
async function marketPool(db) {
  const pool = await db.getPool(marketTenant());
  await ensureMarketSchema(pool);
  return pool;
}

const parse = (s, d) => { try { const v = JSON.parse(s); return v == null ? d : v; } catch { return d; } };
const err = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const iso = (d) => (d ? new Date(d).toISOString() : null);

/* ---------------- settings / audit / notices ---------------- */
async function getSettings(pool) {
  const r = await pool.request().query(`SELECT TOP 1 settings_json FROM mkt_settings WHERE id = 1`);
  return R.mergeSettings(parse(r.recordset?.[0]?.settings_json, {}));
}
async function saveSettings(pool, body, by) {
  const s = R.mergeSettings(body);
  await pool.request().input("j", sql.NVarChar(sql.MAX), JSON.stringify(s)).input("by", sql.NVarChar(120), by || null)
    .query(`IF EXISTS (SELECT 1 FROM mkt_settings WHERE id = 1) UPDATE mkt_settings SET settings_json = @j, updated_by = @by, updated_at = SYSUTCDATETIME() WHERE id = 1
            ELSE INSERT INTO mkt_settings (id, settings_json, updated_by) VALUES (1, @j, @by)`);
  await audit(pool, by, "settings.saved", "settings", 1, s);
  return s;
}
async function audit(pool, actor, action, entity, entityId, detail) {
  try {
    await pool.request().input("a", sql.NVarChar(160), String(actor || "system").slice(0, 160)).input("ac", sql.NVarChar(60), action)
      .input("e", sql.NVarChar(30), entity || null).input("id", sql.Int, entityId || null)
      .input("d", sql.NVarChar(2000), detail == null ? null : (typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 2000))
      .query(`INSERT INTO mkt_audit (actor, action, entity, entity_id, detail) VALUES (@a, @ac, @e, @id, @d)`);
  } catch (e) { console.error("[market] audit failed:", e.message); }
}
async function notice(pool, contributorId, text) {
  if (!contributorId) return;
  try {
    await pool.request().input("c", sql.Int, contributorId).input("t", sql.NVarChar(600), String(text).slice(0, 600))
      .query(`INSERT INTO mkt_notices (contributor_id, text) VALUES (@c, @t)`);
  } catch (e) { console.error("[market] notice failed:", e.message); }
}

/* ---------------- contributors ---------------- */
const C_COLS = `id, kind, tenant, teacher_id, email, display_name, full_name, bio, subjects_json, experience_years, tsc_no, id_no, payout_phone, school_name, status, status_note, verified_by, verified_at, terms_at, last_login_at, created_at`;
function contributorView(c, { full = false } = {}) {
  if (!c) return null;
  const v = {
    id: c.id, kind: c.kind, displayName: c.display_name, fullName: c.full_name || "", bio: c.bio || "",
    subjects: parse(c.subjects_json, []), experienceYears: c.experience_years ?? 0, schoolName: c.school_name || "",
    payoutPhone: c.payout_phone || "", status: c.status, statusNote: c.status_note || "", verifiedAt: iso(c.verified_at), createdAt: iso(c.created_at),
    email: c.email || "", tscNo: c.tsc_no || "",
  };
  if (full) Object.assign(v, { tenant: c.tenant || null, teacherId: c.teacher_id || null, idNo: c.id_no || "", verifiedBy: c.verified_by || "", lastLoginAt: iso(c.last_login_at) });
  return v;
}
async function contributorById(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT TOP 1 ${C_COLS} FROM mkt_contributors WHERE id = @id`);
  return r.recordset?.[0] || null;
}
async function contributorByTeacher(pool, tenant, teacherId) {
  const r = await pool.request().input("t", sql.NVarChar(64), tenant).input("tid", sql.Int, teacherId)
    .query(`SELECT TOP 1 ${C_COLS} FROM mkt_contributors WHERE tenant = @t AND teacher_id = @tid`);
  return r.recordset?.[0] || null;
}

/* A Doravo teacher applies from the teacher portal. Re-applying after a rejection is allowed. */
async function applyTeacher(pool, who, body) {
  const p = R.cleanProfile(body);
  if (!p.displayName) p.displayName = String(who.teacherName || "").slice(0, 80);
  if (!p.fullName) p.fullName = String(who.teacherName || "").slice(0, 120);
  if (!p.schoolName) p.schoolName = String(who.schoolName || "").slice(0, 160);
  const problems = R.profileProblems(p, { acceptTerms: !!(body && body.acceptTerms) });
  if (!/^\d{4,12}$/.test(p.tscNo)) problems.push("Enter your TSC number (Doravo checks it before you can sell).");
  if (problems.length) throw err(400, problems[0], { problems });
  const existing = await contributorByTeacher(pool, who.tenant, who.teacherId);
  if (existing && existing.status !== "rejected") throw err(409, existing.status === "suspended" ? "Your contributor account is suspended. Contact Doravo." : "You have already applied.");
  const req = pool.request()
    .input("tenant", sql.NVarChar(64), who.tenant).input("tid", sql.Int, who.teacherId).input("email", sql.NVarChar(254), null)
    .input("dn", sql.NVarChar(80), p.displayName).input("fn", sql.NVarChar(120), p.fullName).input("bio", sql.NVarChar(1500), p.bio)
    .input("sj", sql.NVarChar(1000), JSON.stringify(p.subjects)).input("xp", sql.Int, p.experienceYears).input("tsc", sql.NVarChar(20), p.tscNo)
    .input("ph", sql.NVarChar(16), p.payoutPhone).input("sn", sql.NVarChar(160), p.schoolName);
  let id;
  if (existing) {
    await req.input("id", sql.Int, existing.id).query(`UPDATE mkt_contributors SET display_name = @dn, full_name = @fn, bio = @bio, subjects_json = @sj, experience_years = @xp, tsc_no = @tsc,
      payout_phone = @ph, school_name = @sn, status = 'pending', status_note = NULL, terms_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME() WHERE id = @id`);
    id = existing.id;
  } else {
    const r = await req.query(`INSERT INTO mkt_contributors (kind, tenant, teacher_id, email, display_name, full_name, bio, subjects_json, experience_years, tsc_no, payout_phone, school_name, status, terms_at)
      OUTPUT INSERTED.id VALUES ('teacher', @tenant, @tid, @email, @dn, @fn, @bio, @sj, @xp, @tsc, @ph, @sn, 'pending', SYSUTCDATETIME())`);
    id = r.recordset?.[0]?.id;
  }
  await audit(pool, `teacher:${who.tenant}:${who.teacherId}`, "contributor.applied", "contributor", id, { kind: "teacher" });
  await notice(pool, id, "Thank you for applying. Doravo checks your TSC number and lets you know here, usually within two working days.");
  return contributorById(pool, id);
}

/* An independent teacher signs up on the public page. */
async function signupIndependent(pool, body) {
  const p = R.cleanProfile(body, { independent: true });
  if (!p.displayName) p.displayName = p.fullName.slice(0, 80);
  const password = body && typeof body.password === "string" ? body.password : "";
  const problems = R.profileProblems(p, { independent: true, acceptTerms: !!(body && body.acceptTerms), password });
  if (problems.length) throw err(400, problems[0], { problems });
  const dup = await pool.request().input("e", sql.NVarChar(254), p.email).query(`SELECT TOP 1 id FROM mkt_contributors WHERE email = @e`);
  if (dup.recordset?.length) throw err(409, "An account with this email already exists. Sign in instead.");
  const hash = await bcrypt.hash(password, 10);
  const r = await pool.request()
    .input("email", sql.NVarChar(254), p.email).input("hash", sql.NVarChar(200), hash)
    .input("dn", sql.NVarChar(80), p.displayName).input("fn", sql.NVarChar(120), p.fullName).input("bio", sql.NVarChar(1500), p.bio)
    .input("sj", sql.NVarChar(1000), JSON.stringify(p.subjects)).input("xp", sql.Int, p.experienceYears).input("tsc", sql.NVarChar(20), p.tscNo)
    .input("idn", sql.NVarChar(20), p.idNo).input("ph", sql.NVarChar(16), p.payoutPhone).input("sn", sql.NVarChar(160), p.schoolName)
    .query(`INSERT INTO mkt_contributors (kind, email, password_hash, display_name, full_name, bio, subjects_json, experience_years, tsc_no, id_no, payout_phone, school_name, status, terms_at)
      OUTPUT INSERTED.id VALUES ('independent', @email, @hash, @dn, @fn, @bio, @sj, @xp, @tsc, @idn, @ph, @sn, 'pending', SYSUTCDATETIME())`);
  const id = r.recordset?.[0]?.id;
  await audit(pool, `independent:${p.email}`, "contributor.signed_up", "contributor", id, { kind: "independent" });
  await notice(pool, id, "Welcome to the Doravo Contributors Marketplace. Doravo checks your TSC and ID numbers; you can prepare items while you wait.");
  return contributorById(pool, id);
}

const MAX_FAILS = 5, LOCK_MIN = 15;
let DUMMY = null;
const dummyHash = () => (DUMMY = DUMMY || bcrypt.hashSync("not-a-password", 10));
async function loginIndependent(pool, email, password, now = new Date()) {
  const e = String(email || "").trim().toLowerCase();
  const r = await pool.request().input("e", sql.NVarChar(254), e).query(`SELECT TOP 1 id, password_hash, status, failed_logins, locked_until FROM mkt_contributors WHERE email = @e AND kind = 'independent'`);
  const row = r.recordset?.[0];
  const bad = err(401, "Wrong email or password.");
  if (!row || !row.password_hash) { await bcrypt.compare(String(password || ""), dummyHash()); throw bad; } // same time either way
  if (row.locked_until && new Date(row.locked_until) > now) throw err(429, `Too many wrong passwords. Try again after ${LOCK_MIN} minutes.`);
  const ok = await bcrypt.compare(String(password || ""), row.password_hash);
  if (!ok) {
    const fails = (row.failed_logins || 0) + 1;
    await pool.request().input("id", sql.Int, row.id).input("f", sql.Int, fails >= MAX_FAILS ? 0 : fails)
      .input("lu", sql.DateTime2, fails >= MAX_FAILS ? new Date(now.getTime() + LOCK_MIN * 60000) : null)
      .query(`UPDATE mkt_contributors SET failed_logins = @f, locked_until = @lu WHERE id = @id`);
    throw bad;
  }
  await pool.request().input("id", sql.Int, row.id).query(`UPDATE mkt_contributors SET failed_logins = 0, locked_until = NULL, last_login_at = SYSUTCDATETIME() WHERE id = @id`);
  return contributorById(pool, row.id);
}

async function updateProfile(pool, c, body) {
  const p = R.cleanProfile({ ...contributorView(c), ...(body || {}) });
  if (!p.displayName || p.displayName.length < 3) throw err(400, "Enter the name buyers see (at least 3 characters).");
  if (body && body.payoutPhone !== undefined && !p.payoutPhone) throw err(400, "Enter a Kenyan M-Pesa number (e.g. 0712 345 678).");
  if (!p.subjects.length) throw err(400, "List at least one subject you teach.");
  await pool.request().input("id", sql.Int, c.id).input("dn", sql.NVarChar(80), p.displayName).input("bio", sql.NVarChar(1500), p.bio)
    .input("sj", sql.NVarChar(1000), JSON.stringify(p.subjects)).input("xp", sql.Int, p.experienceYears).input("ph", sql.NVarChar(16), p.payoutPhone)
    .input("sn", sql.NVarChar(160), p.schoolName)
    .query(`UPDATE mkt_contributors SET display_name = @dn, bio = @bio, subjects_json = @sj, experience_years = @xp, payout_phone = @ph, school_name = @sn, updated_at = SYSUTCDATETIME() WHERE id = @id`);
  if (p.payoutPhone !== c.payout_phone) {
    await audit(pool, `contributor:${c.id}`, "contributor.payout_phone_changed", "contributor", c.id, { from: c.payout_phone, to: p.payoutPhone });
    await notice(pool, c.id, `Your M-Pesa payout number was changed to ${p.payoutPhone}. If you did not do this, contact Doravo at once.`);
  }
  return contributorById(pool, c.id);
}

async function changePassword(pool, c, current, next) {
  const r = await pool.request().input("id", sql.Int, c.id).query(`SELECT password_hash FROM mkt_contributors WHERE id = @id`);
  const hash = r.recordset?.[0]?.password_hash;
  if (!hash || !(await bcrypt.compare(String(current || ""), hash))) throw err(400, "Your current password is wrong.");
  const s = String(next || "");
  if (s.length < 8 || !/[A-Za-z]/.test(s) || !/\d/.test(s)) throw err(400, "Use a password of at least 8 characters with letters and numbers.");
  await pool.request().input("id", sql.Int, c.id).input("h", sql.NVarChar(200), await bcrypt.hash(s, 10)).query(`UPDATE mkt_contributors SET password_hash = @h, updated_at = SYSUTCDATETIME() WHERE id = @id`);
  await audit(pool, `contributor:${c.id}`, "contributor.password_changed", "contributor", c.id, null);
}

async function notices(pool, cid) {
  const r = await pool.request().input("c", sql.Int, cid).query(`SELECT TOP 50 id, text, read_at, created_at FROM mkt_notices WHERE contributor_id = @c ORDER BY id DESC`);
  return (r.recordset || []).map((n) => ({ id: n.id, text: n.text, read: !!n.read_at, at: iso(n.created_at) }));
}
async function readNotices(pool, cid) {
  await pool.request().input("c", sql.Int, cid).query(`UPDATE mkt_notices SET read_at = SYSUTCDATETIME() WHERE contributor_id = @c AND read_at IS NULL`);
}

/* ---------------- items (contributor side) ---------------- */
const I_COLS = `i.id, i.contributor_id, i.type, i.curriculum, i.level, i.subject, i.term, i.year, i.category, i.title, i.description, i.duration_min, i.total_marks, i.question_count,
  i.price, i.status, i.status_note, i.live_revision_id, i.sales_count, i.rating_sum, i.rating_count, i.listed_at, i.created_at, i.updated_at`;

function revisionView(r) {
  if (!r) return null;
  return { id: r.id, revNo: r.rev_no, status: r.status, notes: r.notes || "", submittedAt: iso(r.submitted_at), reviewedAt: iso(r.reviewed_at), updatedAt: iso(r.updated_at),
    meta: parse(r.meta_json, {}), content: parse(r.content_json, { instructions: "", questions: [] }) };
}
const ITEM_STATUS_LABEL = { draft: "Draft", in_review: "Waiting for review", listed: "On sale", paused: "Paused by you", rejected: "Not accepted", removed: "Removed by Doravo" };
function myItemRow(row) {
  return { ...R.itemCard(row), status: row.status, statusLabel: ITEM_STATUS_LABEL[row.status] || row.status, statusNote: row.status_note || "",
    working: row.w_id ? { id: row.w_id, status: row.w_status, notes: row.w_notes || "", revNo: row.w_rev } : null, updatedAt: iso(row.updated_at) };
}
async function listMyItems(pool, cid) {
  const r = await pool.request().input("c", sql.Int, cid).query(`SELECT ${I_COLS}, w.id AS w_id, w.status AS w_status, w.notes AS w_notes, w.rev_no AS w_rev
    FROM mkt_items i OUTER APPLY (SELECT TOP 1 id, status, notes, rev_no FROM mkt_revisions r WHERE r.item_id = i.id AND r.status IN ('draft','submitted','returned','rejected') ORDER BY r.rev_no DESC) w
    WHERE i.contributor_id = @c ORDER BY i.updated_at DESC`);
  return (r.recordset || []).map(myItemRow);
}
async function itemRow(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT TOP 1 ${I_COLS} FROM mkt_items i WHERE i.id = @id`);
  return r.recordset?.[0] || null;
}
async function latestRevision(pool, itemId) {
  const r = await pool.request().input("i", sql.Int, itemId).query(`SELECT TOP 1 * FROM mkt_revisions WHERE item_id = @i ORDER BY rev_no DESC`);
  return r.recordset?.[0] || null;
}
async function revisionById(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT TOP 1 * FROM mkt_revisions WHERE id = @id`);
  return r.recordset?.[0] || null;
}
async function ownItem(pool, c, id) {
  const it = await itemRow(pool, id);
  if (!it || it.contributor_id !== c.id) throw err(404, "Item not found.");
  return it;
}

function checkContent(meta, content) {
  if ((content.questions || []).length > R.LIMITS.questions[1]) throw err(400, `At most ${R.LIMITS.questions[1]} questions per item.`);
  return { meta, content };
}
async function createItem(pool, c, body) {
  if (c.status === "suspended" || c.status === "rejected") throw err(403, "Your contributor account cannot add items. Contact Doravo.");
  const meta = R.cleanMeta(body && body.meta);
  const content = R.cleanContent(body && body.content);
  checkContent(meta, content);
  if (!meta.title) meta.title = "Untitled item";
  const r = await pool.request().input("c", sql.Int, c.id).input("ty", sql.NVarChar(20), meta.type).input("cu", sql.NVarChar(20), meta.curriculum)
    .input("t", sql.NVarChar(160), meta.title).input("m", sql.NVarChar(sql.MAX), JSON.stringify(meta)).input("ct", sql.NVarChar(sql.MAX), JSON.stringify(content))
    .query(`SET XACT_ABORT ON; BEGIN TRAN;
      DECLARE @id INT;
      INSERT INTO mkt_items (contributor_id, type, curriculum, title, status) VALUES (@c, @ty, @cu, @t, 'draft');
      SET @id = SCOPE_IDENTITY();
      INSERT INTO mkt_revisions (item_id, rev_no, meta_json, content_json, status) VALUES (@id, 1, @m, @ct, 'draft');
      COMMIT; SELECT @id AS id;`);
  const id = r.recordset?.[0]?.id;
  await audit(pool, `contributor:${c.id}`, "item.created", "item", id, { type: meta.type });
  return getMyItem(pool, c, id);
}
async function getMyItem(pool, c, id) {
  const it = await ownItem(pool, c, id);
  const latest = await latestRevision(pool, id);
  const live = it.live_revision_id ? await revisionById(pool, it.live_revision_id) : null;
  return { item: myItemRow(it), working: revisionView(latest), live: live ? { id: live.id, revNo: live.rev_no } : null };
}

async function saveDraft(pool, c, id, body) {
  const it = await ownItem(pool, c, id);
  if (it.status === "removed") throw err(403, "Doravo removed this item; it cannot be changed.");
  const meta = R.cleanMeta(body && body.meta);
  const content = R.cleanContent(body && body.content);
  checkContent(meta, content);
  if (!meta.title) meta.title = "Untitled item";
  if (it.live_revision_id && meta.type !== it.type) throw err(400, "The type of an item on sale cannot change. Make a new item instead.");
  const latest = await latestRevision(pool, id);
  const m = JSON.stringify(meta), ct = JSON.stringify(content);
  if (latest && latest.status === "submitted") throw err(409, "This item is waiting for review. Withdraw it from review first to change it.");
  if (latest && ["draft", "returned", "rejected"].includes(latest.status)) {
    await pool.request().input("id", sql.Int, latest.id).input("m", sql.NVarChar(sql.MAX), m).input("ct", sql.NVarChar(sql.MAX), ct)
      .query(`UPDATE mkt_revisions SET meta_json = @m, content_json = @ct, status = 'draft', updated_at = SYSUTCDATETIME() WHERE id = @id`);
  } else {
    await pool.request().input("i", sql.Int, id).input("n", sql.Int, (latest ? latest.rev_no : 0) + 1).input("m", sql.NVarChar(sql.MAX), m).input("ct", sql.NVarChar(sql.MAX), ct)
      .query(`INSERT INTO mkt_revisions (item_id, rev_no, meta_json, content_json, status) VALUES (@i, @n, @m, @ct, 'draft')`);
  }
  if (!it.live_revision_id) {
    await pool.request().input("id", sql.Int, id).input("t", sql.NVarChar(160), meta.title).input("ty", sql.NVarChar(20), meta.type).input("cu", sql.NVarChar(20), meta.curriculum)
      .query(`UPDATE mkt_items SET title = @t, type = @ty, curriculum = @cu, status = CASE WHEN status = 'rejected' THEN 'draft' ELSE status END, updated_at = SYSUTCDATETIME() WHERE id = @id`);
  } else {
    await pool.request().input("id", sql.Int, id).query(`UPDATE mkt_items SET updated_at = SYSUTCDATETIME() WHERE id = @id`);
  }
  return getMyItem(pool, c, id);
}

async function submitItem(pool, c, id, settings) {
  if (c.status !== "verified") throw err(403, c.status === "pending" ? "Doravo is still checking your details. You can submit items once you are verified." : "Your contributor account cannot submit items. Contact Doravo.");
  const it = await ownItem(pool, c, id);
  if (it.status === "removed") throw err(403, "Doravo removed this item.");
  const latest = await latestRevision(pool, id);
  if (!latest || latest.status !== "draft" && latest.status !== "returned") throw err(409, latest && latest.status === "submitted" ? "This item is already waiting for review." : "Make a change first; there is nothing new to submit.");
  const meta = R.cleanMeta(parse(latest.meta_json, {}));
  const content = R.cleanContent(parse(latest.content_json, {}));
  const problems = R.submitProblems(meta, content, settings);
  if (problems.length) throw err(400, problems[0], { problems });
  await pool.request().input("id", sql.Int, latest.id).query(`UPDATE mkt_revisions SET status = 'submitted', submitted_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME() WHERE id = @id`);
  if (!it.live_revision_id) await pool.request().input("id", sql.Int, id).query(`UPDATE mkt_items SET status = 'in_review', updated_at = SYSUTCDATETIME() WHERE id = @id`);
  await audit(pool, `contributor:${c.id}`, "item.submitted", "item", id, { revision: latest.id });
  return getMyItem(pool, c, id);
}
async function withdrawItem(pool, c, id) {
  const it = await ownItem(pool, c, id);
  const latest = await latestRevision(pool, id);
  if (!latest || latest.status !== "submitted") throw err(409, "This item is not waiting for review.");
  await pool.request().input("id", sql.Int, latest.id).query(`UPDATE mkt_revisions SET status = 'draft', submitted_at = NULL, updated_at = SYSUTCDATETIME() WHERE id = @id`);
  if (!it.live_revision_id) await pool.request().input("id", sql.Int, id).query(`UPDATE mkt_items SET status = 'draft', updated_at = SYSUTCDATETIME() WHERE id = @id`);
  return getMyItem(pool, c, id);
}
async function deleteItem(pool, c, id) {
  const it = await ownItem(pool, c, id);
  if (it.live_revision_id || it.sales_count > 0) throw err(409, "An item that has been on sale cannot be deleted. Pause it instead.");
  await pool.request().input("id", sql.Int, id).query(`DELETE FROM mkt_revisions WHERE item_id = @id; DELETE FROM mkt_items WHERE id = @id;`);
  await audit(pool, `contributor:${c.id}`, "item.deleted", "item", id, null);
}
async function pauseItem(pool, c, id, paused) {
  const it = await ownItem(pool, c, id);
  if (paused && it.status !== "listed") throw err(409, "Only an item on sale can be paused.");
  if (!paused && it.status !== "paused") throw err(409, "This item is not paused.");
  if (!paused && c.status !== "verified") throw err(403, "Your contributor account is not active.");
  await pool.request().input("id", sql.Int, id).input("s", sql.NVarChar(16), paused ? "paused" : "listed").query(`UPDATE mkt_items SET status = @s, updated_at = SYSUTCDATETIME() WHERE id = @id`);
  await audit(pool, `contributor:${c.id}`, paused ? "item.paused" : "item.resumed", "item", id, null);
  return getMyItem(pool, c, id);
}

async function earnings(pool, cid, now = new Date()) {
  const e = await pool.request().input("c", sql.Int, cid).query(`SELECT TOP 500 e.id, e.order_id, e.item_id, e.gross, e.commission, e.net, e.status, e.available_at, e.payout_id, e.created_at, i.title
    FROM mkt_earnings e LEFT JOIN mkt_items i ON i.id = e.item_id WHERE e.contributor_id = @c ORDER BY e.id DESC`);
  const p = await pool.request().input("c", sql.Int, cid).query(`SELECT id, month, amount, sales, phone, status, receipt, paid_at, created_at FROM mkt_payouts WHERE contributor_id = @c ORDER BY id DESC`);
  const rows = e.recordset || [];
  return {
    balances: R.balances(rows, now),
    inPayout: R.money(rows.filter((r) => r.status === "held" && r.payout_id).reduce((s, r) => s + Number(r.net), 0)),
    sales: rows.map((r) => ({ id: r.id, itemId: r.item_id, title: r.title || "", gross: Number(r.gross), commission: Number(r.commission), net: Number(r.net),
      status: r.status === "held" && new Date(r.available_at) <= now ? (r.payout_id ? "in_payout" : "available") : r.status, availableAt: iso(r.available_at), at: iso(r.created_at) })),
    payouts: (p.recordset || []).map((x) => ({ id: x.id, month: x.month, amount: Number(x.amount), sales: x.sales, phone: x.phone, status: x.status, receipt: x.receipt || "", paidAt: iso(x.paid_at) })),
  };
}

/* ---------------- moderation (Doravo) ---------------- */
async function reviewQueue(pool) {
  const r = await pool.request().query(`SELECT r.id AS revision_id, r.rev_no, r.submitted_at, r.meta_json, ${I_COLS}, c.display_name AS contributor_name, c.status AS contributor_status, c.kind AS contributor_kind
    FROM mkt_revisions r INNER JOIN mkt_items i ON i.id = r.item_id LEFT JOIN mkt_contributors c ON c.id = i.contributor_id
    WHERE r.status = 'submitted' ORDER BY r.submitted_at ASC`);
  return (r.recordset || []).map((x) => {
    const meta = parse(x.meta_json, {});
    return { revisionId: x.revision_id, revNo: x.rev_no, submittedAt: iso(x.submitted_at), itemId: x.id, isUpdate: !!x.live_revision_id,
      title: meta.title || x.title, type: meta.type || x.type, subject: meta.subject || "", level: meta.level || "", price: Number(meta.price || 0),
      contributor: { id: x.contributor_id, name: x.contributor_name, status: x.contributor_status, kind: x.contributor_kind } };
  });
}
async function revisionForReview(pool, revId) {
  const rev = await revisionById(pool, revId);
  if (!rev) throw err(404, "Revision not found.");
  const it = await itemRow(pool, rev.item_id);
  const c = it ? await contributorById(pool, it.contributor_id) : null;
  const content = R.cleanContent(parse(rev.content_json, {}));
  const meta = R.cleanMeta(parse(rev.meta_json, {}));
  const mine = R.fingerprints(content);
  const others = await pool.request().input("id", sql.Int, rev.item_id)
    .query(`SELECT i.id, i.title, i.status, i.fingerprints, i.contributor_id, c.display_name FROM mkt_items i LEFT JOIN mkt_contributors c ON c.id = i.contributor_id
            WHERE i.id <> @id AND i.fingerprints IS NOT NULL AND i.status IN ('listed','paused','removed')`);
  const duplicates = (others.recordset || []).map((o) => ({ itemId: o.id, title: o.title, status: o.status, contributor: o.display_name, sameContributor: o.contributor_id === (it && it.contributor_id), share: R.overlap(mine, parse(o.fingerprints, [])) }))
    .filter((d) => d.share >= 0.3).sort((a, b) => b.share - a.share).slice(0, 10);
  const live = it && it.live_revision_id && it.live_revision_id !== rev.id ? await revisionById(pool, it.live_revision_id) : null;
  return { revision: revisionView({ ...rev, meta_json: JSON.stringify(meta), content_json: JSON.stringify(content) }), item: it ? myItemRow(it) : null, contributor: contributorView(c, { full: true }),
    problems: R.submitProblems(meta, content, await getSettings(pool)), duplicates, totalMarks: R.totalMarks(content),
    previous: live ? { revNo: live.rev_no, questionCount: (parse(live.content_json, {}).questions || []).length, meta: parse(live.meta_json, {}) } : null };
}
async function decideRevision(pool, revId, decision, notes, by) {
  const rev = await revisionById(pool, revId);
  if (!rev) throw err(404, "Revision not found.");
  if (rev.status !== "submitted") throw err(409, "This revision is not waiting for review (it may have been withdrawn).");
  const it = await itemRow(pool, rev.item_id);
  if (!it) throw err(404, "Item not found.");
  const note = String(notes || "").trim().slice(0, 2000);
  if ((decision === "return" || decision === "reject") && note.length < 5) throw err(400, "Tell the contributor what to change (a short note).");
  if (decision === "approve") {
    const meta = R.cleanMeta(parse(rev.meta_json, {}));
    const content = R.cleanContent(parse(rev.content_json, {}));
    await pool.request().input("rid", sql.Int, rev.id).input("iid", sql.Int, it.id).input("by", sql.NVarChar(120), by).input("n", sql.NVarChar(2000), note || null)
      .input("ty", sql.NVarChar(20), meta.type).input("cu", sql.NVarChar(20), meta.curriculum).input("lv", sql.NVarChar(40), meta.level).input("sj", sql.NVarChar(80), meta.subject)
      .input("tm", sql.Int, meta.term).input("yr", sql.Int, meta.year).input("ca", sql.NVarChar(30), meta.category).input("ti", sql.NVarChar(160), meta.title)
      .input("de", sql.NVarChar(3000), meta.description).input("du", sql.Int, meta.durationMin).input("mk", sql.Int, R.totalMarks(content)).input("qc", sql.Int, content.questions.length)
      .input("pr", sql.Decimal(10, 2), meta.price).input("fp", sql.NVarChar(sql.MAX), JSON.stringify(R.fingerprints(content)))
      .query(`SET XACT_ABORT ON; BEGIN TRAN;
        UPDATE mkt_revisions SET status = 'superseded', updated_at = SYSUTCDATETIME() WHERE item_id = @iid AND status = 'approved';
        UPDATE mkt_revisions SET status = 'approved', notes = @n, reviewed_by = @by, reviewed_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME() WHERE id = @rid;
        UPDATE mkt_items SET type = @ty, curriculum = @cu, level = @lv, subject = @sj, term = @tm, year = @yr, category = @ca, title = @ti, description = @de, duration_min = @du,
          total_marks = @mk, question_count = @qc, price = @pr, fingerprints = @fp, live_revision_id = @rid, status_note = NULL,
          status = CASE WHEN status = 'paused' THEN 'paused' ELSE 'listed' END, listed_at = COALESCE(listed_at, SYSUTCDATETIME()), updated_at = SYSUTCDATETIME() WHERE id = @iid;
        COMMIT;`);
    await notice(pool, it.contributor_id, `"${meta.title}" was approved${it.live_revision_id ? " — the update is now what buyers get" : " and is now on sale"}.${note ? ` Note from Doravo: ${note}` : ""}`);
  } else if (decision === "return" || decision === "reject") {
    const st = decision === "return" ? "returned" : "rejected";
    await pool.request().input("rid", sql.Int, rev.id).input("iid", sql.Int, it.id).input("by", sql.NVarChar(120), by).input("n", sql.NVarChar(2000), note).input("st", sql.NVarChar(16), st)
      .input("ist", sql.NVarChar(16), decision === "return" ? "draft" : "rejected")
      .query(`UPDATE mkt_revisions SET status = @st, notes = @n, reviewed_by = @by, reviewed_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME() WHERE id = @rid;
        UPDATE mkt_items SET status = CASE WHEN live_revision_id IS NULL THEN @ist ELSE status END, updated_at = SYSUTCDATETIME() WHERE id = @iid;`);
    const title = parse(rev.meta_json, {}).title || it.title;
    await notice(pool, it.contributor_id, decision === "return" ? `"${title}" needs changes before it can go on sale: ${note}` : `"${title}" was not accepted: ${note}`);
  } else throw err(400, "Unknown decision.");
  await audit(pool, by, `revision.${decision}`, "revision", rev.id, { item: it.id, note });
  return { ok: true };
}
async function setItemRemoved(pool, id, removed, reason, by) {
  const it = await itemRow(pool, id);
  if (!it) throw err(404, "Item not found.");
  if (removed && !["listed", "paused", "in_review", "draft"].includes(it.status)) throw err(409, "This item is not on sale.");
  if (!removed && it.status !== "removed") throw err(409, "This item is not removed.");
  if (!removed && !it.live_revision_id) throw err(409, "This item was never approved; it cannot be put back on sale.");
  const note = String(reason || "").trim().slice(0, 1000);
  if (removed && note.length < 5) throw err(400, "Give the reason (the contributor sees it).");
  await pool.request().input("id", sql.Int, id).input("s", sql.NVarChar(16), removed ? "removed" : "listed").input("n", sql.NVarChar(1000), removed ? note : null)
    .query(`UPDATE mkt_items SET status = @s, status_note = @n, updated_at = SYSUTCDATETIME() WHERE id = @id`);
  await notice(pool, it.contributor_id, removed ? `Doravo took "${it.title}" off sale: ${note}` : `"${it.title}" is back on sale.`);
  await audit(pool, by, removed ? "item.removed" : "item.restored", "item", id, note);
}
async function deskItems(pool, { status, q } = {}) {
  const req = pool.request();
  const where = [];
  if (status) { req.input("s", sql.NVarChar(16), status); where.push("i.status = @s"); }
  if (q) { req.input("q", sql.NVarChar(200), `%${String(q).slice(0, 100)}%`); where.push("(i.title LIKE @q OR i.subject LIKE @q OR c.display_name LIKE @q)"); }
  const r = await req.query(`SELECT TOP 500 ${I_COLS}, c.display_name AS contributor_name, c.status AS contributor_status, c.kind AS contributor_kind,
      (SELECT COUNT(*) FROM mkt_reports rp WHERE rp.item_id = i.id AND rp.status = 'open') AS open_reports
    FROM mkt_items i LEFT JOIN mkt_contributors c ON c.id = i.contributor_id ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY i.updated_at DESC`);
  return (r.recordset || []).map((x) => ({ ...myItemRow(x), openReports: x.open_reports || 0 }));
}
async function listContributors(pool, { status, q } = {}) {
  const req = pool.request(); const where = [];
  if (status) { req.input("s", sql.NVarChar(16), status); where.push("c.status = @s"); }
  if (q) { req.input("q", sql.NVarChar(200), `%${String(q).slice(0, 100)}%`); where.push("(c.display_name LIKE @q OR c.full_name LIKE @q OR c.email LIKE @q OR c.tsc_no LIKE @q OR c.school_name LIKE @q)"); }
  const r = await req.query(`SELECT TOP 500 ${C_COLS.split(", ").map((k) => `c.${k}`).join(", ")},
      (SELECT COUNT(*) FROM mkt_items i WHERE i.contributor_id = c.id AND i.status = 'listed') AS listed,
      (SELECT COALESCE(SUM(e.net), 0) FROM mkt_earnings e WHERE e.contributor_id = c.id AND e.status <> 'reversed') AS lifetime
    FROM mkt_contributors c ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY CASE WHEN c.status = 'pending' THEN 0 ELSE 1 END, c.created_at DESC`);
  return (r.recordset || []).map((c) => ({ ...contributorView(c, { full: true }), listed: c.listed || 0, lifetime: Number(c.lifetime || 0) }));
}
const C_STATUS = { verify: "verified", reject: "rejected", suspend: "suspended", reinstate: "verified" };
async function setContributorStatus(pool, id, action, note, by) {
  const st = C_STATUS[action];
  if (!st) throw err(400, "Unknown action.");
  const c = await contributorById(pool, id);
  if (!c) throw err(404, "Contributor not found.");
  const n = String(note || "").trim().slice(0, 1000);
  if ((action === "reject" || action === "suspend") && n.length < 5) throw err(400, "Give the reason (the contributor sees it).");
  if (action === "reinstate" && c.status !== "suspended") throw err(409, "Only a suspended contributor can be reinstated.");
  await pool.request().input("id", sql.Int, id).input("s", sql.NVarChar(16), st).input("n", sql.NVarChar(1000), n || null).input("by", sql.NVarChar(120), by)
    .query(`UPDATE mkt_contributors SET status = @s, status_note = @n, verified_by = CASE WHEN @s = 'verified' THEN @by ELSE verified_by END,
      verified_at = CASE WHEN @s = 'verified' THEN SYSUTCDATETIME() ELSE verified_at END, updated_at = SYSUTCDATETIME() WHERE id = @id`);
  if (action === "suspend") await pool.request().input("id", sql.Int, id).query(`UPDATE mkt_items SET status = 'paused', updated_at = SYSUTCDATETIME() WHERE contributor_id = @id AND status = 'listed'`);
  const msg = { verify: "You are verified. Submit your items for review; Doravo checks each one before it goes on sale.", reject: `Your contributor application was not accepted: ${n}`,
    suspend: `Your contributor account is suspended and your items are paused: ${n}`, reinstate: "Your contributor account is active again. Resume the items you want on sale." }[action];
  await notice(pool, id, msg);
  await audit(pool, by, `contributor.${action}`, "contributor", id, n);
}

/* ---------------- shop (schools) ---------------- */
const SORTS = { newest: "i.listed_at DESC", popular: "i.sales_count DESC, i.listed_at DESC", rating: "CASE WHEN i.rating_count = 0 THEN 0 ELSE CAST(i.rating_sum AS FLOAT) / i.rating_count END DESC, i.rating_count DESC",
  price_asc: "i.price ASC", price_desc: "i.price DESC" };
async function browse(pool, tenant, q = {}) {
  const req = pool.request().input("tenant", sql.NVarChar(64), tenant);
  const where = ["i.status = 'listed'", "c.status = 'verified'"];
  const add = (k, col, len = 80) => { if (q[k]) { req.input(k, sql.NVarChar(len), String(q[k]).slice(0, len)); where.push(`${col} = @${k}`); } };
  add("type", "i.type", 20); add("curriculum", "i.curriculum", 20); add("level", "i.level", 40); add("subject", "i.subject"); add("category", "i.category", 30);
  if (q.q) { req.input("q", sql.NVarChar(200), `%${String(q.q).slice(0, 100)}%`); where.push("(i.title LIKE @q OR i.subject LIKE @q OR i.description LIKE @q OR c.display_name LIKE @q)"); }
  if (q.maxPrice && Number(q.maxPrice) > 0) { req.input("mp", sql.Decimal(10, 2), Number(q.maxPrice)); where.push("i.price <= @mp"); }
  if (q.owned === "1") where.push("EXISTS (SELECT 1 FROM mkt_licences l WHERE l.item_id = i.id AND l.tenant = @tenant AND l.revoked_at IS NULL)");
  const page = Math.max(1, Number.parseInt(q.page, 10) || 1), size = 24;
  req.input("off", sql.Int, (page - 1) * size).input("size", sql.Int, size);
  const r = await req.query(`SELECT ${I_COLS}, c.display_name AS contributor_name, c.status AS contributor_status, c.kind AS contributor_kind, COUNT(*) OVER() AS total_rows,
      (SELECT TOP 1 l.id FROM mkt_licences l WHERE l.item_id = i.id AND l.tenant = @tenant AND l.revoked_at IS NULL) AS licence_id
    FROM mkt_items i INNER JOIN mkt_contributors c ON c.id = i.contributor_id WHERE ${where.join(" AND ")}
    ORDER BY ${SORTS[q.sort] || SORTS.newest}, i.id DESC OFFSET @off ROWS FETCH NEXT @size ROWS ONLY`);
  const rows = r.recordset || [];
  const facets = await pool.request().query(`SELECT i.subject, i.level, i.curriculum, COUNT(*) AS n FROM mkt_items i INNER JOIN mkt_contributors c ON c.id = i.contributor_id
    WHERE i.status = 'listed' AND c.status = 'verified' GROUP BY i.subject, i.level, i.curriculum`);
  const f = { subjects: {}, levels: {} };
  for (const x of facets.recordset || []) { if (x.subject) f.subjects[x.subject] = (f.subjects[x.subject] || 0) + x.n; if (x.level) f.levels[x.level] = (f.levels[x.level] || 0) + x.n; }
  return { items: rows.map((x) => ({ ...R.itemCard(x), owned: !!x.licence_id, licenceId: x.licence_id || null })), total: rows[0]?.total_rows || 0, page, pageSize: size,
    subjects: Object.keys(f.subjects).sort(), levels: Object.keys(f.levels).sort() };
}
async function licenceFor(pool, tenant, itemId) {
  const r = await pool.request().input("t", sql.NVarChar(64), tenant).input("i", sql.Int, itemId)
    .query(`SELECT TOP 1 id, code, order_id, revision_id, created_at FROM mkt_licences WHERE tenant = @t AND item_id = @i AND revoked_at IS NULL ORDER BY id DESC`);
  return r.recordset?.[0] || null;
}
async function itemDetail(pool, tenant, id, settings) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT TOP 1 ${I_COLS}, c.display_name AS contributor_name, c.status AS contributor_status, c.kind AS contributor_kind, c.bio AS contributor_bio,
      c.experience_years AS contributor_xp, (SELECT COUNT(*) FROM mkt_items x WHERE x.contributor_id = c.id AND x.status = 'listed') AS contributor_items
    FROM mkt_items i INNER JOIN mkt_contributors c ON c.id = i.contributor_id WHERE i.id = @id`);
  const it = r.recordset?.[0];
  const lic = it ? await licenceFor(pool, tenant, id) : null;
  if (!it || (!lic && (it.status !== "listed" || it.contributor_status !== "verified"))) throw err(404, "This item is not on sale.");
  const live = await revisionById(pool, it.live_revision_id);
  const content = R.cleanContent(parse(live && live.content_json, {}));
  const ratings = await pool.request().input("id", sql.Int, id).query(`SELECT TOP 30 id, tenant, school_name, stars, comment, created_at FROM mkt_ratings WHERE item_id = @id AND hidden = 0 ORDER BY updated_at DESC`);
  const pending = await pool.request().input("t", sql.NVarChar(64), tenant).input("id", sql.Int, id)
    .query(`SELECT TOP 1 id, status, created_at FROM mkt_orders WHERE tenant = @t AND item_id = @id AND status = 'pending' AND created_at > DATEADD(MINUTE, -3, SYSUTCDATETIME()) ORDER BY id DESC`);
  return {
    item: { ...R.itemCard(it), status: it.status, contributor: { ...R.itemCard(it).contributor, bio: it.contributor_bio || "", experienceYears: it.contributor_xp || 0, items: it.contributor_items || 0 } },
    preview: R.preview(content, settings),
    owned: !!lic, licenceId: lic ? lic.id : null,
    myRating: (ratings.recordset || []).find((x) => x.tenant === tenant) ? { stars: ratings.recordset.find((x) => x.tenant === tenant).stars, comment: ratings.recordset.find((x) => x.tenant === tenant).comment || "" } : null,
    ratings: (ratings.recordset || []).map((x) => ({ id: x.id, stars: x.stars, comment: x.comment || "", school: x.tenant === tenant ? "Your school" : "A school", at: iso(x.created_at) })),
    pendingOrder: pending.recordset?.[0] ? { id: pending.recordset[0].id } : null,
  };
}

/* Start a purchase. deps: { stkPush(tenant, args), callbackUrl, wallet?, settings? }
   update 71: with a wallet the school types the amount (at least price − wallet) or pays from the wallet. */
async function startOrder(pool, { tenant, schoolName, user, phone, itemId, amount = null, useWallet = false }, deps) {
  const W = deps.wallet ? require("../wallet/service") : null;
  const owner = W ? require("../wallet/rules").owner("school", tenant, schoolName || tenant) : null;
  const it = await itemRow(pool, itemId);
  if (!it || it.status !== "listed") throw err(404, "This item is not on sale.");
  const c = await contributorById(pool, it.contributor_id);
  if (!c || c.status !== "verified") throw err(404, "This item is not on sale.");
  if (await licenceFor(pool, tenant, itemId)) throw err(409, "Your school already owns this item. Open it from the library.");
  const price = R.money(it.price);
  if (!(price > 0)) throw err(409, "This item has no price.");
  const p = W ? await W.planFor(deps.wallet, owner, { price: Math.ceil(price), amount, useWallet }) : { mode: "mpesa", amount: Math.ceil(price) };
  const msisdn = p.mode === "mpesa" ? R.msisdn(phone) : null;
  if (p.mode === "mpesa" && !msisdn) throw err(400, "Enter the M-Pesa number that will pay (e.g. 0712 345 678).");
  const ins = await pool.request().input("i", sql.Int, it.id).input("rv", sql.Int, it.live_revision_id).input("t", sql.NVarChar(64), tenant).input("sn", sql.NVarChar(200), schoolName || tenant)
    .input("u", sql.Int, user.id || null).input("un", sql.NVarChar(160), user.name || user.username || null).input("ph", sql.NVarChar(16), msisdn).input("a", sql.Decimal(10, 2), price)
    .input("pa", sql.Decimal(10, 2), p.mode === "mpesa" ? p.amount : 0)
    .query(`INSERT INTO mkt_orders (item_id, revision_id, tenant, school_name, buyer_user_id, buyer_name, phone, amount, pay_amount, status) OUTPUT INSERTED.id VALUES (@i, @rv, @t, @sn, @u, @un, @ph, @a, @pa, 'pending')`);
  const orderId = ins.recordset?.[0]?.id;
  if (p.mode === "wallet") {
    const settings = deps.settings || await getSettings(pool);
    const r = await W.payFromWallet({ wallet: deps.wallet, owner, area: "market", ref: `order:${orderId}`, price: Math.ceil(price), actor: `school:${tenant}:${user.id}`, label: it.title,
      complete: (amt) => completePayment(pool, orderId, { amount: amt, confirmedBy: "wallet" }, settings) });
    await audit(pool, `school:${tenant}:${user.id}`, "order.wallet", "order", orderId, { item: it.id, amount: price });
    return { orderId, status: "paid", amount: price, paidFrom: "wallet", balance: r.balance, message: `Paid ${R.money(price)} from the school's Doravo wallet. It is in your library.` };
  }
  try {
    const out = await deps.stkPush("market", { phone: msisdn, amount: p.amount, accountRef: `DCM${orderId}`, description: `Doravo item ${it.id}`.slice(0, 13), callbackUrl: deps.callbackUrl });
    await pool.request().input("id", sql.Int, orderId).input("co", sql.NVarChar(80), out.checkoutRequestId || null).input("me", sql.NVarChar(80), out.merchantRequestId || null)
      .query(`UPDATE mkt_orders SET checkout_request_id = @co, merchant_request_id = @me, updated_at = SYSUTCDATETIME() WHERE id = @id`);
    await audit(pool, `school:${tenant}:${user.id}`, "order.started", "order", orderId, { item: it.id, amount: price, prompt: p.amount });
    return { orderId, status: "pending", amount: price, payAmount: p.amount, message: out.customerMessage || "Check your phone and enter your M-Pesa PIN." };
  } catch (e) {
    await pool.request().input("id", sql.Int, orderId).input("f", sql.NVarChar(300), String(e.message || "M-Pesa error").slice(0, 300))
      .query(`UPDATE mkt_orders SET status = 'failed', failure_reason = @f, updated_at = SYSUTCDATETIME() WHERE id = @id`);
    throw err(e.status === 503 ? 503 : 502, e.status === 503 ? "M-Pesa payments for the marketplace are not set up yet. Ask Doravo." : `M-Pesa could not send the prompt: ${e.message}`);
  }
}

/* Record a payment (from the STK callback or a Finance confirmation). Idempotent.
   update 71: with { wallet } the M-Pesa money goes into the school's wallet and the price is taken from it. */
async function completePayment(pool, orderId, { receipt, amount, paidAt, confirmedBy, wallet }, settings) {
  if (wallet) {
    const o = await orderById(pool, orderId);
    if (!o) return { ok: false, reason: "order not found" };
    if (o.status === "paid") return { ok: true, already: true, orderId: o.id };
    const W = require("../wallet/service");
    const owner = require("../wallet/rules").owner("school", o.tenant, o.school_name || o.tenant);
    const paid = amount == null ? Number(o.pay_amount != null && Number(o.pay_amount) > 0 ? o.pay_amount : o.amount) : Number(amount);
    return W.settle({ wallet, owner, area: "market", ref: `order:${o.id}`, price: Math.ceil(Number(o.amount)), paid, receipt, actor: confirmedBy || "mpesa", label: `marketplace order DCM${o.id}`,
      complete: (amt) => completePayment(pool, o.id, { receipt, amount: amt, paidAt, confirmedBy }, settings),
      fail: (msg) => pool.request().input("id", sql.Int, o.id).input("f", sql.NVarChar(300), msg.slice(0, 300))
        .query(`UPDATE mkt_orders SET status = 'failed', failure_reason = @f, updated_at = SYSUTCDATETIME() WHERE id = @id AND status <> 'paid'`) });
  }
  const o = await orderById(pool, orderId);
  if (!o) return { ok: false, reason: "order not found" };
  if (o.status === "paid") return { ok: true, already: true, orderId: o.id };
  if (o.status === "refunded") return { ok: false, reason: "order was refunded" };
  const it = await itemRow(pool, o.item_id);
  if (!it) return { ok: false, reason: "item missing" };
  const paid = amount == null ? Number(o.amount) : Number(amount);
  if (paid + 0.001 < Math.ceil(Number(o.amount))) {
    await pool.request().input("id", sql.Int, o.id).input("f", sql.NVarChar(300), `Paid KSh ${paid}, expected KSh ${o.amount}. Doravo Finance will check.`)
      .query(`UPDATE mkt_orders SET status = 'failed', failure_reason = @f, updated_at = SYSUTCDATETIME() WHERE id = @id AND status <> 'paid'`);
    await audit(pool, confirmedBy || "mpesa", "order.underpaid", "order", o.id, { paid, expected: Number(o.amount), receipt });
    return { ok: false, reason: "underpaid" };
  }
  const s = R.split(o.amount, settings.commissionPct);
  const avail = R.addDays(paidAt || new Date(), settings.holdDays);
  try {
    const r = await pool.request().input("id", sql.Int, o.id).input("rc", sql.NVarChar(40), receipt ? String(receipt).slice(0, 40) : null).input("pa", sql.Decimal(10, 2), paid)
      .input("at", sql.DateTime2, paidAt ? new Date(paidAt) : new Date()).input("by", sql.NVarChar(120), confirmedBy || null)
      .input("item", sql.Int, it.id).input("rev", sql.Int, o.revision_id || it.live_revision_id).input("t", sql.NVarChar(64), o.tenant).input("code", sql.NVarChar(20), R.licenceCode())
      .input("cid", sql.Int, it.contributor_id).input("g", sql.Decimal(10, 2), s.gross).input("cm", sql.Decimal(10, 2), s.commission).input("n", sql.Decimal(10, 2), s.net)
      .input("pct", sql.Decimal(5, 2), settings.commissionPct).input("av", sql.DateTime2, avail)
      .query(`SET XACT_ABORT ON; BEGIN TRAN;
        UPDATE mkt_orders SET status = 'paid', mpesa_receipt = @rc, paid_amount = @pa, paid_at = @at, confirmed_by = @by, failure_reason = NULL, updated_at = SYSUTCDATETIME()
          WHERE id = @id AND status IN ('pending','failed','cancelled');
        IF @@ROWCOUNT = 1
        BEGIN
          INSERT INTO mkt_licences (order_id, item_id, revision_id, tenant, code) VALUES (@id, @item, @rev, @t, @code);
          INSERT INTO mkt_earnings (order_id, contributor_id, item_id, gross, commission, net, commission_pct, status, available_at) VALUES (@id, @cid, @item, @g, @cm, @n, @pct, 'held', @av);
          UPDATE mkt_items SET sales_count = sales_count + 1 WHERE id = @item;
          SELECT 1 AS done;
        END
        ELSE SELECT 0 AS done;
        COMMIT;`);
    const doneNow = r.recordset?.[0]?.done === 1;
    if (doneNow) {
      await audit(pool, confirmedBy || "mpesa", "order.paid", "order", o.id, { receipt, amount: paid });
      await notice(pool, it.contributor_id, `New sale: "${it.title}" — KSh ${s.net} to you (after Doravo's ${settings.commissionPct}%). It becomes payable after ${settings.holdDays} days.`);
    }
    return { ok: true, already: !doneNow, orderId: o.id };
  } catch (e) {
    if (/UX_mkt_orders_receipt|duplicate key/i.test(e.message || "")) return { ok: false, reason: "receipt already used on another order" };
    throw e;
  }
}
async function orderById(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT TOP 1 * FROM mkt_orders WHERE id = @id`);
  return r.recordset?.[0] || null;
}
async function handleStkCallback(pool, parsed, settings, wallet = null) {
  if (!parsed || !parsed.checkoutRequestId) return { ok: false, reason: "not an STK callback" };
  const r = await pool.request().input("co", sql.NVarChar(80), parsed.checkoutRequestId).query(`SELECT TOP 1 id, status FROM mkt_orders WHERE checkout_request_id = @co`);
  const o = r.recordset?.[0];
  if (!o) return { ok: false, reason: "unknown checkout id" };
  if (parsed.state !== "success") {
    await pool.request().input("id", sql.Int, o.id).input("st", sql.NVarChar(16), parsed.state === "cancelled" ? "cancelled" : "failed").input("f", sql.NVarChar(300), String(parsed.resultDesc || "").slice(0, 300))
      .query(`UPDATE mkt_orders SET status = @st, failure_reason = @f, updated_at = SYSUTCDATETIME() WHERE id = @id AND status = 'pending'`);
    return { ok: true, state: parsed.state, orderId: o.id };
  }
  return completePayment(pool, o.id, { receipt: parsed.receipt, amount: parsed.amount, paidAt: parsed.paidAt, confirmedBy: null, wallet }, settings);
}
/* Buyer's view of one order. A status query may mark a pending order failed/cancelled, never paid. deps: { stkQuery } */
async function orderStatus(pool, tenant, id, deps = {}, now = new Date()) {
  let o = await orderById(pool, id);
  if (!o || o.tenant !== tenant) throw err(404, "Order not found.");
  if (o.status === "pending" && o.checkout_request_id && deps.stkQuery && now - new Date(o.created_at) > 25000) {
    try {
      const q = await deps.stkQuery("market", o.checkout_request_id);
      if (q && (q.state === "failed" || q.state === "cancelled")) {
        await pool.request().input("id", sql.Int, o.id).input("st", sql.NVarChar(16), q.state).input("f", sql.NVarChar(300), String(q.resultDesc || "").slice(0, 300))
          .query(`UPDATE mkt_orders SET status = @st, failure_reason = @f, updated_at = SYSUTCDATETIME() WHERE id = @id AND status = 'pending'`);
        o = await orderById(pool, id);
      }
    } catch { /* the query is only a hint */ }
  }
  if (o.status === "pending" && now - new Date(o.created_at) > 10 * 60000) {
    await pool.request().input("id", sql.Int, o.id).query(`UPDATE mkt_orders SET status = 'failed', failure_reason = 'No answer from M-Pesa. If money left your phone, send the M-Pesa message to Doravo.', updated_at = SYSUTCDATETIME() WHERE id = @id AND status = 'pending'`);
    o = await orderById(pool, id);
  }
  const lic = o.status === "paid" ? await licenceFor(pool, tenant, o.item_id) : null;
  return { id: o.id, status: o.status, amount: Number(o.amount), receipt: o.mpesa_receipt || "", failureReason: o.failure_reason || "", licenceId: lic ? lic.id : null };
}
async function schoolOrders(pool, tenant) {
  const r = await pool.request().input("t", sql.NVarChar(64), tenant).query(`SELECT TOP 500 o.id, o.item_id, o.amount, o.status, o.mpesa_receipt, o.phone, o.buyer_name, o.paid_at, o.created_at, o.failure_reason, i.title
    FROM mkt_orders o LEFT JOIN mkt_items i ON i.id = o.item_id WHERE o.tenant = @t ORDER BY o.id DESC`);
  return (r.recordset || []).map((o) => ({ id: o.id, itemId: o.item_id, title: o.title || "", amount: Number(o.amount), status: o.status, receipt: o.mpesa_receipt || "",
    phone: o.phone ? `${o.phone.slice(0, 6)}***${o.phone.slice(-3)}` : "", buyer: o.buyer_name || "", paidAt: iso(o.paid_at), at: iso(o.created_at), failureReason: o.failure_reason || "" }));
}
async function library(pool, tenant) {
  const r = await pool.request().input("t", sql.NVarChar(64), tenant).query(`SELECT l.id AS licence_id, l.code, l.deliveries, l.created_at AS bought_at, l.revision_id AS bought_rev, ${I_COLS},
      c.display_name AS contributor_name, c.status AS contributor_status, c.kind AS contributor_kind
    FROM mkt_licences l INNER JOIN mkt_items i ON i.id = l.item_id LEFT JOIN mkt_contributors c ON c.id = i.contributor_id
    WHERE l.tenant = @t AND l.revoked_at IS NULL ORDER BY l.id DESC`);
  return (r.recordset || []).map((x) => ({ licenceId: x.licence_id, code: x.code, deliveries: x.deliveries, boughtAt: iso(x.bought_at), updated: !!(x.live_revision_id && x.bought_rev && x.live_revision_id !== x.bought_rev), item: R.itemCard(x) }));
}
/* The full paper (with answers) for a school that owns it: the latest approved version, so corrections reach buyers. */
async function licencedContent(pool, tenant, licenceId) {
  const r = await pool.request().input("id", sql.Int, licenceId).input("t", sql.NVarChar(64), tenant)
    .query(`SELECT TOP 1 l.id, l.code, l.item_id, l.revision_id, l.tenant, i.live_revision_id, i.title FROM mkt_licences l INNER JOIN mkt_items i ON i.id = l.item_id WHERE l.id = @id AND l.tenant = @t AND l.revoked_at IS NULL`);
  const l = r.recordset?.[0];
  if (!l) throw err(404, "Your school does not own this item.");
  const rev = await revisionById(pool, l.live_revision_id || l.revision_id);
  if (!rev) throw err(404, "The paper is not available.");
  return { licence: { id: l.id, code: l.code, itemId: l.item_id }, meta: R.cleanMeta(parse(rev.meta_json, {})), content: R.cleanContent(parse(rev.content_json, {})), revNo: rev.rev_no };
}
async function recordDelivery(pool, { licenceId, tenant, target, refId, user }) {
  await pool.request().input("l", sql.Int, licenceId).input("t", sql.NVarChar(64), tenant).input("tg", sql.NVarChar(20), target).input("r", sql.Int, refId || null)
    .input("u", sql.Int, user.id || null).input("un", sql.NVarChar(160), user.name || user.username || null)
    .query(`INSERT INTO mkt_deliveries (licence_id, tenant, target, ref_id, user_id, user_name) VALUES (@l, @t, @tg, @r, @u, @un);
      UPDATE mkt_licences SET deliveries = deliveries + 1 WHERE id = @l;`);
}
async function deliveries(pool, tenant, licenceId) {
  const r = await pool.request().input("l", sql.Int, licenceId).input("t", sql.NVarChar(64), tenant)
    .query(`SELECT TOP 100 id, target, ref_id, user_name, created_at FROM mkt_deliveries WHERE licence_id = @l AND tenant = @t ORDER BY id DESC`);
  return (r.recordset || []).map((d) => ({ id: d.id, target: d.target, refId: d.ref_id, by: d.user_name || "", at: iso(d.created_at) }));
}

async function rateItem(pool, { tenant, schoolName, user }, itemId, body) {
  const v = R.cleanRating(body);
  if (v.error) throw err(400, v.error);
  if (!(await licenceFor(pool, tenant, itemId))) throw err(403, "Only a school that bought this item can rate it.");
  await pool.request().input("i", sql.Int, itemId).input("t", sql.NVarChar(64), tenant).input("sn", sql.NVarChar(200), schoolName || null).input("u", sql.Int, user.id || null)
    .input("un", sql.NVarChar(160), user.name || user.username || null).input("s", sql.Int, v.stars).input("c", sql.NVarChar(1000), v.comment || null)
    .query(`IF EXISTS (SELECT 1 FROM mkt_ratings WHERE item_id = @i AND tenant = @t)
        UPDATE mkt_ratings SET stars = @s, comment = @c, user_id = @u, user_name = @un, updated_at = SYSUTCDATETIME() WHERE item_id = @i AND tenant = @t
      ELSE INSERT INTO mkt_ratings (item_id, tenant, school_name, user_id, user_name, stars, comment) VALUES (@i, @t, @sn, @u, @un, @s, @c);
      UPDATE mkt_items SET rating_sum = (SELECT COALESCE(SUM(stars), 0) FROM mkt_ratings WHERE item_id = @i AND hidden = 0),
        rating_count = (SELECT COUNT(*) FROM mkt_ratings WHERE item_id = @i AND hidden = 0) WHERE id = @i;`);
  return { ok: true };
}
async function reportItem(pool, { tenant, schoolName, user }, itemId, body) {
  const v = R.cleanReport(body);
  if (v.error) throw err(400, v.error);
  const it = await itemRow(pool, itemId);
  if (!it) throw err(404, "Item not found.");
  const open = await pool.request().input("i", sql.Int, itemId).input("t", sql.NVarChar(64), tenant).query(`SELECT TOP 1 id FROM mkt_reports WHERE item_id = @i AND tenant = @t AND status = 'open'`);
  if (open.recordset?.length) throw err(409, "Your school has already reported this item. Doravo is looking at it.");
  const r = await pool.request().input("i", sql.Int, itemId).input("t", sql.NVarChar(64), tenant).input("sn", sql.NVarChar(200), schoolName || null).input("u", sql.Int, user.id || null)
    .input("rp", sql.NVarChar(160), user.name || user.username || null).input("rs", sql.NVarChar(30), v.reason).input("d", sql.NVarChar(2000), v.details || null)
    .query(`INSERT INTO mkt_reports (item_id, tenant, school_name, user_id, reporter, reason, details) OUTPUT INSERTED.id VALUES (@i, @t, @sn, @u, @rp, @rs, @d)`);
  await audit(pool, `school:${tenant}:${user.id}`, "item.reported", "item", itemId, v);
  return { ok: true, id: r.recordset?.[0]?.id };
}
async function requestPurchase(pool, { tenant, user }, itemId, note) {
  const it = await itemRow(pool, itemId);
  if (!it || it.status !== "listed") throw err(404, "This item is not on sale.");
  if (await licenceFor(pool, tenant, itemId)) throw err(409, "Your school already owns this item.");
  const dup = await pool.request().input("i", sql.Int, itemId).input("t", sql.NVarChar(64), tenant).input("u", sql.Int, user.id)
    .query(`SELECT TOP 1 id FROM mkt_requests WHERE item_id = @i AND tenant = @t AND teacher_id = @u AND status = 'open'`);
  if (dup.recordset?.length) throw err(409, "You have already asked the school office to buy this.");
  await pool.request().input("i", sql.Int, itemId).input("t", sql.NVarChar(64), tenant).input("u", sql.Int, user.id).input("un", sql.NVarChar(160), user.name || user.username || null)
    .input("n", sql.NVarChar(500), String(note || "").slice(0, 500) || null)
    .query(`INSERT INTO mkt_requests (item_id, tenant, teacher_id, teacher_name, note) VALUES (@i, @t, @u, @un, @n)`);
  return { ok: true };
}
async function schoolRequests(pool, tenant) {
  const r = await pool.request().input("t", sql.NVarChar(64), tenant).query(`SELECT TOP 300 q.id, q.item_id, q.teacher_name, q.note, q.status, q.created_at, i.title, i.price, i.status AS item_status,
      (SELECT TOP 1 1 FROM mkt_licences l WHERE l.item_id = q.item_id AND l.tenant = q.tenant AND l.revoked_at IS NULL) AS owned
    FROM mkt_requests q LEFT JOIN mkt_items i ON i.id = q.item_id WHERE q.tenant = @t ORDER BY CASE WHEN q.status = 'open' THEN 0 ELSE 1 END, q.id DESC`);
  return (r.recordset || []).map((q) => ({ id: q.id, itemId: q.item_id, title: q.title || "", price: Number(q.price || 0), teacher: q.teacher_name || "", note: q.note || "",
    status: q.owned ? "bought" : q.status, onSale: q.item_status === "listed", at: iso(q.created_at) }));
}
async function closeRequest(pool, tenant, id) {
  await pool.request().input("id", sql.Int, id).input("t", sql.NVarChar(64), tenant).query(`UPDATE mkt_requests SET status = 'closed', closed_at = SYSUTCDATETIME() WHERE id = @id AND tenant = @t AND status = 'open'`);
}

/* ---------------- Doravo desk: orders, refunds, payouts, reports ---------------- */
async function deskOverview(pool, now = new Date()) {
  const month = R.monthKey(now);
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const r = await pool.request().input("ms", sql.DateTime2, start).query(`SELECT
      (SELECT COUNT(*) FROM mkt_contributors WHERE status = 'pending') AS pending_contributors,
      (SELECT COUNT(*) FROM mkt_contributors WHERE status = 'verified') AS verified_contributors,
      (SELECT COUNT(*) FROM mkt_revisions WHERE status = 'submitted') AS queue,
      (SELECT COUNT(*) FROM mkt_items WHERE status = 'listed') AS listed,
      (SELECT COUNT(*) FROM mkt_reports WHERE status = 'open') AS open_reports,
      (SELECT COUNT(*) FROM mkt_orders WHERE status = 'paid' AND paid_at >= @ms) AS sales_month,
      (SELECT COALESCE(SUM(amount), 0) FROM mkt_orders WHERE status = 'paid' AND paid_at >= @ms) AS gross_month,
      (SELECT COALESCE(SUM(commission), 0) FROM mkt_earnings e INNER JOIN mkt_orders o ON o.id = e.order_id WHERE e.status <> 'reversed' AND o.paid_at >= @ms) AS commission_month,
      (SELECT COALESCE(SUM(amount), 0) FROM mkt_orders WHERE status = 'paid') AS gross_all,
      (SELECT COALESCE(SUM(commission), 0) FROM mkt_earnings WHERE status <> 'reversed') AS commission_all,
      (SELECT COALESCE(SUM(net), 0) FROM mkt_earnings WHERE status = 'held') AS owed,
      (SELECT COALESCE(SUM(amount), 0) FROM mkt_payouts WHERE status = 'pending') AS payouts_pending,
      (SELECT COUNT(*) FROM mkt_orders WHERE status = 'failed' AND failure_reason LIKE 'Paid KSh%') AS underpaid`);
  const x = r.recordset?.[0] || {};
  const top = await pool.request().query(`SELECT TOP 5 i.id, i.title, i.sales_count, c.display_name FROM mkt_items i LEFT JOIN mkt_contributors c ON c.id = i.contributor_id WHERE i.sales_count > 0 ORDER BY i.sales_count DESC`);
  const n = (k) => Number(x[k] || 0);
  return { month, pendingContributors: n("pending_contributors"), verifiedContributors: n("verified_contributors"), queue: n("queue"), listed: n("listed"), openReports: n("open_reports"),
    salesMonth: n("sales_month"), grossMonth: n("gross_month"), commissionMonth: n("commission_month"), grossAll: n("gross_all"), commissionAll: n("commission_all"),
    owed: n("owed"), payoutsPending: n("payouts_pending"), underpaid: n("underpaid"),
    top: (top.recordset || []).map((t) => ({ id: t.id, title: t.title, sales: t.sales_count, contributor: t.display_name || "" })) };
}
async function deskOrders(pool, { status, q } = {}) {
  const req = pool.request(); const where = [];
  if (status) { req.input("s", sql.NVarChar(16), status); where.push("o.status = @s"); }
  if (q) { req.input("q", sql.NVarChar(200), `%${String(q).slice(0, 100)}%`); where.push("(o.mpesa_receipt LIKE @q OR o.school_name LIKE @q OR o.phone LIKE @q OR i.title LIKE @q OR CAST(o.id AS NVARCHAR(20)) = @q)"); }
  const r = await req.query(`SELECT TOP 500 o.*, i.title, c.display_name AS contributor_name, e.status AS earning_status, e.payout_id
    FROM mkt_orders o LEFT JOIN mkt_items i ON i.id = o.item_id LEFT JOIN mkt_contributors c ON c.id = i.contributor_id LEFT JOIN mkt_earnings e ON e.order_id = o.id
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY o.id DESC`);
  return (r.recordset || []).map((o) => ({ id: o.id, ref: `DCM${o.id}`, itemId: o.item_id, title: o.title || "", contributor: o.contributor_name || "", tenant: o.tenant, school: o.school_name || o.tenant,
    buyer: o.buyer_name || "", phone: o.phone || "", amount: Number(o.amount), paidAmount: o.paid_amount == null ? null : Number(o.paid_amount), status: o.status, receipt: o.mpesa_receipt || "",
    failureReason: o.failure_reason || "", confirmedBy: o.confirmed_by || "", refundReason: o.refund_reason || "", earning: o.earning_status || null, inPayout: !!o.payout_id,
    paidAt: iso(o.paid_at), at: iso(o.created_at) }));
}
const RECEIPT_RE = /^[A-Z0-9]{8,12}$/;
async function confirmOrder(pool, id, receipt, by, settings, wallet = null) {
  const rc = String(receipt || "").trim().toUpperCase();
  if (!RECEIPT_RE.test(rc)) throw err(400, "Enter the M-Pesa receipt code from the payment message (e.g. SKL4ABCD12).");
  const o = await orderById(pool, id);
  if (!o) throw err(404, "Order not found.");
  if (o.status === "paid") throw err(409, "This order is already paid.");
  if (o.status === "refunded") throw err(409, "This order was refunded.");
  const r = await completePayment(pool, id, { receipt: rc, amount: wallet ? null : o.amount, paidAt: new Date(), confirmedBy: by, wallet }, settings);
  if (!r.ok) throw err(409, r.reason === "receipt already used on another order" ? "That receipt is already recorded on another order." : r.inWallet ? `The money is in the school's Doravo wallet, but it does not cover this order (${r.reason}).` : `Could not confirm: ${r.reason}.`);
  return r;
}
async function refundOrder(pool, id, reason, by) {
  const o = await orderById(pool, id);
  if (!o) throw err(404, "Order not found.");
  const er = await pool.request().input("id", sql.Int, id).query(`SELECT TOP 1 id, status, payout_id, contributor_id, net FROM mkt_earnings WHERE order_id = @id`);
  const e = er.recordset?.[0] || null;
  const why = R.canRefund(o, e);
  if (why) throw err(409, why);
  const note = String(reason || "").trim().slice(0, 500);
  if (note.length < 5) throw err(400, "Give the reason for the refund.");
  await pool.request().input("id", sql.Int, id).input("n", sql.NVarChar(500), note).input("by", sql.NVarChar(120), by).input("item", sql.Int, o.item_id)
    .query(`SET XACT_ABORT ON; BEGIN TRAN;
      UPDATE mkt_orders SET status = 'refunded', refund_reason = @n, refunded_by = @by, refunded_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME() WHERE id = @id AND status = 'paid';
      UPDATE mkt_licences SET revoked_at = SYSUTCDATETIME() WHERE order_id = @id AND revoked_at IS NULL;
      UPDATE mkt_earnings SET status = 'reversed' WHERE order_id = @id AND status = 'held' AND payout_id IS NULL;
      UPDATE mkt_items SET sales_count = CASE WHEN sales_count > 0 THEN sales_count - 1 ELSE 0 END WHERE id = @item;
      COMMIT;`);
  if (e) await notice(pool, e.contributor_id, `A sale was refunded to the school (KSh ${Number(e.net)} removed from your balance). Reason: ${note}`);
  await audit(pool, by, "order.refunded", "order", id, note);
}

async function payoutCandidates(pool) {
  const e = await pool.request().query(`SELECT id, contributor_id, net, status, available_at, payout_id FROM mkt_earnings WHERE status = 'held' AND payout_id IS NULL`);
  const ids = [...new Set((e.recordset || []).map((r) => r.contributor_id))];
  const contributors = new Map();
  if (ids.length) {
    const q = pool.request(); ids.forEach((id, i) => q.input(`c${i}`, sql.Int, id));
    const c = await q.query(`SELECT id, display_name, full_name, status, payout_phone, kind, tsc_no FROM mkt_contributors WHERE id IN (${ids.map((_, i) => `@c${i}`).join(", ")})`);
    for (const x of c.recordset || []) contributors.set(x.id, x);
  }
  return { rows: e.recordset || [], contributors };
}
async function payoutPreview(pool, month, settings) {
  const { rows, contributors } = await payoutCandidates(pool);
  const plan = R.payoutPlan(rows, contributors, { month, minPayout: settings.minPayout });
  const name = (id) => { const c = contributors.get(id) || {}; return { name: c.display_name || "", fullName: c.full_name || "", kind: c.kind || "", tscNo: c.tsc_no || "" }; };
  return { month, minPayout: settings.minPayout, pay: plan.pay.map((p) => ({ ...p, ...name(p.contributorId), earningIds: undefined })), carry: plan.carry.map((p) => ({ ...p, ...name(p.contributorId), earningIds: undefined })),
    total: R.money(plan.pay.reduce((s, p) => s + p.amount, 0)) };
}
async function runPayouts(pool, month, by, settings) {
  if (!R.monthEnd(month)) throw err(400, "Choose the month (e.g. 2026-11).");
  const { rows, contributors } = await payoutCandidates(pool);
  const plan = R.payoutPlan(rows, contributors, { month, minPayout: settings.minPayout });
  const created = [];
  for (const p of plan.pay) {
    const q = pool.request().input("c", sql.Int, p.contributorId).input("m", sql.Char(7), month).input("a", sql.Decimal(12, 2), p.amount).input("s", sql.Int, p.sales)
      .input("ph", sql.NVarChar(16), p.phone).input("by", sql.NVarChar(120), by);
    p.earningIds.forEach((id, i) => q.input(`e${i}`, sql.Int, id));
    const r = await q.query(`SET XACT_ABORT ON; BEGIN TRAN;
      DECLARE @pid INT;
      INSERT INTO mkt_payouts (contributor_id, month, amount, sales, phone, status, created_by) VALUES (@c, @m, @a, @s, @ph, 'pending', @by);
      SET @pid = SCOPE_IDENTITY();
      UPDATE mkt_earnings SET payout_id = @pid WHERE status = 'held' AND payout_id IS NULL AND id IN (${p.earningIds.map((_, i) => `@e${i}`).join(", ")});
      IF @@ROWCOUNT <> ${p.earningIds.length} BEGIN ROLLBACK; SELECT CAST(NULL AS INT) AS id; RETURN; END
      COMMIT; SELECT @pid AS id;`);
    const id = r.recordset?.[0]?.id;
    if (id) created.push({ id, contributorId: p.contributorId, amount: p.amount });
  }
  await audit(pool, by, "payouts.run", "payout", null, { month, count: created.length, total: R.money(created.reduce((s, p) => s + p.amount, 0)) });
  return { month, created, carried: plan.carry.length };
}
async function listPayouts(pool, { month, status } = {}) {
  const req = pool.request(); const where = [];
  if (month) { req.input("m", sql.Char(7), month); where.push("p.month = @m"); }
  if (status) { req.input("s", sql.NVarChar(16), status); where.push("p.status = @s"); }
  const r = await req.query(`SELECT TOP 1000 p.*, c.display_name, c.full_name, c.kind, c.tsc_no FROM mkt_payouts p LEFT JOIN mkt_contributors c ON c.id = p.contributor_id
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY p.month DESC, p.id DESC`);
  return (r.recordset || []).map((p) => ({ id: p.id, contributorId: p.contributor_id, name: p.display_name || "", fullName: p.full_name || "", kind: p.kind || "", tscNo: p.tsc_no || "",
    month: p.month, amount: Number(p.amount), sales: p.sales, phone: p.phone || "", status: p.status, receipt: p.receipt || "", note: p.note || "", paidBy: p.paid_by || "", paidAt: iso(p.paid_at), at: iso(p.created_at) }));
}
async function markPayoutPaid(pool, id, receipt, by) {
  const rc = String(receipt || "").trim().toUpperCase();
  if (!RECEIPT_RE.test(rc)) throw err(400, "Enter the M-Pesa receipt code of the payment you sent.");
  const r = await pool.request().input("id", sql.Int, id).input("rc", sql.NVarChar(40), rc).input("by", sql.NVarChar(120), by)
    .query(`SET XACT_ABORT ON; BEGIN TRAN;
      UPDATE mkt_payouts SET status = 'paid', receipt = @rc, paid_by = @by, paid_at = SYSUTCDATETIME() WHERE id = @id AND status = 'pending';
      IF @@ROWCOUNT = 1 BEGIN UPDATE mkt_earnings SET status = 'paid' WHERE payout_id = @id AND status = 'held'; SELECT 1 AS done; END ELSE SELECT 0 AS done;
      COMMIT;`);
  if (r.recordset?.[0]?.done !== 1) throw err(409, "This payout is not pending.");
  const p = (await pool.request().input("id", sql.Int, id).query(`SELECT contributor_id, amount, month FROM mkt_payouts WHERE id = @id`)).recordset?.[0];
  if (p) await notice(pool, p.contributor_id, `Doravo paid you KSh ${Number(p.amount)} for ${p.month} (M-Pesa ${rc}).`);
  await audit(pool, by, "payout.paid", "payout", id, rc);
}
async function cancelPayout(pool, id, note, by) {
  const r = await pool.request().input("id", sql.Int, id).input("n", sql.NVarChar(500), String(note || "").slice(0, 500) || null)
    .query(`SET XACT_ABORT ON; BEGIN TRAN;
      UPDATE mkt_payouts SET status = 'cancelled', note = @n WHERE id = @id AND status = 'pending';
      IF @@ROWCOUNT = 1 BEGIN UPDATE mkt_earnings SET payout_id = NULL WHERE payout_id = @id AND status = 'held'; SELECT 1 AS done; END ELSE SELECT 0 AS done;
      COMMIT;`);
  if (r.recordset?.[0]?.done !== 1) throw err(409, "This payout is not pending.");
  await audit(pool, by, "payout.cancelled", "payout", id, note);
}

async function deskReports(pool, { status } = {}) {
  const req = pool.request(); const where = [];
  if (status) { req.input("s", sql.NVarChar(16), status); where.push("r.status = @s"); }
  const x = await req.query(`SELECT TOP 500 r.*, i.title, i.status AS item_status, c.display_name AS contributor_name FROM mkt_reports r LEFT JOIN mkt_items i ON i.id = r.item_id
    LEFT JOIN mkt_contributors c ON c.id = i.contributor_id ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY CASE WHEN r.status = 'open' THEN 0 ELSE 1 END, r.id DESC`);
  return (x.recordset || []).map((r) => ({ id: r.id, itemId: r.item_id, title: r.title || "", itemStatus: r.item_status || "", contributor: r.contributor_name || "", school: r.school_name || r.tenant || "",
    reporter: r.reporter || "", reason: r.reason, reasonLabel: R.REPORT_REASONS[r.reason] || r.reason, details: r.details || "", status: r.status, resolution: r.resolution_note || "",
    resolvedBy: r.resolved_by || "", resolvedAt: iso(r.resolved_at), at: iso(r.created_at) }));
}
async function resolveReport(pool, id, action, note, by) {
  const r = (await pool.request().input("id", sql.Int, id).query(`SELECT TOP 1 * FROM mkt_reports WHERE id = @id`)).recordset?.[0];
  if (!r) throw err(404, "Report not found.");
  if (r.status !== "open") throw err(409, "This report is already closed.");
  const n = String(note || "").trim().slice(0, 1000);
  if (n.length < 3) throw err(400, "Write a short note on what you decided.");
  if (action === "remove") await setItemRemoved(pool, r.item_id, true, `After a report (${R.REPORT_REASONS[r.reason] || r.reason}): ${n}`, by);
  else if (action !== "dismiss" && action !== "warn") throw err(400, "Unknown action.");
  if (action === "warn") {
    const it = await itemRow(pool, r.item_id);
    if (it) await notice(pool, it.contributor_id, `A school reported "${it.title}" (${R.REPORT_REASONS[r.reason] || r.reason}). Doravo asks you to: ${n}`);
  }
  await pool.request().input("id", sql.Int, id).input("s", sql.NVarChar(16), action === "dismiss" ? "dismissed" : "actioned").input("n", sql.NVarChar(1000), n).input("by", sql.NVarChar(120), by)
    .query(`UPDATE mkt_reports SET status = @s, resolution_note = @n, resolved_by = @by, resolved_at = SYSUTCDATETIME() WHERE id = @id`);
  await audit(pool, by, `report.${action}`, "report", id, n);
}
async function deskRatings(pool, itemId) {
  const r = await pool.request().input("i", sql.Int, itemId).query(`SELECT id, school_name, tenant, user_name, stars, comment, hidden, created_at FROM mkt_ratings WHERE item_id = @i ORDER BY id DESC`);
  return (r.recordset || []).map((x) => ({ id: x.id, school: x.school_name || x.tenant, by: x.user_name || "", stars: x.stars, comment: x.comment || "", hidden: !!x.hidden, at: iso(x.created_at) }));
}
async function hideRating(pool, id, hidden, by) {
  const r = (await pool.request().input("id", sql.Int, id).query(`SELECT TOP 1 item_id FROM mkt_ratings WHERE id = @id`)).recordset?.[0];
  if (!r) throw err(404, "Rating not found.");
  await pool.request().input("id", sql.Int, id).input("h", sql.Bit, hidden ? 1 : 0).input("i", sql.Int, r.item_id)
    .query(`UPDATE mkt_ratings SET hidden = @h WHERE id = @id;
      UPDATE mkt_items SET rating_sum = (SELECT COALESCE(SUM(stars), 0) FROM mkt_ratings WHERE item_id = @i AND hidden = 0), rating_count = (SELECT COUNT(*) FROM mkt_ratings WHERE item_id = @i AND hidden = 0) WHERE id = @i;`);
  await audit(pool, by, hidden ? "rating.hidden" : "rating.shown", "rating", id, null);
}
async function auditLog(pool) {
  const r = await pool.request().query(`SELECT TOP 300 id, actor, action, entity, entity_id, detail, created_at FROM mkt_audit ORDER BY id DESC`);
  return (r.recordset || []).map((a) => ({ id: a.id, actor: a.actor || "", action: a.action, entity: a.entity || "", entityId: a.entity_id, detail: a.detail || "", at: iso(a.created_at) }));
}

module.exports = {
  marketTenant, marketPool, parse, err, iso,
  getSettings, saveSettings, audit, notice,
  contributorView, contributorById, contributorByTeacher, applyTeacher, signupIndependent, loginIndependent, updateProfile, changePassword, notices, readNotices,
  listMyItems, itemRow, latestRevision, revisionById, createItem, getMyItem, saveDraft, submitItem, withdrawItem, deleteItem, pauseItem, earnings,
  reviewQueue, revisionForReview, decideRevision, setItemRemoved, deskItems, listContributors, setContributorStatus,
  browse, itemDetail, licenceFor, startOrder, completePayment, orderById, handleStkCallback, orderStatus, schoolOrders, library, licencedContent, recordDelivery, deliveries,
  rateItem, reportItem, requestPurchase, schoolRequests, closeRequest,
  deskOverview, deskOrders, confirmOrder, refundOrder, payoutPreview, runPayouts, listPayouts, markPayoutPaid, cancelPayout, deskReports, resolveReport, deskRatings, hideRating, auditLog,
  ITEM_STATUS_LABEL, RECEIPT_RE,
};
