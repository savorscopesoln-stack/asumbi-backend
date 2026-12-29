/* Link audit + referrals: the Finance "who clicked the link / who logged in"
   trail and the school/teacher/partner referral engine.
   Mocked pool only — SQL syntax is NOT verified on a real SQL Server. */
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeReq, makeRes } = require("./helpers/mockPool");
suite("u48LinkAuditReferrals.test.js");

const LA = require("../utils/linkAudit");
const REF = require("../utils/referrals");
const referralsCtl = require("../controllers/referralsFinance.controller");

const WA_UA = "Mozilla/5.0 (Linux; Android 13; WhatsApp/2.24)";
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1";

/* ---------------- path generalisation (no secrets stored) ---------------- */
test("generalisePath: ids and tokens are hidden, ordinary pages stay readable", () => {
  assert.strictEqual(LA.generalisePath("/live/room/40"), "/live/room/:id");
  assert.strictEqual(LA.generalisePath("/r/AbC123longtokenvalue99"), "/r/:token");
  assert.strictEqual(LA.generalisePath("/g/eregi/someverylongsecretvalue"), "/g/eregi/:token");
  assert.strictEqual(LA.generalisePath("/start-school?ref=REF-T42&utm_source=x"), "/start-school");
  assert.strictEqual(LA.generalisePath("/features/exam-mode"), "/features/exam-mode");
  assert.strictEqual(LA.generalisePath(""), "/");
  assert.strictEqual(LA.generalisePath("/schemes/doc/12#top"), "/schemes/doc/:id");
});

test("referrerHost keeps only the host; device/browser detection reads the UA", () => {
  assert.strictEqual(LA.referrerHost("https://www.google.com/search?q=doravo+secret"), "www.google.com");
  assert.strictEqual(LA.referrerHost("not a url"), null);
  assert.strictEqual(LA.deviceOf(WA_UA), "WhatsApp in-app");
  assert.strictEqual(LA.deviceOf(IPHONE_UA), "iPhone");
  assert.strictEqual(LA.browserOf(IPHONE_UA), "Safari");
  assert.strictEqual(LA.deviceOf("Mozilla/5.0 (Windows NT 10.0) Chrome/120"), "Windows");
});

test("normaliseEvent: clients may only send page.view/link.click; logins are server-only", () => {
  const req = { headers: { "user-agent": WA_UA }, clientIp: "41.0.0.9" };
  assert.strictEqual(LA.normaliseEvent({ eventType: "login.success" }, req, { server: false }), null, "a client cannot spoof a login");
  assert.strictEqual(LA.normaliseEvent({ eventType: "page.view" }, req, { server: false }).eventType, "page.view");
  const login = LA.normaliseEvent({ eventType: "login.success", username: "jane.w", visitorId: "v-1", path: "/login", attribution: { refCode: "REF-EREGI", referrer: "https://wa.me/x" } }, req, { server: true });
  assert.strictEqual(login.eventType, "login.success");
  assert.strictEqual(login.refCode, "REF-EREGI");
  assert.strictEqual(login.referrerHost, "wa.me");
  assert.strictEqual(login.ip, "41.0.0.9");
  assert.strictEqual(login.device, "WhatsApp in-app");
  // a hostile visitor id is hashed, never stored raw
  const hostile = LA.normaliseEvent({ eventType: "page.view", visitorId: "x'; DROP TABLE doravo_link_audit;--" }, req, { server: false });
  assert.ok(!String(hostile.visitorId).includes("DROP"), "visitor id must be hashed");
});

test("recordLinkAudit writes one generalised row and never throws on pool failure", async () => {
  const { pool, log } = makeMockPool([
    ["CREATE TABLE doravo_link_audit", () => []],
    ["INSERT INTO doravo_link_audit", () => []],
  ]);
  const req = { headers: { "user-agent": IPHONE_UA }, clientIp: "41.0.0.9" };
  const ev = await LA.recordLinkAudit(pool, { eventType: "link.click", path: "/r/AbC123longtokenvalue99", visitorId: "v-9", attribution: { refCode: "REF-T5" } }, req, { server: false });
  assert.ok(ev);
  const insert = log.find((l) => l.matched === "INSERT INTO doravo_link_audit");
  assert.ok(insert, "an INSERT was issued");
  assert.strictEqual(insert.inputs.path, "/r/:token", "the shared-link secret is never stored");
  assert.strictEqual(insert.inputs.eventType, "link.click");
  const broken = { request: () => { throw new Error("db down"); } };
  assert.strictEqual(await LA.recordLinkAudit(broken, { eventType: "page.view", path: "/" }, req, { server: false }), null);
});

/* ---------------- referrals: codes, guards, rewards ---------------- */
test("referral codes: school, teacher and partner shapes", () => {
  assert.strictEqual(REF.codeForOwner("school", "eregi", "Eregi Girls"), "REF-EREGI");
  assert.strictEqual(REF.codeForOwner("teacher", "42"), "REF-T42");
  assert.match(REF.codeForOwner("partner", "abc", "Maina — WhatsApp"), /^REF-MAINA-WHATSAPP-[0-9A-F]{4}$/);
  assert.strictEqual(REF.cleanCode(" ref-eregi "), "REF-EREGI");
  assert.strictEqual(REF.cleanCode(""), "");
});

test("reward amounts come from env with safe defaults", () => {
  delete process.env.REFERRAL_SCHOOL_REWARD_KES;
  delete process.env.REFERRAL_TEACHER_REWARD_KES;
  assert.deepStrictEqual(REF.rewardAmounts(), { school: 1000, teacher: 100 });
  process.env.REFERRAL_SCHOOL_REWARD_KES = "750";
  process.env.REFERRAL_TEACHER_REWARD_KES = "junk";
  assert.deepStrictEqual(REF.rewardAmounts(), { school: 750, teacher: 100 });
  delete process.env.REFERRAL_SCHOOL_REWARD_KES;
  delete process.env.REFERRAL_TEACHER_REWARD_KES;
  assert.strictEqual(REF.rewardFor("teacher"), 100);
});

test("self-referral guard: owners cannot earn from themselves", () => {
  const teacherCode = { owner_type: "teacher", owner_id: "42", owner_contact: "0712345678" };
  assert.strictEqual(REF.isSelfReferral(teacherCode, { referredType: "teacher", referredKey: "customer:42" }), true);
  assert.strictEqual(REF.isSelfReferral(teacherCode, { referredType: "teacher", referredKey: "customer:43" }), false);
  assert.strictEqual(REF.isSelfReferral(teacherCode, { referredType: "teacher", referredKey: "customer:99", guardContact: "0712 345 678" }), true, "same phone as the code owner");
  const schoolCode = { owner_type: "school", owner_id: "eregi", owner_contact: "" };
  assert.strictEqual(REF.isSelfReferral(schoolCode, { referredType: "school", referredKey: "school:eregi" }), true);
  assert.strictEqual(REF.isSelfReferral(schoolCode, { referredType: "school", referredKey: "school:hillside" }), false);
  assert.strictEqual(REF.isSelfReferral(null, { referredType: "school", referredKey: "school:x" }), true);
});

const CODE_ROW = { id: 7, code: "REF-EREGI", owner_type: "school", owner_id: "eregi", owner_label: "Eregi", owner_contact: "", active: true };
function referralPool(extra = []) {
  return makeMockPool([
    ["CREATE TABLE referral_codes", () => []],
    ["AS dueKes", () => [{ codes: 3, pending: 1, approved: 0, dueKes: 1000, paidKes: 0 }]],
    ["FROM referral_codes ORDER BY conversions", () => [CODE_ROW]],
    ["SELECT TOP 300", () => [{ id: 5, code: "REF-EREGI", owner_type: "school", owner_id: "eregi", owner_label: "Eregi", amount_kes: 1000, referred_type: "school", referred_key: "school:hillside", referred_label: "Hillside", status: "pending", created_at: new Date() }]],
    ["SELECT TOP 150", () => [{ id: 9, code: "REF-EREGI", event_type: "click", created_at: new Date() }]],
    ["WHERE code = @c", () => [{ ...CODE_ROW }]],
    ["INSERT INTO referral_events", () => []],
    ["INSERT INTO referral_rewards", () => []],
    ["UPDATE referral_codes SET conversions", () => []],
    ["UPDATE referral_codes SET signups", () => []],
    ["UPDATE referral_codes SET clicks", () => []],
    ["FROM referral_rewards WHERE code_id", () => [{ id: 5, code: "REF-EREGI", owner_type: "school", status: "pending", amount_kes: 1000 }]],
    ...extra,
  ]);
}

test("a converted school creates exactly one pending reward for the referrer", async () => {
  const { pool, log } = referralPool();
  const out = await REF.attributeConversion(pool, {
    code: "REF-EREGI", referredType: "school", referredKey: "school:hillside", referredLabel: "Hillside Academy", visitorId: "v-3",
  });
  assert.ok(out && out.fresh, "first conversion is fresh");
  assert.strictEqual(Number(out.reward.amount_kes), 1000);
  const ins = log.find((l) => l.matched === "INSERT INTO referral_rewards");
  assert.ok(ins && ins.inputs.amt === 1000 && ins.inputs.rk === "school:hillside");
  assert.ok(log.some((l) => l.matched === "UPDATE referral_codes SET conversions"), "code conversions bumped");
});

test("conversion finds the code from the earlier sign-up event (no code passed)", async () => {
  const { pool } = makeMockPool([
    ["CREATE TABLE referral_codes", () => []],
    ["JOIN referral_codes", () => [{ ...CODE_ROW }]],
    ["INSERT INTO referral_events", () => []],
    ["INSERT INTO referral_rewards", () => []],
    ["UPDATE referral_codes SET conversions", () => []],
    ["FROM referral_rewards WHERE code_id", () => [{ id: 6, status: "pending", amount_kes: 100 }]],
  ]);
  const out = await REF.attributeConversion(pool, { referredType: "teacher", referredKey: "customer:42", referredLabel: "Jane" });
  assert.ok(out && out.fresh, "conversion credited via the sign-up event lookup");
});

test("self-referral conversion is refused before any reward write", async () => {
  const { pool, log } = referralPool();
  const out = await REF.attributeConversion(pool, {
    code: "REF-EREGI", referredType: "school", referredKey: "school:eregi",
  });
  assert.strictEqual(out, null);
  assert.ok(!log.some((l) => l.matched === "INSERT INTO referral_rewards"), "no reward for self-referral");
});

test("inactive codes do not attribute", async () => {
  const { pool } = makeMockPool([
    ["CREATE TABLE referral_codes", () => []],
    ["WHERE code = @c", () => [{ ...CODE_ROW, active: false }]],
  ]);
  assert.strictEqual(await REF.attribute(pool, { code: "REF-EREGI", referredType: "school", referredKey: "school:hillside" }), null);
});

test("Finance referrals overview shapes codes, rewards, events and totals", async () => {
  const { pool } = referralPool();
  const req = makeReq({ pool, user: { username: "finance" } });
  req.referralsPool = pool;
  const res = makeRes();
  await referralsCtl.getOverview(req, res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.success, true);
  assert.strictEqual(res.body.totals.codes, 3);
  assert.strictEqual(res.body.totals.dueKes, 1000);
  assert.strictEqual(res.body.codes[0].code, "REF-EREGI");
  assert.strictEqual(res.body.rewards[0].amount, 1000);
  assert.strictEqual(res.body.rewards[0].status, "pending");
  assert.strictEqual(res.body.events[0].eventType, "click");
  assert.strictEqual(res.body.amounts.school, 1000);
});
