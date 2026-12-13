/**
 * FEE STRUCTURES — build a fee structure (vote heads x terms) for some classes, publish it, give it to
 * parents and students, and bill a term from it.
 *
 *   createFeeStructureService({ repo, tenant, feesService, senders, buildPdf, school, now })
 *
 *   repo        services/feeStructures/repo.js (or the memory repo in the tests)
 *   feesService services/studentFees/service.js — addCharges() for "Bill this term"
 *   senders     { inApp(studentIds, notice), sms({to,message}), whatsapp({to,message}),
 *                 email({to,subject,message,attachments}), available() -> {sms, whatsapp, email} }
 *               each send returns { ok, skipped?, reason? } and never throws past the worker
 *   buildPdf    (structure) => Promise<Buffer>   (the route supplies the letterhead + payment details)
 *   school      () => Promise<{ name }>
 *
 * Reaching parents and students (send):
 *   app       in-app notice to every student in the structure (bell + Notifications), linking to
 *             their Fees page, where the structure is shown and can be downloaded
 *   sms       parents' phones from admission (guardian 1 and 2) and / or the student's own phone
 *   whatsapp  the same numbers, via the school's WhatsApp sender (Twilio)
 *   email     guardian 1's email and / or the student's email, with the PDF attached
 * Every text carries the short public link (/f/<school>/<code>) that opens the structure with no
 * login. A parent with two children in the structure gets ONE message (addresses are de-duplicated).
 */
const crypto = require("crypto");

const httpError = (status, message) => Object.assign(new Error(message), { status });
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const RESIDENCE = { all: "All students", boarder: "Boarders only", day: "Day scholars only" };
const DEFAULT_TERMS = ["Term 1", "Term 2", "Term 3"];
const MAX_ITEMS = 60;
const MAX_TERMS = 6;
const MAX_PER_CHANNEL = 3000;
const DEFAULT_MESSAGE = "{school}: {structure} fee structure {year}, total {total}. View or download: {link}";
const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"; // no 0/o/1/l/i: read aloud and typed from SMS

const str = (v, max) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
const fmtKes = (n) => `KES ${Number(n || 0).toLocaleString("en-KE", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

function newShareCode() {
  const bytes = crypto.randomBytes(10);
  let out = "";
  for (let i = 0; i < 10; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

/** Validate and tidy what the editor sent. Throws 400 with a plain sentence on the first problem. */
function normalizeInput(input = {}) {
  const name = str(input.name, 120);
  if (!name) throw httpError(400, "Give the fee structure a name, e.g. Form 1 Boarding.");
  const academic_year = str(input.academic_year, 20);
  if (!academic_year) throw httpError(400, "Enter the academic year, e.g. 2027.");

  const classes = [...new Set((Array.isArray(input.classes) ? input.classes : []).map((c) => str(c, 100)).filter(Boolean))];
  if (!classes.length) throw httpError(400, "Pick at least one class the structure is for.");

  const residence = RESIDENCE[input.residence] ? input.residence : "all";

  const terms = [...new Set((Array.isArray(input.terms) && input.terms.length ? input.terms : DEFAULT_TERMS).map((t) => str(t, 40)).filter(Boolean))];
  if (!terms.length) throw httpError(400, "Add at least one term.");
  if (terms.length > MAX_TERMS) throw httpError(400, `Up to ${MAX_TERMS} terms.`);

  const rawItems = Array.isArray(input.items) ? input.items : [];
  const items = [];
  for (const it of rawItems) {
    const vote_head = str(it && it.vote_head, 60);
    const amounts = {};
    let any = false;
    for (const t of terms) {
      const raw = it && it.amounts ? it.amounts[t] : undefined;
      if (raw === undefined || raw === null || raw === "") { amounts[t] = 0; continue; }
      const n = Number(String(raw).replace(/,/g, ""));
      if (!Number.isFinite(n) || n < 0) throw httpError(400, `"${vote_head || "A vote head"}" has an amount that is not a number of shillings for ${t}.`);
      if (n > 10000000) throw httpError(400, `"${vote_head || "A vote head"}" ${t}: that amount is too large.`);
      amounts[t] = round2(n);
      if (n > 0) any = true;
    }
    if (!vote_head && !any) continue; // an empty row the editor left behind
    if (!vote_head) throw httpError(400, "Every row needs a vote head name, e.g. Tuition.");
    items.push({ vote_head, amounts });
  }
  if (!items.length) throw httpError(400, "Add at least one vote head with an amount.");
  if (items.length > MAX_ITEMS) throw httpError(400, `Up to ${MAX_ITEMS} vote heads.`);
  if (!items.some((i) => terms.some((t) => i.amounts[t] > 0))) throw httpError(400, "Enter an amount for at least one vote head.");

  const due_dates = {};
  const rawDue = input.due_dates && typeof input.due_dates === "object" ? input.due_dates : {};
  for (const t of terms) {
    const d = rawDue[t];
    if (!d) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d))) throw httpError(400, `The due date for ${t} is not a date.`);
    due_dates[t] = String(d);
  }

  return { name, academic_year, classes, residence, terms, items, due_dates, notes: String(input.notes || "").trim().slice(0, 2000) };
}

/** Per-term totals, per-row totals and the year's total. */
function totalsOf(s) {
  const terms = s.terms || [];
  const byTerm = {};
  terms.forEach((t) => { byTerm[t] = 0; });
  const rows = (s.items || []).map((it) => {
    let total = 0;
    terms.forEach((t) => { const v = Number((it.amounts || {})[t]) || 0; byTerm[t] += v; total += v; });
    return round2(total);
  });
  terms.forEach((t) => { byTerm[t] = round2(byTerm[t]); });
  return { byTerm, rows, year: round2(rows.reduce((a, b) => a + b, 0)) };
}

/** Plain JSON for the screens (never the audience). */
function publicStructure(s) {
  if (!s) return null;
  const totals = totalsOf(s);
  return {
    id: s.id, name: s.name, academic_year: s.academic_year, classes: s.classes, residence: s.residence,
    residence_label: RESIDENCE[s.residence] || RESIDENCE.all, terms: s.terms, items: s.items, due_dates: s.due_dates || {},
    notes: s.notes || "", status: s.status, totals, published_at: s.published_at, last_sent_at: s.last_sent_at,
    billed: s.billed || {}, share_code: s.share_code || null,
    created_by: s.created_by, created_at: s.created_at, updated_by: s.updated_by, updated_at: s.updated_at,
  };
}

const residenceOk = (structureResidence, studentResidence) =>
  structureResidence === "all" || String(studentResidence || "").toLowerCase() === structureResidence;

function renderMessage(template, vars) {
  return String(template).replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
}

/** "0712 345678" / "+254712345678" -> "254712345678"; null when not a Kenyan mobile. */
function kePhone(raw) {
  if (!raw) return null;
  let d = String(raw).replace(/[^\d]/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("254")) d = d.slice(3);
  else if (d.startsWith("0")) d = d.slice(1);
  return /^(7|1)\d{8}$/.test(d) ? `254${d}` : null;
}
const emailOk = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(v || "").trim());

function createFeeStructureService({ repo, tenant = "default", feesService, senders = {}, buildPdf, school = async () => ({}), now = () => new Date() }) {
  async function mustGet(id) {
    const s = await repo.get(id);
    if (!s) throw httpError(404, "Fee structure not found.");
    return s;
  }

  async function audienceRows(s) {
    const rows = await repo.audience({ classes: s.classes });
    return rows.filter((r) => residenceOk(s.residence, r.residence));
  }

  /** Who a send would reach, per channel, and which channels the school has set up. */
  async function audienceSummary(id) {
    const s = await mustGet(id);
    const all = await repo.audience({ classes: s.classes });
    const rows = all.filter((r) => residenceOk(s.residence, r.residence));
    const parentPhones = new Set(), studentPhones = new Set(), parentEmails = new Set(), studentEmails = new Set();
    let noParentContact = 0;
    for (const r of rows) {
      const g = [kePhone(r.guardian1_phone), kePhone(r.guardian2_phone), kePhone(r.guardian3_phone)].filter(Boolean);
      g.forEach((p) => parentPhones.add(p));
      if (emailOk(r.guardian1_email)) parentEmails.add(String(r.guardian1_email).trim().toLowerCase());
      if (!g.length && !emailOk(r.guardian1_email)) noParentContact += 1;
      const sp = kePhone(r.phone);
      if (sp) studentPhones.add(sp);
      if (emailOk(r.email)) studentEmails.add(String(r.email).trim().toLowerCase());
    }
    const unknownResidence = s.residence === "all" ? 0 : all.filter((r) => !r.residence).length;
    const available = senders.available ? await senders.available() : { sms: false, whatsapp: false, email: false };
    let schoolName = "";
    try { schoolName = ((await school()) || {}).name || ""; } catch { /* the message falls back to "School" */ }
    return {
      schoolName,
      students: rows.length,
      parentPhones: parentPhones.size,
      parentEmails: parentEmails.size,
      studentPhones: studentPhones.size,
      studentEmails: studentEmails.size,
      noParentContact,
      unknownResidence,
      available,
    };
  }

  /** One row per student with the contacts on file — for a contact list (CSV) the school can use elsewhere. */
  async function recipients(id) {
    const s = await mustGet(id);
    const rows = await audienceRows(s);
    const fmt = (p) => { const k = kePhone(p); return k ? `+${k}` : ""; };
    return rows.map((r) => ({
      student: r.name, admissionNo: r.admissionNo || "", studentClass: r.studentClass || "", residence: r.residence || "",
      guardian: r.guardian1_name || "", guardianPhone: fmt(r.guardian1_phone), guardian2Phone: fmt(r.guardian2_phone), guardian3Phone: fmt(r.guardian3_phone),
      guardianEmail: emailOk(r.guardian1_email) ? String(r.guardian1_email).trim() : "",
      studentPhone: fmt(r.phone), studentEmail: emailOk(r.email) ? String(r.email).trim() : "",
    }));
  }

  async function list() {
    return (await repo.list()).map(publicStructure);
  }

  async function get(id) {
    return publicStructure(await mustGet(id));
  }

  async function create(input, by) {
    const clean = normalizeInput(input);
    const id = await repo.insert(clean, by);
    await repo.audit(by, "fee_structure_created", { id, name: clean.name, academic_year: clean.academic_year });
    return get(id);
  }

  async function update(id, input, by) {
    const s = await mustGet(id);
    const clean = normalizeInput(input);
    await repo.update(id, clean, by);
    await repo.audit(by, "fee_structure_updated", { id, name: clean.name, was_published: s.status === "published" });
    return get(id);
  }

  async function duplicate(id, { name, academic_year } = {}, by) {
    const s = await mustGet(id);
    const copy = normalizeInput({ ...s, name: name || `${s.name} (copy)`, academic_year: academic_year || s.academic_year, due_dates: academic_year && academic_year !== s.academic_year ? {} : s.due_dates });
    const newId = await repo.insert(copy, by);
    await repo.audit(by, "fee_structure_copied", { from: id, id: newId });
    return get(newId);
  }

  async function remove(id, by) {
    const s = await mustGet(id);
    await repo.remove(id);
    await repo.audit(by, "fee_structure_deleted", { id, name: s.name, academic_year: s.academic_year, status: s.status });
    return { deleted: true };
  }

  async function publish(id, by) {
    const s = await mustGet(id);
    normalizeInput(s); // a structure saved before a rule changed must still be complete
    if (!s.share_code) await repo.setShareCode(id, newShareCode());
    await repo.setStatus(id, "published", by);
    await repo.audit(by, "fee_structure_published", { id, name: s.name });
    return get(id);
  }

  async function unpublish(id, by) {
    const s = await mustGet(id);
    await repo.setStatus(id, "draft", by);
    await repo.audit(by, "fee_structure_unpublished", { id, name: s.name });
    return get(id);
  }

  /** A fresh public link: the old one stops working at once. */
  async function newLink(id, by) {
    const s = await mustGet(id);
    await repo.setShareCode(id, newShareCode());
    await repo.audit(by, "fee_structure_link_renewed", { id, name: s.name });
    return get(id);
  }

  const linkFor = (s, baseUrl) => (s.share_code && baseUrl ? `${baseUrl}/f/${encodeURIComponent(tenant)}/${s.share_code}` : "");

  /**
   * Send the structure. opts: { channels: ["app","sms","whatsapp","email"], toParents, toStudents,
   * message, baseUrl }. Returns a summary per channel and one row per message for the screen / CSV.
   */
  async function send(id, opts = {}, by) {
    let s = await mustGet(id);
    if (s.status !== "published") throw httpError(409, "Publish the fee structure first, then send it.");
    if (!s.share_code) { await repo.setShareCode(id, newShareCode()); s = await mustGet(id); }
    const channels = [...new Set((Array.isArray(opts.channels) ? opts.channels : []).map(String))].filter((c) => ["app", "sms", "whatsapp", "email"].includes(c));
    if (!channels.length) throw httpError(400, "Choose at least one way to send it.");
    const toParents = opts.toParents !== false;
    const toStudents = !!opts.toStudents;
    if (channels.some((c) => c !== "app") && !toParents && !toStudents) throw httpError(400, "Choose parents, students or both.");
    const baseUrl = String(opts.baseUrl || "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\/[^\s/]+/i.test(baseUrl)) throw httpError(400, "The site address for the link is missing.");

    const rows = await audienceRows(s);
    if (!rows.length) throw httpError(404, "No current students match this fee structure's classes.");

    const link = linkFor(s, baseUrl);
    const totals = totalsOf(s);
    const sch = (await school()) || {};
    const schoolName = sch.name || "School";
    const firstTerm = s.terms[0];
    const vars = {
      school: schoolName, structure: s.name, year: s.academic_year, link, total: fmtKes(totals.year),
      term: firstTerm, term_total: fmtKes(totals.byTerm[firstTerm] || 0),
    };
    let template = String(opts.message || "").trim().slice(0, 600) || DEFAULT_MESSAGE;
    if (!/\{link\}/.test(template)) template += " {link}";
    const text = renderMessage(template, vars);

    const summary = {};
    channels.forEach((c) => { summary[c] = { sent: 0, failed: 0, skipped: 0 }; });
    const results = [];

    // In-app: one notice per student (their Fees page shows the structure and the download).
    if (channels.includes("app")) {
      try {
        await senders.inApp(rows.map((r) => r.id), {
          title: `Fee structure ${s.academic_year}`,
          message: `${s.name}: total for the year ${fmtKes(totals.year)}. Open your Fees page to view or download it.`,
          link: "/student/fees",
        });
        summary.app.sent = rows.length;
        results.push({ channel: "app", to: `${rows.length} students`, kind: "student", students: "", status: "sent", error: null });
      } catch (e) {
        summary.app.failed = rows.length;
        results.push({ channel: "app", to: `${rows.length} students`, kind: "student", students: "", status: "failed", error: e.message });
      }
    }

    // Addresses, de-duplicated per channel (siblings share a parent).
    const phoneTargets = new Map(); // phone -> { kind, names:Set }
    const emailTargets = new Map();
    const add = (map, key, kind, name) => {
      if (!key) return;
      const cur = map.get(key) || { kind, names: new Set() };
      if (kind === "parent") cur.kind = "parent";
      cur.names.add(name);
      map.set(key, cur);
    };
    for (const r of rows) {
      if (toParents) {
        add(phoneTargets, kePhone(r.guardian1_phone), "parent", r.name);
        add(phoneTargets, kePhone(r.guardian2_phone), "parent", r.name);
        add(phoneTargets, kePhone(r.guardian3_phone), "parent", r.name);
        if (emailOk(r.guardian1_email)) add(emailTargets, String(r.guardian1_email).trim().toLowerCase(), "parent", r.name);
      }
      if (toStudents) {
        add(phoneTargets, kePhone(r.phone), "student", r.name);
        if (emailOk(r.email)) add(emailTargets, String(r.email).trim().toLowerCase(), "student", r.name);
      }
    }
    for (const c of ["sms", "whatsapp"]) {
      if (channels.includes(c) && phoneTargets.size > MAX_PER_CHANNEL) throw httpError(400, `That is ${phoneTargets.size} phone numbers. Send class by class (up to ${MAX_PER_CHANNEL} at a time).`);
    }
    if (channels.includes("email") && emailTargets.size > MAX_PER_CHANNEL) throw httpError(400, `That is ${emailTargets.size} email addresses. Send class by class (up to ${MAX_PER_CHANNEL} at a time).`);

    let attachment = null;
    if (channels.includes("email") && emailTargets.size && buildPdf) {
      try {
        attachment = { filename: `Fee-structure-${slug(s.name)}-${slug(s.academic_year)}.pdf`, content: await buildPdf(s), contentType: "application/pdf" };
      } catch (e) {
        console.error("[fee-structures] PDF for email:", e.message);
      }
    }

    const jobs = [];
    for (const c of ["sms", "whatsapp"]) {
      if (!channels.includes(c)) continue;
      for (const [phone, t] of phoneTargets) jobs.push({ channel: c, to: `+${phone}`, kind: t.kind, names: [...t.names] });
    }
    if (channels.includes("email")) {
      for (const [email, t] of emailTargets) jobs.push({ channel: "email", to: email, kind: t.kind, names: [...t.names] });
    }

    const subject = `${schoolName}: ${s.name} fee structure ${s.academic_year}`;
    const emailBody = `${text}\n\nThe fee structure is attached as a PDF.${link ? `\nYou can also open it here: ${link}` : ""}\n\n${schoolName}`;

    let next = 0;
    const worker = async () => {
      while (next < jobs.length) {
        const j = jobs[next++];
        let out;
        try {
          if (j.channel === "email") out = await senders.email({ to: j.to, subject, message: emailBody, attachments: attachment ? [attachment] : undefined });
          else out = await senders[j.channel]({ to: j.to, message: text });
        } catch (e) {
          out = { ok: false, reason: e.message };
        }
        const status = out && out.ok ? "sent" : out && out.skipped ? "skipped" : "failed";
        summary[j.channel][status] += 1;
        results.push({ channel: j.channel, to: j.to, kind: j.kind, students: j.names.join(", "), status, error: status === "sent" ? null : (out && out.reason) || "Failed" });
      }
    };
    await Promise.all(Array.from({ length: Math.min(5, jobs.length) }, worker));

    await repo.markSent(id);
    await repo.audit(by, "fee_structure_sent", { id, name: s.name, channels, toParents, toStudents, students: rows.length, summary });
    return { students: rows.length, channels, summary, link, message: text, results };
  }

  /**
   * Bill one term to every student in the structure, through the normal Billing (so it appears in
   * Billing history and can be removed there). Refuses a second time for the same term unless
   * `again` is set.
   */
  async function billTerm(id, { term, due_date, notifyStudents = true, again = false } = {}, by) {
    const s = await mustGet(id);
    if (s.status !== "published") throw httpError(409, "Publish the fee structure before billing from it.");
    if (!s.terms.includes(term)) throw httpError(400, "Choose one of the structure's terms.");
    const prev = (s.billed || {})[term];
    if (prev && !again) {
      throw httpError(409, `${term} was already billed from this structure on ${String(prev.at || "").slice(0, 10)} (${prev.students} students). Remove that batch in Billing history first, or tick "Bill again".`);
    }
    const items = s.items
      .filter((it) => Number((it.amounts || {})[term]) > 0)
      .map((it) => ({ description: it.vote_head, category: it.vote_head, amount: Number(it.amounts[term]) }));
    if (!items.length) throw httpError(400, `No vote head has an amount for ${term}.`);
    const rows = await audienceRows(s);
    if (!rows.length) throw httpError(404, "No current students match this fee structure.");
    const due = due_date || (s.due_dates || {})[term] || undefined;
    const out = await feesService.addCharges({
      studentIds: rows.map((r) => r.id), items, term, academic_year: s.academic_year, due_date: due, notifyStudents,
    }, by);
    const billed = { ...(s.billed || {}), [term]: { batchId: out.batchId, students: out.students, total: out.totalPerStudent, at: now().toISOString(), by: by || null } };
    await repo.setBilled(id, billed);
    await repo.audit(by, "fee_structure_billed", { id, name: s.name, term, batchId: out.batchId, students: out.students });
    return { ...out, term };
  }

  /** Published structures for the signed-in student's class (and boarder / day status). */
  async function forStudent(studentId) {
    const p = await repo.studentProfile(studentId);
    if (!p || !p.studentClass) return [];
    const mine = (await repo.list()).filter((s) => s.status === "published" && s.classes.includes(p.studentClass) && residenceOk(s.residence, p.residence));
    return mine.map(publicStructure).map(({ billed, share_code, created_by, updated_by, ...rest }) => rest);
  }

  async function studentStructure(studentId, id) {
    const list = await forStudent(studentId);
    const hit = list.find((s) => s.id === id);
    if (!hit) throw httpError(404, "Fee structure not found.");
    return repo.get(id);
  }

  /** The public link: only a published structure answers. */
  async function byShareCode(code) {
    if (!/^[a-z0-9]{6,16}$/.test(String(code || ""))) return null;
    const s = await repo.getByShareCode(code);
    return s && s.status === "published" ? s : null;
  }

  return {
    list, get, create, update, duplicate, remove, publish, unpublish, newLink, audienceSummary, recipients, send, billTerm,
    forStudent, studentStructure, byShareCode, linkFor,
  };
}

const slug = (v) => String(v || "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "fees";

module.exports = {
  createFeeStructureService, normalizeInput, totalsOf, publicStructure, renderMessage, kePhone, residenceOk,
  RESIDENCE, DEFAULT_TERMS, DEFAULT_MESSAGE, newShareCode, slug,
};
