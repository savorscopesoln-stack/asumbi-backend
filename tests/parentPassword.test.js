/* Update 92: PARENTS SIGN IN ON THE NORMAL SIGN-IN PAGE with their phone number and a password.
   - 1234 until they choose their own; they MUST choose one before anything else (403 PARENT_MUST_CHANGE).
   - Only when no staff / student account matched; the answer never says whether the number exists.
   - 10 wrong passwords lock the number for 30 minutes; the office resets a parent to 1234.
   - Changing the password signs other devices out and returns a fresh token.
   - The old code-in-the-child's-account sign-in is gone. */
const fs = require("fs");
const path = require("path");
const bcrypt = require("bcrypt");
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeRes } = require("./helpers/mockPool");
suite("parentPassword.test.js");

process.env.JWT_SECRET = process.env.JWT_SECRET || "abcdefghijklmnopqrstuvwxyz0123456789";
const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const I = require("../services/parents/identity");
const PW = require("../services/parents/password");
const A = require("../middleware/parentAuth");

const NOW = Date.UTC(2026, 10, 30, 12, 0);
const KID = { id: 7, name: "Achieng Otieno", admissionNo: "A7", studentClass: "Form 2 East", parent_name: "Mary Otieno", relation: "Mother" };

/* one school's pool with one parent_accounts row (or none) */
function school(tenant, acc) {
  const state = { acc: acc ? { id: 31, name: "Mary Otieno", fail_count: 0, locked_until: null, password_hash: null, must_change: null, ...acc } : null };
  const m = makeMockPool([
    ["IF NOT EXISTS (SELECT 1 FROM parent_accounts WHERE phone9 = @p)", () => {
      if (!state.acc) state.acc = { id: 31, name: "Mary Otieno", fail_count: 0, locked_until: null, password_hash: null, must_change: null };
      return [state.acc];
    }],
    ["UPDATE parent_accounts SET fail_count = @f, locked_until = @u", (i) => { state.acc.fail_count = i.f; state.acc.locked_until = i.u; return []; }],
    ["UPDATE parent_accounts SET last_seen_at = @t", () => [{ id: 31, name: "Mary Otieno" }]],
    ["UPDATE parent_accounts SET fail_count = 0, locked_until = NULL WHERE id = @id", () => []],
    ["FROM SchoolSettings", () => [{ schoolName: tenant === "a" ? "Asumbi Girls" : "Other School" }]],
  ]);
  return { tenant, pool: m.pool, log: m.log, children: [KID], state };
}
const depsFor = (schools) => ({ schoolsFor: async () => schools });

test("looksLikePhone: phone numbers yes; usernames and admission numbers no", () => {
  for (const u of ["0712345678", "+254712345678", "0712 345 678", "254-712-345-678", "(0712) 345678"]) assert.ok(PW.looksLikePhone(u), u);
  for (const u of ["admin", "jane.w", "12345", "ADM/2024/7", "0712345678x", "", null]) assert.ok(!PW.looksLikePhone(u), String(u));
});

test("passwordProblem: at least 4 characters, not 1234, not the phone number", () => {
  assert.ok(PW.passwordProblem("12", "712345678"));
  assert.ok(/other than 1234/.test(PW.passwordProblem("1234", "712345678")));
  assert.ok(/phone number/.test(PW.passwordProblem("0712345678", "712345678")));
  assert.strictEqual(PW.passwordProblem("mary2026", "712345678"), null);
  assert.strictEqual(PW.passwordProblem("4321", "712345678"), null);
});

test("sign in: 1234 works for a parent with no password yet; a session per school; must change", async () => {
  const a = school("a", null), b = school("b", null);
  const r = await PW.passwordSignIn({ phone: "+254 712 345 678", password: "1234", now: NOW, deps: depsFor([a, b]) });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.parent, true);
  assert.strictEqual(r.body.mustChangePassword, true);
  assert.deepStrictEqual(r.body.sessions.map((s) => s.tenant), ["a", "b"]);
  const d = I.verifyParentToken(r.body.sessions[0].token);
  assert.strictEqual(d.typ, "parent"); assert.strictEqual(d.p9, "712345678"); assert.strictEqual(d.tenant, "a"); assert.strictEqual(d.pid, 31);
  assert.deepStrictEqual(r.body.sessions[0].children.map((c) => c.id), [7]);
  assert.strictEqual(r.body.sessions[0].school.name, "Asumbi Girls");
});

test("sign in: with their own password, 1234 no longer works; a wrong password counts", async () => {
  const hash = await bcrypt.hash("mary2026", 4);
  const ok = await PW.passwordSignIn({ phone: "0712345678", password: "mary2026", now: NOW, deps: depsFor([school("a", { password_hash: hash, must_change: false })]) });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.mustChangePassword, false);
  const a = school("a", { password_hash: hash, must_change: false });
  const old = await PW.passwordSignIn({ phone: "0712345678", password: "1234", now: NOW, deps: depsFor([a]) });
  assert.strictEqual(old.status, 401);
  assert.strictEqual(old.body.message, "Invalid username or password");
  assert.strictEqual(a.state.acc.fail_count, 1);
});

test("sign in: an unknown number gets the same answer as a wrong password", async () => {
  const r = await PW.passwordSignIn({ phone: "0799000111", password: "1234", now: NOW, deps: depsFor([]) });
  assert.strictEqual(r.status, 401);
  assert.strictEqual(r.body.message, "Invalid username or password");
  assert.strictEqual((await PW.passwordSignIn({ phone: "12", password: "1234", now: NOW, deps: depsFor([]) })).status, 401);
});

test("sign in: 10 wrong passwords lock the number for 30 minutes (even the right password)", async () => {
  const a = school("a", { fail_count: 9 });
  const tenth = await PW.passwordSignIn({ phone: "0712345678", password: "0000", now: NOW, deps: depsFor([a]) });
  assert.strictEqual(tenth.status, 429);
  assert.strictEqual(new Date(a.state.acc.locked_until).getTime(), NOW + PW.LOCK_MS);
  const right = await PW.passwordSignIn({ phone: "0712345678", password: "1234", now: NOW + 60000, deps: depsFor([a]) });
  assert.strictEqual(right.status, 429);
  const later = await PW.passwordSignIn({ phone: "0712345678", password: "1234", now: NOW + PW.LOCK_MS + 1000, deps: depsFor([a]) });
  assert.strictEqual(later.status, 200);
});

test("change password: forced (still 1234) needs no current password; saved hashed; other devices signed out; fresh token", async () => {
  const m = makeMockPool([
    ["SELECT TOP 1 id, name, password_hash, must_change, fail_count, locked_until FROM parent_accounts WHERE phone9 = @p", () => [{ id: 31, password_hash: null, must_change: null }]],
    ["UPDATE parent_accounts SET password_hash = @h", () => []],
  ]);
  const parent = { id: 31, p9: "712345678" };
  assert.strictEqual((await PW.changePassword(m.pool, parent, { password: "1234" }, NOW, "a")).status, 400);
  const out = await PW.changePassword(m.pool, parent, { password: "mary2026" }, NOW, "a");
  assert.strictEqual(out.status, 200);
  const up = m.log.find((l) => l.matched === "UPDATE parent_accounts SET password_hash = @h");
  assert.ok(await bcrypt.compare("mary2026", up.inputs.h));
  assert.ok(up.sql.includes("must_change = 0") && up.sql.includes("revoked_at = @r"));
  const d = I.verifyParentToken(out.body.token);
  assert.ok(d.iat * 1000 >= new Date(up.inputs.r).getTime(), "the fresh token outlives the sign-out");
  assert.strictEqual(d.tenant, "a");
});

test("change password: with their own password the current one must be right", async () => {
  const hash = await bcrypt.hash("mary2026", 4);
  const m = makeMockPool([
    ["SELECT TOP 1 id, name, password_hash, must_change, fail_count, locked_until FROM parent_accounts WHERE phone9 = @p", () => [{ id: 31, password_hash: hash, must_change: false }]],
    ["UPDATE parent_accounts SET password_hash = @h", () => []],
  ]);
  const parent = { id: 31, p9: "712345678" };
  const wrong = await PW.changePassword(m.pool, parent, { current: "nope", password: "newpass1" }, NOW);
  assert.strictEqual(wrong.status, 400);
  assert.ok(/current password/.test(wrong.body.message));
  assert.strictEqual((await PW.changePassword(m.pool, parent, { current: "mary2026", password: "newpass1" }, NOW)).status, 200);
});

test("guard: a parent still on 1234 can only change the password (403 PARENT_MUST_CHANGE elsewhere)", async () => {
  const token = I.signParentToken({ pid: 31, p9: "712345678", tenant: "a" });
  const pool = (acc) => makeMockPool([
    ["FROM parent_accounts WHERE id = @id AND phone9 = @p", () => [{ id: 31, phone9: "712345678", name: "Mary", revoked_at: null, last_seen_at: new Date(), ...acc }]],
    ["FROM student_admission_details d JOIN Students s", () => [{ id: 7, name: "Achieng", status: "active", guardian1_name: "Mary", which: 1 }]],
  ]).pool;
  const run = async (acc, deps = {}) => {
    const g = A.protectParent({ getSettings: async () => ({ portal_on: true, messages_on: true }), ...deps });
    const res = makeRes(); let nexted = false;
    const req = { headers: { authorization: `Bearer ${token}` }, tenant: "a", pool: pool(acc), params: {} };
    await g(req, res, () => { nexted = true; });
    return { res, nexted, req };
  };
  const blocked = await run({ password_hash: null });
  assert.strictEqual(blocked.res.statusCode, 403);
  assert.strictEqual(blocked.res.body.code, "PARENT_MUST_CHANGE");
  const reset = await run({ password_hash: "x", must_change: true });
  assert.strictEqual(reset.res.body.code, "PARENT_MUST_CHANGE");
  const allowed = await run({ password_hash: null }, { allowMustChange: true });
  assert.ok(allowed.nexted);
  assert.strictEqual(allowed.req.parent.must_change, true);
  assert.ok((await run({ password_hash: "x", must_change: false })).nexted);
});

test("office: look up a number and reset it to 1234 (must change again, signed out, unlocked)", async () => {
  const m = makeMockPool([
    ["FROM student_admission_details d JOIN Students s", (i) => (i.p === "712345678" ? [{ id: 7, name: "Achieng", studentClass: "Form 2 East", status: "active", guardian1_name: "Mary", guardian1_relationship: "Mother", which: 1 }] : [])],
    ["IF NOT EXISTS (SELECT 1 FROM parent_accounts WHERE phone9 = @p)", () => [{ id: 31, password_hash: "x", must_change: false }]],
    ["SELECT TOP 1 id, name, password_hash, must_change, fail_count, locked_until FROM parent_accounts WHERE phone9 = @p", () => [{ id: 31, password_hash: "x", must_change: false, locked_until: new Date(NOW + 60000) }]],
    ["SELECT last_seen_at, password_set_at FROM parent_accounts", () => [{ last_seen_at: new Date(NOW - 86400000) }]],
    ["UPDATE parent_accounts SET password_hash = NULL, must_change = 1", () => []],
  ]);
  const st = await PW.accountStatus(m.pool, "0712 345 678", NOW);
  assert.strictEqual(st.status, 200);
  assert.strictEqual(st.body.state, "locked");
  assert.strictEqual(st.body.children[0].name, "Achieng");
  assert.strictEqual((await PW.accountStatus(m.pool, "0799000111", NOW)).status, 404);
  assert.strictEqual((await PW.accountStatus(m.pool, "abc", NOW)).status, 400);
  const r = await PW.resetToDefault(m.pool, "0712345678", NOW);
  assert.strictEqual(r.status, 200);
  assert.ok(/1234/.test(r.body.message));
  const up = m.log.find((l) => l.matched === "UPDATE parent_accounts SET password_hash = NULL, must_change = 1");
  assert.ok(up.sql.includes("locked_until = NULL") && up.sql.includes("revoked_at = @t"));
});

test("wiring: the normal sign-in tries parents only for a phone number with no staff/student match; routes; schema", () => {
  const auth = read("routes/auth.js");
  assert.ok(auth.includes("if (found.status === 401 && PW.looksLikePhone(username))"));
  assert.ok(auth.indexOf("PW.looksLikePhone(username)") > auth.indexOf("LL.signInLookup("), "staff / students first");
  const portal = read("routes/parentPortal.js");
  assert.ok(portal.includes('router.post("/auth/password", passwordGuard'));
  assert.ok(portal.includes("protectParent({ allowMustChange: true })"));
  assert.ok(!portal.includes("/auth/request-code") && !portal.includes("/student-codes"));
  const office = read("routes/parentOffice.js");
  assert.ok(office.includes('router.get("/parent-account", scoped, office'));
  assert.ok(office.includes('router.post("/parent-account/reset", scoped, office'));
  const schema = read("utils/ensureSchema.js");
  for (const c of ["password_hash", "must_change", "password_set_at", "fail_count", "locked_until"]) assert.ok(schema.includes(`["${c}", `), c);
  assert.strictEqual(PW.DEFAULT_PASSWORD, "1234");
  assert.ok(!("requestCode" in I) && !("verifyCode" in I) && !("studentCodes" in I));
});
