/* =========================================================================
   OFFLINE SCHOOL (update 10) — middleware. See utils/offlineSchool.js.

   offlineWrites   mounted once on /api (server.js), before every route:
     • X-Offline-Op: <id> — a change an approved computer saved while offline. If the
       server already saved that change (the first try reached it but the answer was
       lost), answer "already saved" instead of saving it twice. After a successful
       save the id is remembered.
     • While the school is offline-ready, every successful change notes WHICH record
       changed and when (offline_write_log), so a computer coming back online can tell
       whether someone else changed the same record in the meantime (a clash).
     Both writes happen after the route answered, so no route's own queries change.
   requireComputer  for /api/offline-school/computer/*: X-Offline-Computer: <id>.<secret>
========================================================================= */
const { sql } = require("../config/db");
const OS = require("../utils/offlineSchool");

const ENABLED_TTL = 60 * 1000;
const COMPUTER_TTL = 5 * 60 * 1000;
const enabledCache = new Map();  // tenant -> { on, at }
const computerCache = new Map(); // `${tenant}:${id}` -> { hash, name, status, at }

const forgetEnabled = (tenant) => enabledCache.delete(String(tenant || "default"));
const forgetComputer = (tenant, id) => computerCache.delete(`${tenant || "default"}:${id}`);

async function ensure(pool) {
  // lazy require: routes/offlineSchool.js requires this file too
  await require("../routes/offlineSchool").ensureTables(pool);
}

async function schoolEnabled(req) {
  const t = String(req.tenant || "default");
  const hit = enabledCache.get(t);
  if (hit && Date.now() - hit.at < ENABLED_TTL) return hit.on;
  await ensure(req.pool);
  const on = await require("../routes/offlineSchool").isEnabled(req.pool);
  enabledCache.set(t, { on, at: Date.now() });
  return on;
}

/* -> { id, name } when the header names an approved computer of this school, else null */
async function verifyComputer(req) {
  const parsed = OS.parseComputerHeader(req.headers["x-offline-computer"]);
  if (!parsed || !req.pool) return null;
  const ck = `${req.tenant || "default"}:${parsed.id}`;
  let row = computerCache.get(ck);
  if (!row || Date.now() - row.at > COMPUTER_TTL) {
    await ensure(req.pool);
    const r = await req.pool.request().input("id", sql.Int, parsed.id)
      .query(`SELECT TOP 1 id, name, status, secret_hash FROM offline_computers WHERE id = @id`);
    const c = r.recordset?.[0];
    row = { hash: c?.secret_hash || "", name: c?.name || "", status: c?.status || "missing", at: Date.now() };
    computerCache.set(ck, row);
  }
  if (row.status !== "active" || !row.hash || !OS.timingSafeEq(row.hash, OS.hashSecret(parsed.secret))) {
    return { revoked: true, id: parsed.id };
  }
  return { id: parsed.id, name: row.name };
}

async function requireComputer(req, res, next) {
  try {
    const c = await verifyComputer(req);
    if (!c) return res.status(401).json({ code: "NO_COMPUTER_KEY", message: "This computer has no offline key." });
    if (c.revoked) return res.status(410).json({ code: "COMPUTER_REVOKED", message: "The admin cut this computer off. Its offline copy has been deleted." });
    req.offlineComputer = c;
    next();
  } catch (err) {
    console.error("OFFLINE COMPUTER AUTH ERROR:", err);
    res.status(500).json({ message: "Could not check this computer's key." });
  }
}

const OP_ID = /^[A-Za-z0-9_-]{8,64}$/;
const READS = new Set(["GET", "HEAD", "OPTIONS"]);

function offlineWrites(req, res, next) {
  if (READS.has(req.method) || !req.pool) return next();
  const path = String(req.originalUrl || req.url || "");
  if (/^\/api\/(offline-school|auth)(\/|\?|$)/.test(path)) return next();
  const opId = String(req.headers["x-offline-op"] || "");
  const hasOp = OP_ID.test(opId);

  const afterSave = () => {
    res.removeListener("finish", afterSave);
    if (res.statusCode < 200 || res.statusCode >= 300) return;
    (async () => {
      if (hasOp) {
        await ensure(req.pool);
        await req.pool.request().input("op", sql.NVarChar(64), opId).input("st", sql.Int, res.statusCode)
          .query(`IF NOT EXISTS (SELECT 1 FROM offline_applied_ops WHERE op_id = @op) INSERT INTO offline_applied_ops (op_id, status) VALUES (@op, @st)`);
      }
      const key = OS.writeKey(req.method, path, req.body);
      if (!key || !(await schoolEnabled(req))) return;
      const comp = req.headers["x-offline-computer"] ? await verifyComputer(req) : null;
      await req.pool.request()
        .input("k", sql.NVarChar(300), key)
        .input("cid", sql.Int, comp && !comp.revoked ? comp.id : null)
        .input("uid", sql.Int, Number.isInteger(Number(req.user?.id)) ? Number(req.user.id) : null)
        .input("uname", sql.NVarChar(150), String(req.user?.name || req.user?.username || "").slice(0, 150) || null)
        .query(`INSERT INTO offline_write_log (path_key, computer_id, user_id, user_name) VALUES (@k, @cid, @uid, @uname)`);
    })().catch((err) => console.error("OFFLINE WRITE LOG ERROR:", err.message));
  };

  if (!hasOp) { res.on("finish", afterSave); return next(); }
  (async () => {
    await ensure(req.pool);
    const r = await req.pool.request().input("op", sql.NVarChar(64), opId)
      .query(`SELECT TOP 1 op_id FROM offline_applied_ops WHERE op_id = @op`);
    if (r.recordset?.length) return res.status(200).json({ duplicate: true, message: "This change was already saved." });
    res.on("finish", afterSave);
    next();
  })().catch((err) => {
    console.error("OFFLINE OP CHECK ERROR:", err.message);
    res.on("finish", afterSave);
    next();
  });
}

module.exports = { offlineWrites, requireComputer, verifyComputer, forgetEnabled, forgetComputer, schoolEnabled };
