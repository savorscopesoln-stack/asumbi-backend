/* Voting conditions, blacklist and live access (services/voting/rules.js). */
const test = require("node:test");
const assert = require("node:assert");
const { cleanVotingRules, evaluateVoter, liveAccess, shapeTally, cleanLiveMode } = require("../../services/voting/rules");

const ok = { blacklist: [], status: "active", balance: 0, feesKnown: true, activeLeave: false, offCampus: false };

test("defaults: only an inactive record bars, everything else is opt-in", () => {
  const r = cleanVotingRules(undefined);
  assert.strictEqual(r.inactive.enabled, true);
  assert.strictEqual(r.fees.enabled, false);
  assert.strictEqual(evaluateVoter({ ...ok, balance: 50000, activeLeave: true, offCampus: true }, r).canVote, true);
  const inactive = evaluateVoter({ ...ok, status: "suspended" }, r);
  assert.strictEqual(inactive.canVote, false);
  assert.strictEqual(inactive.canView, false);
});

test("fees, leave-out and off-campus conditions bar voting; viewing only if asked", () => {
  const rules = { fees: { enabled: true, max_balance: 1000 }, leave_out: { enabled: true, bar_view: true }, off_campus: { enabled: true } };
  assert.strictEqual(evaluateVoter({ ...ok, balance: 999 }, rules).canVote, true);
  const fees = evaluateVoter({ ...ok, balance: 1001 }, rules);
  assert.deepStrictEqual([fees.canVote, fees.canView], [false, true]);
  const leave = evaluateVoter({ ...ok, activeLeave: true }, rules);
  assert.deepStrictEqual([leave.canVote, leave.canView], [false, false]);
  const out = evaluateVoter({ ...ok, offCampus: true }, rules);
  assert.deepStrictEqual([out.canVote, out.canView], [false, true]);
  assert.strictEqual(evaluateVoter({ ...ok, balance: 99999, feesKnown: false }, rules).canVote, true, "fees module off: skipped");
});

test("blacklist entries bar voting, viewing or both", () => {
  const view = evaluateVoter({ ...ok, blacklist: [{ id: 1, bar_vote: 0, bar_view: 1, reason: "Disrupted the campaign" }] }, {});
  assert.deepStrictEqual([view.canVote, view.canView], [true, false]);
  assert.match(view.reasons[0].text, /Disrupted the campaign/);
  const both = evaluateVoter({ ...ok, blacklist: [{ id: 2, bar_vote: 1, bar_view: 1 }] }, {});
  assert.deepStrictEqual([both.canVote, both.canView], [false, false]);
  assert.strictEqual(evaluateVoter({ ...ok, blacklist: [{ id: 3, bar_vote: 0, bar_view: 0 }] }, {}).reasons.length, 0);
});

test("live access follows the election's mode and stage", () => {
  assert.strictEqual(cleanLiveMode("COUNTS"), "counts");
  assert.strictEqual(cleanLiveMode("x"), "off");
  assert.deepStrictEqual(liveAccess({ liveMode: "counts", status: "VOTING_OPEN", canView: true }), { show: "counts", why: "live" });
  assert.deepStrictEqual(liveAccess({ liveMode: "turnout", status: "VOTING_OPEN", canView: true }), { show: "turnout", why: "live" });
  assert.strictEqual(liveAccess({ liveMode: "off", status: "VOTING_OPEN", canView: true }).show, "none");
  assert.strictEqual(liveAccess({ liveMode: "counts", status: "CANDIDATES_FINALIZED", canView: true }).show, "none");
  assert.strictEqual(liveAccess({ liveMode: "off", status: "RESULTS", canView: true }).show, "counts", "published results are always visible");
  assert.deepStrictEqual(liveAccess({ liveMode: "counts", status: "VOTING_OPEN", canView: false }), { show: "none", why: "barred" });
});

test("tally shape: share, order and a clear leader only", () => {
  const posts = [{ id: 1, title: "Captain", scope: "COLLEGE_WIDE" }, { id: 2, title: "Games", scope: "COLLEGE_WIDE" }];
  const cands = [
    { id: 10, postId: 1, studentId: 77, name: "Faith" }, { id: 11, postId: 1, studentId: 78, name: "Brian" },
    { id: 20, postId: 2, studentId: 79, name: "Mercy" }, { id: 21, postId: 2, studentId: 80, name: "Kevin" },
  ];
  const out = shapeTally(posts, cands, [{ postId: 1, candidateId: 11, votes: 3 }, { postId: 1, candidateId: 10, votes: 1 }, { postId: 2, candidateId: 20, votes: 2 }, { postId: 2, candidateId: 21, votes: 2 }]);
  assert.deepStrictEqual(out[0].candidates.map((c) => [c.name, c.votes, c.pct, c.leading]), [["Brian", 3, 75, true], ["Faith", 1, 25, false]]);
  assert.strictEqual(out[1].candidates.some((c) => c.leading), false, "a tie has no leader");
  assert.strictEqual(out[0].total, 4);
});
