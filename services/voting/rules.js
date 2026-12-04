/* =========================================================================
   VOTING — who may vote and who may watch the live count (pure, no database).

   Two sources bar a student:
     1. The BLACKLIST: entries added by an officer, for one election or for
        every election, barring voting, viewing, or both. Entries can expire.
     2. Automatic CONDITIONS set per election:
          fees        fee balance above `max_balance`
          leave_out   on an active leave-out (approved, not yet back)
          off_campus  signed out at the gate and not back in school
          inactive    student record not active (suspended, inactive …)
        Each condition bars voting and, if `bar_view` is on, viewing too.

   Live streaming (per election):
     off      nothing is shown until results are published
     turnout  live turnout only (how many have voted)
     counts   live vote counts per candidate
========================================================================= */

const LIVE_MODES = ["off", "turnout", "counts"];
const cleanLiveMode = (m) => (LIVE_MODES.includes(String(m || "").toLowerCase()) ? String(m).toLowerCase() : "off");

const CONDITIONS = {
  fees: "Fee balance",
  leave_out: "On leave-out",
  off_campus: "Not within school",
  inactive: "Student record not active",
};

const DEFAULT_VOTING_RULES = {
  fees: { enabled: false, max_balance: 0, bar_view: false },
  leave_out: { enabled: false, bar_view: false },
  off_campus: { enabled: false, bar_view: false },
  inactive: { enabled: true, bar_view: true },
};

const bool = (v, d) => (v === undefined || v === null ? d : v === true || v === 1 || v === "1" || v === "true");

function cleanVotingRules(input) {
  let src = input;
  if (typeof src === "string") { try { src = JSON.parse(src); } catch { src = {}; } }
  src = src && typeof src === "object" ? src : {};
  const out = {};
  for (const k of Object.keys(DEFAULT_VOTING_RULES)) {
    const s = src[k] && typeof src[k] === "object" ? src[k] : {};
    const d = DEFAULT_VOTING_RULES[k];
    out[k] = { enabled: bool(s.enabled, d.enabled), bar_view: bool(s.bar_view, d.bar_view) };
    if (k === "fees") {
      const n = Number(s.max_balance);
      out[k].max_balance = Number.isFinite(n) && n > 0 ? n : 0;
    }
  }
  return out;
}

const money = (n) => `KSh ${Number(n || 0).toLocaleString("en-KE", { maximumFractionDigits: 2 })}`;

/**
 * facts = {
 *   blacklist: [{ id, election_id, bar_vote, bar_view, reason, expires_at }],  // already filtered to active + this election/global
 *   status, balance, feesKnown, activeLeave, offCampus
 * }
 * → { canVote, canView, reasons: [{ source: "blacklist"|condition, text, vote, view }] }
 */
function evaluateVoter(facts, rulesIn) {
  const rules = cleanVotingRules(rulesIn);
  const reasons = [];
  for (const b of facts.blacklist || []) {
    const vote = !!b.bar_vote; const view = !!b.bar_view;
    if (!vote && !view) continue;
    reasons.push({ source: "blacklist", id: b.id, text: b.reason ? `Blacklisted: ${b.reason}` : "Blacklisted by the election officer", vote, view });
  }
  const st = String(facts.status || "active").toLowerCase();
  if (rules.inactive.enabled && st && st !== "active") reasons.push({ source: "inactive", text: `${CONDITIONS.inactive} (${st})`, vote: true, view: rules.inactive.bar_view });
  if (rules.fees.enabled && facts.feesKnown !== false) {
    const bal = Number(facts.balance) || 0;
    if (bal > rules.fees.max_balance) reasons.push({ source: "fees", text: `${CONDITIONS.fees} ${money(bal)}${rules.fees.max_balance ? ` (allowed up to ${money(rules.fees.max_balance)})` : ""}`, vote: true, view: rules.fees.bar_view });
  }
  if (rules.leave_out.enabled && facts.activeLeave) reasons.push({ source: "leave_out", text: CONDITIONS.leave_out, vote: true, view: rules.leave_out.bar_view });
  if (rules.off_campus.enabled && facts.offCampus) reasons.push({ source: "off_campus", text: CONDITIONS.off_campus, vote: true, view: rules.off_campus.bar_view });
  return {
    canVote: !reasons.some((r) => r.vote),
    canView: !reasons.some((r) => r.view),
    reasons,
  };
}

/** What a student may see of the live count right now. */
function liveAccess({ liveMode, status, canView }) {
  const mode = cleanLiveMode(liveMode);
  if (!canView) return { show: "none", why: "barred" };
  if (status === "RESULTS") return { show: "counts", why: "published" };
  if (status !== "VOTING_OPEN" && status !== "VOTING_CLOSED") return { show: "none", why: "not_started" };
  if (mode === "off") return { show: "none", why: "off" };
  return { show: mode, why: "live" };
}

/** Tally rows → posts with candidates, votes and share. */
function shapeTally(posts, candidates, tallyRows) {
  const votes = new Map(tallyRows.map((t) => [`${t.postId}:${t.candidateId}`, Number(t.votes) || 0]));
  return posts.map((p) => {
    const list = candidates.filter((c) => c.postId === p.id).map((c) => ({
      candidateId: c.id, studentId: c.studentId, name: c.name, studentClass: c.studentClass, photoUrl: c.photoUrl,
      partyName: c.partyName || null, partyColorHex: c.partyColorHex || null, votes: votes.get(`${p.id}:${c.id}`) || 0,
    }));
    const total = list.reduce((a, c) => a + c.votes, 0);
    list.sort((a, b) => b.votes - a.votes || String(a.name).localeCompare(String(b.name)));
    return {
      postId: p.id, title: p.title, scope: p.scope, studentClass: p.studentClass || null, total,
      candidates: list.map((c, i) => ({ ...c, pct: total ? Math.round((c.votes / total) * 1000) / 10 : 0, leading: i === 0 && c.votes > 0 && (list.length < 2 || c.votes > list[1].votes) })),
    };
  });
}

module.exports = { LIVE_MODES, CONDITIONS, DEFAULT_VOTING_RULES, cleanLiveMode, cleanVotingRules, evaluateVoter, liveAccess, shapeTally };
