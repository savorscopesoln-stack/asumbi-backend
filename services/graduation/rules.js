/* =========================================================================
   GRADUATION — eligibility rules (pure, no database).

   A ceremony has a candidate pool (prospective graduates = final-year
   students, plus anyone the admin adds by hand). Each candidate is checked
   against the ceremony's requirements; the admin can switch each one on or
   off. A candidate who passes every switched-on requirement is "eligible".
   The admin may still include or exclude anyone by hand, with a reason.

   Requirements (key → what it checks):
     final_year     the student is in the final year (School Settings → final year)
     active_status  the student record is active (not suspended / inactive / left)
     fees_cleared   fee balance is at or below `max_balance` (KSh; 0 = fully paid)
     marks_complete every subject has a mark; optionally none below the pass mark
                    and/or a minimum mean
     clearance      library / property / gown deposit clearance (each switchable)
     no_hold        no discipline / administrative hold on this candidate
========================================================================= */

const RULE_KEYS = ["final_year", "active_status", "fees_cleared", "marks_complete", "clearance", "no_hold"];

const RULE_LABELS = {
  final_year: "Final-year student",
  active_status: "Active student record",
  fees_cleared: "Fees cleared",
  marks_complete: "Marks complete and passed",
  clearance: "Clearance done",
  no_hold: "No discipline or admin hold",
};

const DEFAULT_RULES = {
  final_year: { enabled: true },
  active_status: { enabled: true },
  fees_cleared: { enabled: true, max_balance: 0 },
  marks_complete: { enabled: true, require_all_passed: true, min_average: null },
  clearance: { enabled: true, library: true, property: true, deposit: false },
  no_hold: { enabled: true },
};

const bool = (v, d) => (v === undefined || v === null ? d : v === true || v === 1 || v === "1" || v === "true");
const numOrNull = (v) => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Normalise whatever the admin sent (or the stored JSON) into the full rule object. */
function cleanRules(input) {
  let src = input;
  if (typeof src === "string") {
    try { src = JSON.parse(src); } catch { src = {}; }
  }
  src = src && typeof src === "object" ? src : {};
  const r = (k) => (src[k] && typeof src[k] === "object" ? src[k] : {});
  const maxBal = numOrNull(r("fees_cleared").max_balance);
  const minAvg = numOrNull(r("marks_complete").min_average);
  return {
    final_year: { enabled: bool(r("final_year").enabled, DEFAULT_RULES.final_year.enabled) },
    active_status: { enabled: bool(r("active_status").enabled, DEFAULT_RULES.active_status.enabled) },
    fees_cleared: {
      enabled: bool(r("fees_cleared").enabled, DEFAULT_RULES.fees_cleared.enabled),
      max_balance: maxBal === null ? 0 : Math.max(0, maxBal),
    },
    marks_complete: {
      enabled: bool(r("marks_complete").enabled, DEFAULT_RULES.marks_complete.enabled),
      require_all_passed: bool(r("marks_complete").require_all_passed, DEFAULT_RULES.marks_complete.require_all_passed),
      min_average: minAvg === null ? null : Math.min(100, Math.max(0, minAvg)),
    },
    clearance: {
      enabled: bool(r("clearance").enabled, DEFAULT_RULES.clearance.enabled),
      library: bool(r("clearance").library, DEFAULT_RULES.clearance.library),
      property: bool(r("clearance").property, DEFAULT_RULES.clearance.property),
      deposit: bool(r("clearance").deposit, DEFAULT_RULES.clearance.deposit),
    },
    no_hold: { enabled: bool(r("no_hold").enabled, DEFAULT_RULES.no_hold.enabled) },
  };
}

const money = (n) => `KSh ${Number(n || 0).toLocaleString("en-KE", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

/**
 * Per-subject averages from raw mark rows.
 *   rows: [{ subject, pct }] for ONE student (pct = 0..100, null = no mark)
 * Returns { subjects: [{ subject, pct }], mean, failed: [names], missing: [names] }.
 */
function summariseMarks(rows, passMark = 40) {
  const by = new Map();
  for (const r of rows || []) {
    const name = String(r.subject || "").trim();
    if (!name) continue;
    const k = name.toLowerCase();
    if (!by.has(k)) by.set(k, { subject: name, sum: 0, n: 0 });
    const e = by.get(k);
    if (r.pct !== null && r.pct !== undefined && Number.isFinite(Number(r.pct))) { e.sum += Number(r.pct); e.n += 1; }
  }
  const subjects = [...by.values()].map((e) => ({ subject: e.subject, pct: e.n ? Math.floor(e.sum / e.n + 1e-9) : null }));
  subjects.sort((a, b) => a.subject.localeCompare(b.subject));
  const scored = subjects.filter((s) => s.pct !== null);
  const mean = scored.length ? Math.floor(scored.reduce((a, s) => a + s.pct, 0) / scored.length + 1e-9) : null;
  return {
    subjects,
    mean,
    failed: scored.filter((s) => s.pct < passMark).map((s) => s.subject),
    missing: subjects.filter((s) => s.pct === null).map((s) => s.subject),
  };
}

/**
 * Check one candidate.
 *   c = {
 *     yearOfStudy, status,                        // from Students
 *     finalYear,                                  // School Settings
 *     balance, feesKnown,                         // fees module (feesKnown=false → module off: check skipped)
 *     marks: { mean, failed[], missing[], subjects[] } | null,
 *     clear_library, clear_property, clear_deposit, hold, hold_reason
 *   }
 * Returns { checks: [{ key, label, ok, skipped, detail }], eligible, failing: [keys] }.
 */
function evaluateCandidate(c, rulesIn) {
  const rules = cleanRules(rulesIn);
  const checks = [];
  const add = (key, ok, detail, skipped = false) => checks.push({ key, label: RULE_LABELS[key], ok: skipped ? true : !!ok, skipped, detail });

  if (rules.final_year.enabled) {
    const y = Number(c.yearOfStudy);
    const fy = Number(c.finalYear) || 3;
    add("final_year", Number.isFinite(y) && y >= fy, Number.isFinite(y) ? `Year ${y} of ${fy}` : "Year of study not set");
  }
  if (rules.active_status.enabled) {
    const st = String(c.status || "active").toLowerCase();
    add("active_status", st === "active" || st === "", st ? `Status: ${st}` : "Status: active");
  }
  if (rules.fees_cleared.enabled) {
    if (c.feesKnown === false) add("fees_cleared", true, "Fees module not in use", true);
    else {
      const bal = Number(c.balance) || 0;
      const max = rules.fees_cleared.max_balance;
      add("fees_cleared", bal <= max, bal > 0 ? `Balance ${money(bal)}${max > 0 ? ` (allowed up to ${money(max)})` : ""}` : "Fully paid");
    }
  }
  if (rules.marks_complete.enabled) {
    const m = c.marks;
    if (!m || !m.subjects || !m.subjects.length) add("marks_complete", false, "No marks recorded");
    else {
      const problems = [];
      if (m.missing && m.missing.length) problems.push(`No mark: ${m.missing.join(", ")}`);
      if (rules.marks_complete.require_all_passed && m.failed && m.failed.length) problems.push(`Below pass mark: ${m.failed.join(", ")}`);
      if (rules.marks_complete.min_average !== null && (m.mean === null || m.mean < rules.marks_complete.min_average)) {
        problems.push(`Mean ${m.mean === null ? "—" : `${m.mean}%`} below ${rules.marks_complete.min_average}%`);
      }
      add("marks_complete", problems.length === 0, problems.length ? problems.join(" · ") : `Mean ${m.mean}% · ${m.subjects.length} subjects`);
    }
  }
  if (rules.clearance.enabled) {
    const need = [];
    if (rules.clearance.library && !c.clear_library) need.push("library");
    if (rules.clearance.property && !c.clear_property) need.push("property");
    if (rules.clearance.deposit && !c.clear_deposit) need.push("gown deposit");
    const any = rules.clearance.library || rules.clearance.property || rules.clearance.deposit;
    if (!any) add("clearance", true, "No clearance items required", true);
    else add("clearance", need.length === 0, need.length ? `Pending: ${need.join(", ")}` : "Cleared");
  }
  if (rules.no_hold.enabled) {
    add("no_hold", !c.hold, c.hold ? (c.hold_reason ? `Hold: ${c.hold_reason}` : "On hold") : "None");
  }
  const failing = checks.filter((x) => !x.ok).map((x) => x.key);
  return { checks, eligible: failing.length === 0, failing };
}

/** Whether a candidate goes on the list: the admin's decision wins over the automatic check. */
function isIncluded(decision, eligible) {
  const d = String(decision || "auto").toLowerCase();
  if (d === "include") return true;
  if (d === "exclude") return false;
  return !!eligible;
}

const DECISIONS = new Set(["auto", "include", "exclude"]);
const cleanDecision = (d) => (DECISIONS.has(String(d || "").toLowerCase()) ? String(d).toLowerCase() : "auto");

module.exports = { RULE_KEYS, RULE_LABELS, DEFAULT_RULES, cleanRules, summariseMarks, evaluateCandidate, isIncluded, cleanDecision };
