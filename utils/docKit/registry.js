/* =========================================================================
   DOCUMENT REGISTRY: real verification for printed documents (update 16)

   Every official PDF (report cards, transcripts, exam reports, receipts,
   certificates, gate passes...) can be registered here when it is produced.
   The registry stores what the online check shows and a SHA-256 hash of
   what the document says. The printed QR code links to
   /verify/doc/:school/:code, so anyone holding a printout can confirm it is
   genuine and that its key figures match. This replaces the old report-card
   "verification", a checksum computed in the browser.

   Table `issued_documents` (schema step: migrations/2026-12-01_issued_documents.sql,
   also created on first use by ensureTable).

   - Codes: 12 characters from an alphabet without look-alikes (0/O, 1/I/L),
     shown XXXX-XXXX-XXXX, 60 bits of randomness, unique.
   - Idempotent: producing the same document again (same type, same subject,
     same content hash) returns the same number and code, so re-downloading a
     report card does not create new codes. A changed document gets a new code
     and the old one keeps answering with its own (older) facts.
   - The public facts are chosen by the caller and must be safe to show: a
     masked holder name ("Jane A."), the title and a few summary lines. Never
     an admission number, a phone number or a balance.
   - Revoking keeps the row; the check then answers "revoked".
========================================================================= */
const crypto = require("crypto");
const { documentNumber, fingerprint, ALPHABET } = require("./security");

const CODE_RE = /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/;
const TYPES = {
  "report-card": "RC", "result-slip": "RS", transcript: "TR", "exam-report": "ER", "progress-report": "PR",
  receipt: "FR", invoice: "IN", statement: "FS", "fee-structure": "FT", certificate: "CT", "gate-pass": "GP",
  "leave-out": "LO", "attendance-report": "AR", "id-card": "ID", timetable: "TT", list: "LS", document: "DC",
  analysis: "AN", practicum: "TP", "teacher-report": "TS",
};

function newCode(rand = (n) => crypto.randomBytes(n)) {
  const out = [];
  while (out.length < 12) for (const b of rand(16)) { if (b < 248 && out.length < 12) out.push(ALPHABET[b % 31]); }
  const s = out.join("");
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}
function normaliseCode(raw) {
  if (typeof raw !== "string" || raw.length > 40) return null;
  const c = raw.toUpperCase().replace(/[\s-]/g, "");
  if (c.length !== 12) return null;
  const f = `${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8, 12)}`;
  return CODE_RE.test(f) ? f : null;
}
/* Pure. Stable JSON (sorted keys) so the same content always hashes the same. */
function canonical(v) {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null";
  return JSON.stringify(v);
}
const contentHash = (content) => crypto.createHash("sha256").update(canonical(content)).digest("hex");
/* "Jane Achieng Otieno" -> "Jane A." */
function maskName(name) {
  const p = String(name || "").replace(/[<>]/g, "").trim().split(/\s+/).filter(Boolean);
  if (!p.length) return null;
  return p.length === 1 ? p[0] : `${p[0]} ${p[1].charAt(0).toUpperCase()}.`;
}
const clip = (s, n) => (s === null || s === undefined ? null : String(s).slice(0, n));
function cleanLines(lines) {
  return (Array.isArray(lines) ? lines : []).slice(0, 12)
    .filter((l) => Array.isArray(l) && l.length >= 2 && l[1] !== null && l[1] !== undefined && l[1] !== "")
    .map(([k, v]) => [clip(k, 40), clip(v, 120)]);
}

/* ------------------------------------------------------------- storage */
const ensured = new WeakSet();
async function ensureTable(pool) {
  if (ensured.has(pool)) return;
  await pool.request().query(`
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='issued_documents' AND xtype='U')
    BEGIN
      CREATE TABLE issued_documents (
        id INT IDENTITY(1,1) PRIMARY KEY,
        doc_no NVARCHAR(40) NOT NULL,
        code CHAR(14) NOT NULL,
        doc_type NVARCHAR(40) NOT NULL,
        ref_key NVARCHAR(160) NOT NULL,
        title NVARCHAR(200) NOT NULL,
        holder NVARCHAR(120) NULL,
        facts NVARCHAR(MAX) NULL,
        content_hash CHAR(64) NOT NULL,
        issued_by INT NULL,
        issued_at DATETIME2 NOT NULL CONSTRAINT DF_issued_documents_at DEFAULT SYSUTCDATETIME(),
        revoked_at DATETIME2 NULL,
        revoke_reason NVARCHAR(300) NULL
      );
      CREATE UNIQUE INDEX UX_issued_documents_code ON issued_documents(code);
      CREATE INDEX IX_issued_documents_ref ON issued_documents(doc_type, ref_key, content_hash);
    END`);
  ensured.add(pool);
}

function sqlRepo(pool) {
  const sql = require("mssql");
  return {
    async findActive(type, ref, hash) {
      await ensureTable(pool);
      const r = await pool.request().input("t", sql.NVarChar(40), type).input("r", sql.NVarChar(160), ref).input("h", sql.Char(64), hash)
        .query(`SELECT TOP 1 * FROM issued_documents WHERE doc_type=@t AND ref_key=@r AND content_hash=@h AND revoked_at IS NULL ORDER BY id DESC`);
      return r.recordset[0] || null;
    },
    async insert(row) {
      await ensureTable(pool);
      const r = await pool.request()
        .input("no", sql.NVarChar(40), row.doc_no).input("c", sql.Char(14), row.code).input("t", sql.NVarChar(40), row.doc_type)
        .input("r", sql.NVarChar(160), row.ref_key).input("ti", sql.NVarChar(200), row.title).input("ho", sql.NVarChar(120), row.holder)
        .input("f", sql.NVarChar(sql.MAX), row.facts).input("h", sql.Char(64), row.content_hash).input("by", sql.Int, row.issued_by)
        .query(`INSERT INTO issued_documents (doc_no, code, doc_type, ref_key, title, holder, facts, content_hash, issued_by)
                OUTPUT INSERTED.id, INSERTED.issued_at VALUES (@no, @c, @t, @r, @ti, @ho, @f, @h, @by)`);
      return r.recordset[0];
    },
    async setDocNo(id, docNo) {
      await pool.request().input("id", sql.Int, id).input("no", sql.NVarChar(40), docNo).query(`UPDATE issued_documents SET doc_no=@no WHERE id=@id`);
    },
    async byCode(code) {
      await ensureTable(pool);
      const r = await pool.request().input("c", sql.Char(14), code).query(`SELECT TOP 1 * FROM issued_documents WHERE code=@c`);
      return r.recordset[0] || null;
    },
    async list({ type = null, q = null, limit = 50, offset = 0 } = {}) {
      await ensureTable(pool);
      const r = pool.request().input("lim", sql.Int, limit).input("off", sql.Int, offset);
      const where = [];
      if (type) { r.input("t", sql.NVarChar(40), type); where.push("doc_type = @t"); }
      if (q) { r.input("q", sql.NVarChar(80), `%${q}%`); where.push("(doc_no LIKE @q OR code LIKE @q OR title LIKE @q OR holder LIKE @q)"); }
      const res = await r.query(`SELECT * FROM issued_documents ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC OFFSET @off ROWS FETCH NEXT @lim ROWS ONLY`);
      return res.recordset;
    },
    async revoke(code, reason) {
      await ensureTable(pool);
      const r = await pool.request().input("c", sql.Char(14), code).input("why", sql.NVarChar(300), reason)
        .query(`UPDATE issued_documents SET revoked_at=SYSUTCDATETIME(), revoke_reason=@why WHERE code=@c AND revoked_at IS NULL; SELECT @@ROWCOUNT AS n`);
      return (r.recordset[0] || {}).n > 0;
    },
    /* Update 19: revoke every active entry for one record (e.g. an LMS certificate revoked in the LMS). */
    async revokeByRef(type, ref, reason) {
      await ensureTable(pool);
      const r = await pool.request().input("t", sql.NVarChar(40), type).input("r", sql.NVarChar(160), ref).input("why", sql.NVarChar(300), reason)
        .query(`UPDATE issued_documents SET revoked_at=SYSUTCDATETIME(), revoke_reason=@why WHERE doc_type=@t AND ref_key=@r AND revoked_at IS NULL; SELECT @@ROWCOUNT AS n`);
      return (r.recordset[0] || {}).n || 0;
    },
  };
}

/* In-memory repo (tests, and a safe fallback when the database is unavailable). */
function memoryRepo() {
  const rows = [];
  return {
    rows,
    async findActive(t, r, h) { return [...rows].reverse().find((x) => x.doc_type === t && x.ref_key === r && x.content_hash === h && !x.revoked_at) || null; },
    async insert(row) { const id = rows.length + 1; const issued_at = new Date(); rows.push({ ...row, id, issued_at, revoked_at: null }); return { id, issued_at }; },
    async setDocNo(id, no) { const x = rows.find((r) => r.id === id); if (x) x.doc_no = no; },
    async byCode(c) { return rows.find((x) => x.code === c) || null; },
    async list({ type = null, q = null, limit = 50, offset = 0 } = {}) {
      const ql = q ? String(q).toLowerCase() : null;
      return [...rows].reverse().filter((x) => (!type || x.doc_type === type) && (!ql || [x.doc_no, x.code, x.title, x.holder].some((v) => String(v || "").toLowerCase().includes(ql)))).slice(offset, offset + limit);
    },
    async revoke(c, why) { const x = rows.find((r) => r.code === c && !r.revoked_at); if (!x) return false; x.revoked_at = new Date(); x.revoke_reason = why; return true; },
    async revokeByRef(t, r, why) { let n = 0; rows.forEach((x) => { if (x.doc_type === t && x.ref_key === r && !x.revoked_at) { x.revoked_at = new Date(); x.revoke_reason = why; n += 1; } }); return n; },
  };
}

/* ------------------------------------------------------------- service */
/* Issues (or re-uses) a registry entry.
   spec: { type, ref, title, holderName?, lines?: [[label, value]], content, issuedBy? }
   `content` is everything the document says that matters (it is hashed, not stored).
   Returns { docNo, code, hash, fingerprint, issuedAt, reused }. */
async function issue(repo, spec, { rand, year = new Date().getFullYear() } = {}) {
  const type = TYPES[spec.type] ? spec.type : "document";
  const ref = clip(String(spec.ref ?? ""), 160) || "-";
  const hash = contentHash(spec.content ?? null);
  const found = await repo.findActive(type, ref, hash);
  if (found) return { docNo: found.doc_no, code: String(found.code).trim(), hash, fingerprint: fingerprint(hash), issuedAt: found.issued_at, reused: true };
  const facts = JSON.stringify({ lines: cleanLines(spec.lines) });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const code = newCode(rand);
    try {
      const ins = await repo.insert({ doc_no: code, code, doc_type: type, ref_key: ref, title: clip(spec.title || "Document", 200), holder: maskName(spec.holderName), facts, content_hash: hash, issued_by: spec.issuedBy ?? null });
      const docNo = documentNumber(TYPES[type], year, ins.id);
      await repo.setDocNo(ins.id, docNo);
      return { docNo, code, hash, fingerprint: fingerprint(hash), issuedAt: ins.issued_at, reused: false };
    } catch (err) {
      if (!/duplicate|unique|UX_issued_documents_code/i.test(String(err && err.message)) || attempt === 3) throw err;
    }
  }
  throw new Error("could not allocate a verification code");
}

/* Public answer for a code: only what is safe to show. */
async function lookup(repo, rawCode) {
  const code = normaliseCode(rawCode);
  if (!code) return null;
  const row = await repo.byCode(code);
  if (!row) return null;
  let facts = {};
  try { facts = JSON.parse(row.facts || "{}"); } catch { facts = {}; }
  return {
    docNo: row.doc_no, type: row.doc_type, title: row.title, holder: row.holder || null, issuedAt: row.issued_at,
    lines: cleanLines(facts.lines), fingerprint: fingerprint(row.content_hash), status: row.revoked_at ? "revoked" : "valid",
  };
}

/* Where the printed QR code points: DOC_VERIFY_URL / PUBLIC_APP_URL / FRONTEND_URL (first non-localhost)
   + /verify/doc/:school/:code, else the API's own HTML page. */
/* An address pasted into a hosting dashboard can carry invisible characters (zero-width space,
   no-break space, smart quotes, a stray line break) that String.trim() keeps. Such a character in
   the verify URL crashed every download ("Invalid character in header content X-Doc-Url") and
   would also have broken the QR code, so the base is reduced to plain visible ASCII and must parse. */
function cleanBase(v) {
  const raw = String(v || "").replace(/[^\x21-\x7E]/g, "").replace(/^["'<]+|["'>]+$/g, "");
  if (!/^https?:\/\//i.test(raw)) return "";
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, "");
  } catch (_) {
    return "";
  }
}

function verifyUrlFor(req, tenant, code) {
  const pick = (v) => String(v || "").split(",").map(cleanBase).filter(Boolean);
  const list = [...pick(process.env.DOC_VERIFY_URL), ...pick(process.env.PUBLIC_APP_URL), ...pick(process.env.FRONTEND_URL)];
  const base = list.find((x) => !/localhost|127\.0\.0\.1/.test(x)) || list[0];
  const t = encodeURIComponent(tenant || "default"), c = encodeURIComponent(code);
  if (base) return `${base}/verify/doc/${t}/${c}`;
  const host = req && req.get ? String(req.get("host") || "").replace(/[^\x21-\x7E]/g, "") : null;
  return host ? `${req.protocol || "https"}://${host}/api/doc-verify/${t}/${c}/page` : `/verify/doc/${t}/${c}`;
}

/* Convenience for route handlers: issue with the request's pool and tenant and return
   everything a PDF builder needs ({ docNo, code, url, fingerprint }). Never throws: if the
   registry is unavailable the document is still produced, just without a QR code. */
async function issueForRequest(req, spec, { repo } = {}) {
  try {
    const r = await issue(repo || (req && req.docKit && req.docKit.repo) || sqlRepo(req.pool), { issuedBy: req.user && Number.isInteger(req.user.id) ? req.user.id : null, ...spec });
    return { ...r, url: verifyUrlFor(req, req.tenant || "default", r.code) };
  } catch (err) {
    console.error("[docKit] registry unavailable, document produced without verification:", err.message);
    return null;
  }
}

/* Whether a server-drawn PDF is copy/edit-protected: DOC_PROTECT=0 turns it off. `req.docKit` is set only
   by tests (never from the client), so route tests can read the text without touching shared env vars. */
function protectFor(req) {
  if (req && req.docKit && typeof req.docKit.protect === "boolean") return req.docKit.protect;
  return process.env.DOC_PROTECT !== "0";
}

/* Sets the document number / code / verify-address response headers. A header can only hold
   visible ASCII; anything else is percent-encoded, and a value that still cannot be sent is
   left out. Never throws: the PDF is always delivered. */
const HEADER_OK = /^[\x20-\x7E]*$/;
function headerSafe(v) {
  if (v === null || v === undefined) return null;
  let t = String(v);
  if (!HEADER_OK.test(t)) { try { t = encodeURI(t.replace(/[\u0000-\u001f\u007f]/g, "")); } catch (_) { t = t.replace(/[^\x20-\x7E]/g, ""); } }
  return HEADER_OK.test(t) && t ? t : null;
}
function setDocHeaders(res, sec) {
  if (!res || !sec || !sec.docNo) return;
  for (const [name, value] of [["X-Doc-No", sec.docNo], ["X-Doc-Code", sec.code], ["X-Doc-Url", sec.url]]) {
    const v = headerSafe(value);
    if (!v) continue;
    try { res.setHeader(name, v); } catch (err) { console.error(`[docKit] header ${name} skipped:`, err.message); }
  }
}

module.exports = { cleanBase, headerSafe, setDocHeaders, protectFor, TYPES, CODE_RE, newCode, normaliseCode, canonical, contentHash, maskName, ensureTable, sqlRepo, memoryRepo, issue, lookup, verifyUrlFor, issueForRequest };
