/* Update 96: forgot password with a one-time code (school accounts charged to the school's SMS allowance,
   Doravo's portals charged to Doravo Finance), Finance > Notification settings, the Academics licence gaps,
   and the notification-settings cache that was shared between schools. */
const { suite, test, assert } = require("./helpers/tinytest");
const fs = require("fs");
const path = require("path");
const http = require("http");
const express = require("express");

const R = require("../services/passwordReset/rules");
const P = require("../services/passwordReset/platform");
const { memoryCodes } = require("../services/passwordReset/codes");
const { createPasswordReset } = require("../services/passwordReset/service");
const realNC = require("../services/notificationChannels");

suite("u96PasswordReset.test.js");

/* ---------------- rules ---------------- */
test("rules: phones compare on the last 9 digits; emails are trimmed and lower-cased", () => {
  assert.ok(R.contactMatches({ phone: "0712345678" }, "+254 712 345 678"));
  assert.ok(R.contactMatches({ email: "Jane@School.ac.ke" }, " jane@school.ac.ke "));
  assert.ok(!R.contactMatches({ phone: "0712345678" }, "0712345679"));
  assert.ok(!R.contactMatches({ phone: null, email: null }, "0712345678"));
  assert.ok(!R.contactMatches({ phone: "0712345678" }, ""));
});

test("rules: masks never show the whole number or address", () => {
  assert.strictEqual(R.maskPhone("0712345678"), "071•• ••• 678");
  assert.ok(!R.maskEmail("jane.wanjiru@gmail.com").includes("wanjiru"));
  assert.ok(R.maskEmail("jane.wanjiru@gmail.com").endsWith("@gmail.com"));
});

test("rules: SMS first, email when there is no phone, students never by email", () => {
  assert.strictEqual(R.chooseChannel({ phone: "0712345678", email: "a@b.co" }).channel, "sms");
  assert.strictEqual(R.chooseChannel({ phone: null, email: "a@b.co" }).channel, "email");
  assert.strictEqual(R.chooseChannel({ phone: null, email: "a@b.co", phoneOnly: true }), null);
  assert.strictEqual(R.chooseChannel({}), null);
});

test("rules: 60 seconds between codes and 5 a day", () => {
  const now = Date.now();
  assert.ok(R.sendLimit([], now).ok);
  assert.strictEqual(R.sendLimit([{ created_at: new Date(now - 20000) }], now).status, 429);
  assert.ok(R.sendLimit([{ created_at: new Date(now - 61000) }], now).ok);
  const five = [1, 2, 3, 4, 5].map((h) => ({ created_at: new Date(now - h * 3600000) }));
  assert.match(R.sendLimit(five, now).message, /today/);
});

test("rules: a code expires, is used once and allows 5 tries", () => {
  const now = Date.now();
  const fresh = { expires_at: new Date(now + 60000), attempts: 0, used_at: null };
  assert.ok(R.codeState(fresh, now).ok);
  assert.ok(!R.codeState({ ...fresh, expires_at: new Date(now - 1) }, now).ok);
  assert.ok(!R.codeState({ ...fresh, used_at: new Date() }, now).ok);
  assert.ok(!R.codeState({ ...fresh, attempts: 5 }, now).ok);
});

test("rules: request ids carry the portal and the school, nothing else", () => {
  const id = R.requestId("school", "eregi", R.makeKey());
  assert.deepStrictEqual(Object.keys(R.parseRequestId(id)), ["portal", "tenant", "key"]);
  assert.strictEqual(R.parseRequestId(id).tenant, "eregi");
  assert.strictEqual(R.parseRequestId("evil.x.y"), null);
  assert.strictEqual(R.parseRequestId("school.a;drop.abcdefghijklmnopqrstu"), null);
});

test("rules: password rules per portal match each portal's own Change password", () => {
  assert.ok(R.passwordProblem("school", "abc12"));
  assert.strictEqual(R.passwordProblem("school", "abc123"), null);
  assert.ok(R.passwordProblem("tdocs", "abcdefgh"));
  assert.strictEqual(R.passwordProblem("live", "abcdefg1"), null);
});

/* ---------------- Finance settings ---------------- */
test("Finance settings: secrets stay on the server; a blank box keeps the saved one", () => {
  const first = P.clean({ atUsername: "doravo", atApiKey: "KEY123", smsCost: "0.8" }).value;
  assert.strictEqual(first.atApiKey, "KEY123");
  const again = P.clean({ atUsername: "doravo2", atApiKey: "" }, first).value;
  assert.strictEqual(again.atApiKey, "KEY123");
  assert.strictEqual(again.atUsername, "doravo2");
  const v = P.view(again);
  assert.strictEqual(v.atApiKey, undefined);
  assert.strictEqual(v.atApiKeySet, true);
  assert.strictEqual(v.smsReady, true);
  assert.strictEqual(v.smsCost, 0.8);
  assert.strictEqual(P.clean({ clear_atApiKey: true }, again).value.atApiKey, "");
  assert.ok(P.clean({ smsCost: -1 }).problems.length);
  assert.ok(P.clean({ smsProvider: "pigeon" }).problems.length);
});

test("Finance settings: nothing saved -> falls back to the DORAVO_SMS_* and EMAIL_* server settings", () => {
  const c = P.toCfg({}, { DORAVO_SMS_USERNAME: "u", DORAVO_SMS_API_KEY: "k", EMAIL_HOST: "h", EMAIL_USER: "e", EMAIL_PASSWORD: "p" });
  assert.strictEqual(c.sms.atUsername, "u");
  assert.ok(c.sms.fromServer);
  assert.strictEqual(c.email.emailHost, "h");
  assert.deepStrictEqual(P.toCfg({}, {}), { sms: null, email: null });
});

/* ---------------- the flow, with fakes ---------------- */
function harness(opts = {}) {
  const sent = [];
  const reserved = [];
  const refunded = [];
  const applied = [];
  const codesByPool = new Map();
  const platform = P.memoryStore(opts.finance || null);
  const pools = { a: { name: "a" }, b: { name: "b" }, catalog: { name: "catalog" } };
  const quotaLeft = { a: 5, b: 5, ...(opts.quota || {}) };
  const codes = [];
  const channels = {
    ...realNC,
    envOnlyConfig: () => ({}),
    async sendSmsWith({ to, message, cfg }) { sent.push({ channel: "sms", to, message, cfg }); return opts.sendFails ? { ok: false, reason: "gateway down" } : { ok: true }; },
    async sendEmailWith({ to, message, cfg }) { sent.push({ channel: "email", to, message, cfg }); return { ok: true }; },
  };
  const accounts = (portal) => ({
    async find({ username, school }) {
      const acc = (opts.accounts || {})[`${portal}:${username}`];
      if (!acc) return { status: "none" };
      if (acc.refuse) return { status: "refuse", message: acc.refuse };
      if (acc.tenants && !school) return { status: "choose", tenants: acc.tenants };
      return { status: "ok", account: { portal, payer: portal === "school" ? "school" : "doravo", label: username, ...acc } };
    },
    passwordProblem: (_a, pw) => R.passwordProblem(portal, pw),
    async apply(account, pw) { applied.push({ account, pw }); return true; },
    poolOf: async (t) => pools[t] || null,
    fromCode: async (row, tenant) => ({ portal, source: row.source, ref: row.account_ref, tenant }),
  });
  let n = 0;
  const svc = createPasswordReset({
    accounts,
    codesFor: (pool) => { if (!codesByPool.has(pool)) codesByPool.set(pool, memoryCodes()); return codesByPool.get(pool); },
    store: platform,
    platformPool: async () => pools.catalog,
    channels,
    smsQuota: {
      async reserveSms(pool) { if (quotaLeft[pool.name] > 0) { quotaLeft[pool.name]--; reserved.push(pool.name); return { ok: true }; } return { ok: false }; },
      async refundSms(pool) { quotaLeft[pool.name]++; refunded.push(pool.name); },
    },
    schoolSettings: async (pool) => (opts.schoolOwn || {})[pool.name] || {},
    schoolName: async (pool) => `School ${pool.name.toUpperCase()}`,
    randomInt: () => (n++ % 10),
    now: opts.now,
  });
  const codeOf = () => { const m = /code is (\d{6})/.exec(sent[sent.length - 1].message); return m && m[1]; };
  return { svc, sent, reserved, refunded, applied, platform, quotaLeft, codesByPool, pools, codeOf, codes };
}

const OWN_AT = { atUsername: "school", atApiKey: "SCHOOLKEY", smsProvider: "africastalking" };
const FIN = { atUsername: "doravo", atApiKey: "DORAVOKEY", smsCost: 0.8, brand: "Doravo" };
const STUDENT = { source: "Students", ref: "7", tenant: "a", phone: "0712345678", email: null, phoneOnly: true };

test("school: a student's code uses the school's own gateway and one SMS from the school; the code changes the password once", async () => {
  const h = harness({ accounts: { "school:ADM7": STUDENT }, schoolOwn: { a: OWN_AT }, finance: FIN });
  const r = await h.svc.request({ portal: "school", username: "ADM7", contact: "+254712345678" }, "1.2.3.4");
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.channel, "sms");
  assert.deepStrictEqual(h.reserved, ["a"]);
  assert.strictEqual(h.sent[0].cfg.atApiKey, "SCHOOLKEY");
  assert.match(h.sent[0].message, /^School A: your password reset code is \d{6}/);
  const code = h.codeOf();
  const stored = [...h.codesByPool.values()][0].rows[0];
  assert.ok(!JSON.stringify(stored).includes(code), "the code itself is never stored");
  const bad = await h.svc.complete({ requestId: r.body.requestId, code: code === "000000" ? "111111" : "000000", password: "newpass1" });
  assert.match(bad.body.message, /4 tries left/);
  const ok = await h.svc.complete({ requestId: r.body.requestId, code, password: "newpass1" });
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
  assert.strictEqual(h.applied[0].account.source, "Students");
  assert.strictEqual(h.applied[0].account.tenant, "a");
  const twice = await h.svc.complete({ requestId: r.body.requestId, code, password: "newpass1" });
  assert.strictEqual(twice.status, 400);
  const led = await h.platform.ledger({});
  assert.strictEqual(led[0].payer, "school");
  assert.strictEqual(led[0].cost, 0);
});

test("school: without its own SMS settings the Finance gateway sends, but the SMS still comes from the school's allowance", async () => {
  const h = harness({ accounts: { "school:ADM7": STUDENT }, finance: FIN });
  const r = await h.svc.request({ portal: "school", username: "ADM7", contact: "0712345678" });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(h.sent[0].cfg.atApiKey, "DORAVOKEY");
  assert.deepStrictEqual(h.reserved, ["a"]);
  assert.match((await h.platform.ledger({}))[0].reason, /finance/);
});

test("school: Finance can stop its gateway being used for schools", async () => {
  const h = harness({ accounts: { "school:ADM7": STUDENT }, finance: { ...FIN, schoolFallback: false } });
  const r = await h.svc.request({ portal: "school", username: "ADM7", contact: "0712345678" });
  assert.strictEqual(r.status, 503);
  assert.match(r.body.message, /school admin/);
  assert.deepStrictEqual(h.reserved, []);
});

test("school: allowance used up -> no code, ask the school admin", async () => {
  const h = harness({ accounts: { "school:ADM7": STUDENT }, schoolOwn: { a: OWN_AT }, quota: { a: 0 } });
  const r = await h.svc.request({ portal: "school", username: "ADM7", contact: "0712345678" });
  assert.strictEqual(r.status, 402);
  assert.strictEqual(r.body.code, "SMS_QUOTA_REACHED");
  assert.match(r.body.message, /school admin/);
  assert.strictEqual(h.sent.length, 0);
  assert.strictEqual((await h.platform.ledger({}))[0].ok, false);
});

test("school: a failed send gives the SMS back to the school", async () => {
  const h = harness({ accounts: { "school:ADM7": STUDENT }, schoolOwn: { a: OWN_AT }, sendFails: true });
  const r = await h.svc.request({ portal: "school", username: "ADM7", contact: "0712345678" });
  assert.strictEqual(r.status, 502);
  assert.deepStrictEqual(h.refunded, ["a"]);
  assert.strictEqual(h.quotaLeft.a, 5);
});

test("school: a teacher with only an email gets the code by email, and no SMS is charged", async () => {
  const h = harness({ accounts: { "school:t.mary": { source: "Teachers", ref: "3", tenant: "a", phone: null, email: "mary@school.ac.ke" } },
    schoolOwn: { a: { ...OWN_AT, emailHost: "smtp", emailUser: "u", emailPassword: "p" } } });
  const r = await h.svc.request({ portal: "school", username: "t.mary", contact: "MARY@school.ac.ke" });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.channel, "email");
  assert.deepStrictEqual(h.reserved, []);
  assert.strictEqual(h.sent[0].to, "mary@school.ac.ke");
});

test("school: a parent with children in two schools — the first school's SMS is used up, so the second pays", async () => {
  const h = harness({
    accounts: { "school:0712000111": { source: "Parents", ref: "712000111", tenant: "a", phone: "0712000111", phoneOnly: true,
      schools: [{ tenant: "a", pool: { name: "a" } }, { tenant: "b", pool: { name: "b" } }] } },
    schoolOwn: { a: OWN_AT }, quota: { a: 0, b: 2 },
  });
  // the harness's pools are matched by name
  const r = await h.svc.request({ portal: "school", username: "0712000111" });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.deepStrictEqual(h.reserved, ["b"]);
  assert.match(h.sent[0].message, /^School B/);
});

test("update 97: a typed number is ignored - the code goes only to the number on record", async () => {
  const h = harness({ accounts: { "school:ADM7": STUDENT }, schoolOwn: { a: OWN_AT } });
  const r = await h.svc.request({ portal: "school", username: "ADM7", contact: "0799999999" });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(h.sent.length, 1);
  assert.strictEqual(R.phone9(h.sent[0].to), R.phone9(STUDENT.phone));
  assert.strictEqual(r.body.sentTo, R.maskPhone(STUDENT.phone));
});

test("update 97: no account -> a plain 404, nothing sent, nothing charged", async () => {
  const h = harness({ accounts: { "school:ADM7": STUDENT } });
  const r = await h.svc.request({ portal: "school", username: "nobody" });
  assert.strictEqual(r.status, 404);
  assert.strictEqual(r.body.code, "NO_ACCOUNT");
  assert.match(r.body.message, /couldn't find an account/);
  const t = await h.svc.request({ portal: "tdocs", username: "0700000000" });
  assert.match(t.body.message, /Teacher Docs/);
  assert.strictEqual(h.sent.length, 0);
  assert.deepStrictEqual(h.reserved, []);
});

test("update 97: one username in two schools -> choose the school, then the code is sent", async () => {
  const h = harness({ accounts: { "school:1024": { ...STUDENT, tenants: ["a", "b"] } }, schoolOwn: { a: OWN_AT } });
  const r = await h.svc.request({ portal: "school", username: "1024" });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.code, "CHOOSE_SCHOOL");
  assert.deepStrictEqual(r.body.schools.map((x) => x.key), ["a", "b"]);
  assert.strictEqual(h.sent.length, 0);
  const ok = await h.svc.request({ portal: "school", username: "1024", school: "a" });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(h.sent.length, 1);
});

test("an account with no phone on record is told to ask the school admin", async () => {
  const h = harness({ accounts: { "school:ADM8": { refuse: "There is no phone number on your account, so a code can't be sent. Ask the school admin to reset your password." } } });
  const r = await h.svc.request({ portal: "school", username: "ADM8", contact: "0712345678" });
  assert.strictEqual(r.status, 409);
  assert.match(r.body.message, /school admin/);
});

test("a second code within a minute is refused; five wrong codes end the code", async () => {
  const h = harness({ accounts: { "school:ADM7": STUDENT }, schoolOwn: { a: OWN_AT } });
  const r = await h.svc.request({ portal: "school", username: "ADM7", contact: "0712345678" });
  const again = await h.svc.request({ portal: "school", username: "ADM7", contact: "0712345678" });
  assert.strictEqual(again.status, 429);
  const code = h.codeOf();
  const wrong = code === "999999" ? "888888" : "999999";
  for (let i = 0; i < 5; i++) await h.svc.complete({ requestId: r.body.requestId, code: wrong, password: "abcdef1" });
  const late = await h.svc.complete({ requestId: r.body.requestId, code, password: "abcdef1" });
  assert.match(late.body.message, /Too many wrong codes/);
  assert.strictEqual(h.applied.length, 0);
});

test("a weak password is refused before the code is used up", async () => {
  const h = harness({ accounts: { "tdocs:0712345678": { source: "tdocs", ref: "4", phone: "0712345678", email: null } }, finance: FIN });
  const r = await h.svc.request({ portal: "tdocs", username: "0712345678" });
  const code = h.codeOf();
  const weak = await h.svc.complete({ requestId: r.body.requestId, code, password: "short" });
  assert.match(weak.body.message, /8 characters/);
  const ok = await h.svc.complete({ requestId: r.body.requestId, code, password: "longer123" });
  assert.strictEqual(ok.status, 200);
});

test("Doravo portals: Finance's gateway sends, Doravo pays, the cost is logged; no school SMS is touched", async () => {
  const h = harness({ accounts: { "live:0722111222": { source: "live", ref: "9", phone: "0722111222", email: null } }, finance: FIN });
  const r = await h.svc.request({ portal: "live", username: "0722111222" });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(h.sent[0].cfg.atApiKey, "DORAVOKEY");
  assert.match(h.sent[0].message, /^Doravo: /);
  assert.deepStrictEqual(h.reserved, []);
  const [row] = await h.platform.ledger({});
  assert.strictEqual(row.payer, "doravo");
  assert.strictEqual(row.cost, 0.8);
  assert.strictEqual(row.portal, "live");
  const t = await h.platform.totals();
  assert.strictEqual(t[0].all_cost, 0.8);
  assert.ok(r.body.requestId.startsWith("live.-."));
});

test("Doravo portals: Finance can switch codes off", async () => {
  const h = harness({ accounts: { "market:a@b.co": { source: "market", ref: "2", phone: null, email: "a@b.co" } }, finance: { ...FIN, platformOn: false } });
  const r = await h.svc.request({ portal: "market", username: "a@b.co" });
  assert.strictEqual(r.status, 503);
});

test("a contributor with only an email gets it by email at no cost", async () => {
  const h = harness({ accounts: { "market:a@b.co": { source: "market", ref: "2", phone: null, email: "a@b.co" } },
    finance: { ...FIN, emailHost: "smtp", emailUser: "u", emailPassword: "p" } });
  const r = await h.svc.request({ portal: "market", username: "a@b.co" });
  assert.strictEqual(r.body.channel, "email");
  assert.strictEqual((await h.platform.ledger({}))[0].cost, 0);
});

/* ---------------- the school account finder ---------------- */
function schoolDeps(rows) {
  const pools = {};
  const db = {
    listTenantKeys: () => ["default", "eregi"],
    getPool: async (t) => (pools[t] = pools[t] || { tenant: t }),
  };
  const loginLookup = {
    async findCandidates({ username, keys }) {
      return rows.filter((r) => r.username === username && keys.includes(r.tenant)).map((r) => ({ tenant: r.tenant, source: r.source, id: r.id, password: "x" }));
    },
    async loadAccount({ tenant, source, id }) { return rows.find((r) => r.tenant === tenant && r.source === source && r.id === id) || null; },
  };
  return { db, loginLookup, registry: null, isFinanceUsername: (u) => u === "finance.boss", parentSchools: async (p9) => (p9 === "712000111" ? [{ tenant: "eregi", pool: { tenant: "eregi" }, children: [{}] }] : []) };
}
const { schoolAccounts } = require("../services/passwordReset/accounts");

test("school finder: students match on their own phone; office staff on email; the master account and Finance never", async () => {
  const A = schoolAccounts(schoolDeps([
    { tenant: "eregi", source: "Students", id: 7, username: "ADM7", Phone: "0712345678" },
    { tenant: "default", source: "Users", id: 1, username: "admin", isMaster: 1, email: "owner@doravo.co.ke" },
    { tenant: "eregi", source: "Users", id: 2, username: "bursar", role: "sub_admin", email: "bursar@eregi.ac.ke" },
    { tenant: "eregi", source: "Users", id: 3, username: "clerk", role: "sub_admin", email: null },
    { tenant: "eregi", source: "Students", id: 8, username: "ADM8", Phone: null },
  ]));
  const s = await A.find({ username: "ADM7" });
  assert.strictEqual(s.status, "ok");
  assert.strictEqual(s.account.tenant, "eregi");
  assert.strictEqual(s.account.phoneOnly, true);
  assert.strictEqual(s.account.phone, "0712345678");
  assert.strictEqual((await A.find({ username: "admin" })).status, "none");
  assert.strictEqual((await A.find({ username: "finance.boss" })).status, "none");
  assert.strictEqual((await A.find({ username: "bursar" })).account.email, "bursar@eregi.ac.ke");
  assert.match((await A.find({ username: "clerk" })).message, /no email address/);
  assert.match((await A.find({ username: "ADM8" })).message, /no phone number/);
});

test("update 97 school finder: the same username in two schools -> choose; with the school -> that account", async () => {
  const A = schoolAccounts(schoolDeps([
    { tenant: "default", source: "Students", id: 3, username: "1024", Phone: "0711111111" },
    { tenant: "eregi", source: "Students", id: 9, username: "1024", Phone: "0722222222" },
  ]));
  const c = await A.find({ username: "1024" });
  assert.strictEqual(c.status, "choose");
  assert.deepStrictEqual(c.tenants.sort(), ["default", "eregi"]);
  const e = await A.find({ username: "1024", school: "eregi" });
  assert.strictEqual(e.status, "ok");
  assert.strictEqual(e.account.phone, "0722222222");
});

test("school finder: a parent is found by phone number in the schools where their children are", async () => {
  const A = schoolAccounts(schoolDeps([]));
  const p = await A.find({ username: "0712 000 111" });
  assert.strictEqual(p.status, "ok");
  assert.strictEqual(p.account.source, "Parents");
  assert.strictEqual(p.account.schools[0].tenant, "eregi");
  assert.strictEqual((await A.find({ username: "0712000111", contact: "0799999999" })).account.phone, "0712000111", "a typed number is ignored");
  assert.strictEqual((await A.find({ username: "0733000000" })).status, "none");
  assert.ok(A.passwordProblem({ source: "Parents", ref: "712000111" }, "1234"), "parents keep their own rules (not 1234)");
});

/* ---------------- HTTP: the public router and the Finance desk ---------------- */
async function serve(app, fn) {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}

test("public router: limits code requests per address", async () => {
  const { createPasswordResetRouter } = require("../routes/passwordReset");
  const app = express();
  app.use("/api/auth/forgot", createPasswordResetRouter({ service: { request: async () => ({ status: 200, body: { requestId: "x" } }), complete: async () => ({ status: 200, body: {} }) }, requestMax: 2 }));
  await serve(app, async (base) => {
    const post = () => fetch(`${base}/api/auth/forgot/request`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.strictEqual((await post()).status, 200);
    assert.strictEqual((await post()).status, 200);
    assert.strictEqual((await post()).status, 429);
  });
});

test("Finance desk: GET never returns a secret; PUT keeps a secret left blank; the test SMS is logged as a cost", async () => {
  const { createFinanceNotifyRouter } = require("../routes/financeNotify");
  const store = P.memoryStore();
  const sent = [];
  const app = express();
  app.use((req, _res, next) => { req.user = { username: "finance" }; next(); });
  app.use("/n", createFinanceNotifyRouter({ store, channels: { ...realNC, async sendSmsWith(x) { sent.push(x); return { ok: true }; } } }));
  await serve(app, async (base) => {
    const put = (b) => fetch(`${base}/n`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
    assert.strictEqual((await put({ atUsername: "doravo", atApiKey: "TOPSECRET", smsCost: 1.2 })).status, 200);
    assert.strictEqual((await put({ atUsername: "doravo", atApiKey: "" })).status, 200);
    const g = await (await fetch(`${base}/n`)).json();
    assert.ok(!JSON.stringify(g).includes("TOPSECRET"));
    assert.strictEqual(g.settings.atApiKeySet, true);
    assert.strictEqual(g.updatedBy, "finance");
    assert.strictEqual((await put({ smsCost: 500 })).status, 400);
    const t = await fetch(`${base}/n/test`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ channel: "sms", to: "0712345678" }) });
    assert.strictEqual(t.status, 200);
    assert.strictEqual(sent[0].cfg.atApiKey, "TOPSECRET");
    const l = await (await fetch(`${base}/n/ledger?payer=doravo`)).json();
    assert.strictEqual(l.rows[0].cost, 1.2);
    assert.strictEqual(l.rows[0].portal, "test");
  });
});

/* ---------------- wiring, licensing and the settings cache ---------------- */
test("server: forgot password is public under /api/auth/forgot; Finance settings sit behind financeOnly", () => {
  const server = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  assert.ok(server.indexOf('app.use("/api/auth/forgot"') > 0 && server.indexOf('app.use("/api/auth/forgot"') < server.indexOf('app.use("/api/auth", authRoutes)'));
  const fin = fs.readFileSync(path.join(__dirname, "../routes/finance.js"), "utf8");
  assert.ok(fin.indexOf('router.use("/notify-settings"') > fin.indexOf("router.use(protect, financeOnly)"));
});

test("licensing: every Academics API answers 403 MODULE_NOT_LICENSED when Academics is off", () => {
  const server = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  assert.match(server, /app\.use\(\["\/api\/marks", "\/api\/progress-reports"\], moduleGate\("academics"\)\)/);
  for (const m of ["/api/assessments", "/api/report-notes", "/api/competencies", "/api/cbet-marks", "/api/prof-docs"]) {
    const line = server.split("\n").find((l) => l.startsWith(`app.use("${m}"`));
    assert.ok(line && line.includes('moduleGate("academics")'), m);
  }
  // the gate is mounted before the inline /api/marks routes
  assert.ok(server.indexOf('moduleGate("academics"))') < server.indexOf('app.get("/api/marks/'));
  const { MODULE_DEFS } = require("../utils/moduleRegistry");
  assert.ok(MODULE_DEFS.academics, "academics is a module");
  const pd = (MODULE_DEFS.academics.features || []).find((f) => f.key === "profdocs");
  assert.ok(pd && (pd.api || []).includes("/api/prof-docs"), "professional documents can be switched off on their own");
});

test("licensing: every module except core can be switched off on its own", () => {
  const keys = Object.keys(require("../utils/moduleRegistry").MODULE_DEFS).filter((k) => k !== "core");
  for (const k of ["exams", "lms", "attendance", "fees", "boarding", "council", "practicum", "timetable", "guides", "website",
    "academics", "parents", "care", "library", "stores", "visitors", "idcards", "live"]) assert.ok(keys.includes(k), k);
});

test("notification settings cache: two schools never share each other's SMS settings", async () => {
  const store = require("../utils/notificationSettingsStore");
  const mk = (who) => ({ request: () => ({ input() { return this; }, async query(q) { return /SELECT/.test(q) ? { recordset: [{ atUsername: who }] } : { recordset: [] }; } }) });
  const a = mk("school-a");
  const b = mk("school-b");
  assert.strictEqual((await store.getRawSettings(a)).atUsername, "school-a");
  assert.strictEqual((await store.getRawSettings(b)).atUsername, "school-b");
  assert.strictEqual((await store.getRawSettings(a)).atUsername, "school-a");
});
