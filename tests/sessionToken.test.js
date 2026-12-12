/* Update 8 — the installed "light app": 30-day sliding sign-in for students and teachers only,
   and "confirm it's you" (auth_time) before critical actions or any change after 12 hours. */
const { suite, test, assert } = require("./helpers/tinytest");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcrypt");
const ST = require("../utils/sessionToken");
const { protect } = require("../middleware/authMiddleware");
const { makeMockPool } = require("./helpers/mockPool");

suite("sessionToken.test.js");

const SECRET = () => process.env.JWT_SECRET || "doravo_core_secret";
const now = () => Math.floor(Date.now() / 1000);
const H = 3600;
const res = () => { const r = { statusCode: 200 }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
const handlersOf = (router, method, path) => {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
  assert.ok(layer, `${method} ${path} exists`);
  return layer.route.stack.map((s) => s.handle);
};
// run route handlers in order, skipping the first `skip` (protect) like an already-authenticated request
async function run(handlers, req, skip = 1) {
  const out = res();
  for (const h of handlers.slice(skip)) {
    let nextCalled = false;
    await h(req, out, () => { nextCalled = true; });
    if (!nextCalled) break;
  }
  return out;
}
const runProtect = (token, method, url) => new Promise((resolve) => {
  const req = { method, originalUrl: url, headers: { authorization: `Bearer ${token}` } };
  const out = res();
  const origJson = out.json;
  out.json = (b) => { origJson(b); resolve({ next: false, res: out, req }); return out; };
  protect(req, out, () => resolve({ next: true, res: out, req }));
});

test("students and teachers get a 30-day token; admins and finance keep 1 day; auth_time is stamped", () => {
  for (const [role, days] of [["student", 30], ["teacher", 30], ["admin", 1], ["sub_admin", 1], ["module_admin", 1], ["finance", 1]]) {
    const d = jwt.verify(ST.signSession({ id: 1, role, username: "u" }), SECRET());
    assert.strictEqual(d.exp - d.iat, days * 24 * H, role);
    assert.ok(Math.abs(d.auth_time - now()) <= 2, `${role} auth_time = now`);
  }
});

test("a refreshed token keeps the original auth_time and never copies iat / exp from the old claims", () => {
  const old = now() - 5 * H;
  const d = jwt.verify(ST.signSession({ id: 2, role: "student", iat: 1, exp: 2, auth_time: 3 }, { authTime: old }), SECRET());
  assert.strictEqual(d.auth_time, old);
  assert.ok(d.exp > now() + 29 * 24 * H);
  assert.strictEqual(ST.authTimeOf({ iat: 77 }), 77, "older tokens fall back to iat");
});

test("12-hour rule: a student / teacher write after 12 h needs a confirmation; reads, admins and exam sessions never do", () => {
  const stale = now() - 13 * H, fresh = now() - 2 * H;
  const chk = (user, method, url) => ST.staleCheck({ user, method, originalUrl: url });
  assert.strictEqual(chk({ role: "student", auth_time: stale }, "POST", "/api/leave-outs")?.code, "REAUTH_REQUIRED");
  assert.strictEqual(chk({ role: "teacher", auth_time: stale }, "PUT", "/api/attendance/5")?.reason, "stale");
  assert.strictEqual(chk({ role: "student", auth_time: stale }, "GET", "/api/student/marks"), null, "reading is never blocked");
  assert.strictEqual(chk({ role: "student", auth_time: fresh }, "POST", "/api/leave-outs"), null);
  assert.strictEqual(chk({ role: "admin", auth_time: stale }, "POST", "/api/students"), null, "admins keep their rules");
  assert.strictEqual(chk({ role: "student", examOnly: true, auth_time: stale }, "POST", "/api/leave-outs"), null);
  for (const url of ["/api/auth/reauth", "/api/auth/passkey/reauth/verify", "/api/auth/refresh", "/api/e-assessments/9/autosave",
    "/api/e-assessments/submit", "/api/e-assessments/exam-session/heartbeat", "/api/notifications/4/read", "/api/notifications/read-all", "/api/offline-exams/sync"]) {
    assert.strictEqual(chk({ role: "student", auth_time: stale }, "POST", url), null, url);
  }
});

test("protect: a 13-hour-old student session can read but a write gets 401 REAUTH_REQUIRED (not a sign-out)", async () => {
  const t = ST.signSession({ id: 4, role: "student", username: "s", source: "Students", tenant: "default" }, { authTime: now() - 13 * H });
  const r1 = await runProtect(t, "GET", "/api/leave-outs/student");
  assert.strictEqual(r1.next, true);
  assert.ok(r1.req.user.auth_time > 0);
  const r2 = await runProtect(t, "POST", "/api/leave-outs");
  assert.strictEqual(r2.next, false);
  assert.strictEqual(r2.res.statusCode, 401);
  assert.strictEqual(r2.res.body.code, "REAUTH_REQUIRED");
});

test("critical actions: fees / vote / phone-email need a confirmation in the last 15 min, marks in the last hour", () => {
  const go = (mw, user) => { const out = res(); let n = false; mw({ user }, out, () => { n = true; }); return { n, out }; };
  const vote = ST.requireRecentAuth("vote");
  const marks = ST.requireRecentAuth("marks", { within: ST.MARKS_WINDOW_S });
  assert.strictEqual(go(vote, { role: "student", auth_time: now() - 60 }).n, true);
  const r = go(vote, { role: "student", auth_time: now() - 20 * 60 });
  assert.strictEqual(r.n, false); assert.strictEqual(r.out.statusCode, 401);
  assert.deepStrictEqual([r.out.body.code, r.out.body.reason, r.out.body.action], ["REAUTH_REQUIRED", "critical", "vote"]);
  assert.strictEqual(go(marks, { role: "teacher", auth_time: now() - 40 * 60 }).n, true, "marks: one confirmation per sitting");
  assert.strictEqual(go(marks, { role: "teacher", auth_time: now() - 70 * 60 }).n, false);
  assert.strictEqual(go(marks, { role: "admin", auth_time: now() - 20 * H }).n, true, "admins: unchanged");
});

test("the critical routes carry the check (fees, vote, phone / email change, every marks save)", () => {
  const has = (router, method, path) => handlersOf(router, method, path).some((h) => String(h).includes("ageOf(u)"));
  const fees = require("../routes/studentFees")({ auth: { protect: (q, s, n) => n(), authorize: () => (q, s, n) => n(), requirePage: () => (q, s, n) => n(), studentOnly: (q, s, n) => n(), studentStrict: (q, s, n) => n() } });
  assert.ok(has(fees, "post", "/me/pay/mpesa") && has(fees, "post", "/me/pay/card"), "fees");
  assert.ok(has(require("../routes/studentCouncil"), "post", "/student/elections/:id/vote"), "vote");
  assert.ok(has(require("../routes/profileChangeRequests"), "post", "/"), "phone / email");
  const ea = require("../routes/eAssessments");
  assert.ok(has(ea, "post", "/save-marking") && has(ea, "post", "/save-marking/bulk"), "online marking");
  assert.ok(has(require("../routes/paperMarks"), "put", "/papers/:sessionId/classes/:classId"), "paper marks");
  // update 70: the marks sheet saves through POST /api/marks/save (server.js); the unused copy in routes/assessments is gone
  const srv = require("fs").readFileSync(require("path").join(__dirname, "../server.js"), "utf8");
  assert.ok(/app\.post\("\/api\/marks\/save", protect, requirePage\("Marks"\), require\("\.\/utils\/sessionToken"\)\.requireRecentAuth\("marks"/.test(srv), "marks sheet");
  assert.ok(!require("../routes/assessments").stack.some((l) => l.route && l.route.path === "/marks/save"), "no second marks route");
  assert.ok(has(require("../routes/cbetMarks"), "put", "/") && has(require("../routes/competencies"), "put", "/"), "CBET + competencies");
});

const authRouter = require("../routes/auth");

test("POST /auth/refresh: students / teachers get a fresh 30-day token with the SAME auth_time; others are refused", async () => {
  const { pool } = makeMockPool([["FROM Students WHERE id = @id", () => [{ id: 4, profileCompleted: 1, mustChangePassword: 0 }]]]);
  const at = now() - 6 * H;
  const r = await run(handlersOf(authRouter, "post", "/refresh"), { pool, user: { id: 4, role: "student", username: "s", source: "Students", tenant: "default", permissions: [], auth_time: at } });
  assert.strictEqual(r.statusCode, 200);
  const d = jwt.verify(r.body.token, SECRET());
  assert.strictEqual(d.auth_time, at);
  assert.strictEqual(d.exp - d.iat, 30 * 24 * H);
  const a = await run(handlersOf(authRouter, "post", "/refresh"), { pool, user: { id: 1, role: "admin", source: "Users", auth_time: at } });
  assert.strictEqual(a.statusCode, 403);
  const { pool: empty } = makeMockPool([]);
  const gone = await run(handlersOf(authRouter, "post", "/refresh"), { pool: empty, user: { id: 9, role: "teacher", source: "Teachers", auth_time: at } });
  assert.strictEqual(gone.statusCode, 401, "a deleted account cannot keep refreshing");
});

test("POST /auth/refresh: a password change / reset ends the 30-day sign-in on other phones (pwv)", async () => {
  const { pwvOf } = require("../utils/sessionToken");
  const oldHash = "$2b$10$oldoldoldoldoldoldoldoOLDhashvalue0000000000000000000", newHash = "$2b$10$newnewnewnewnewnewnewnNEWhashvalue0000000000000000000";
  assert.ok(pwvOf(oldHash) && pwvOf(oldHash) !== pwvOf(newHash) && pwvOf(oldHash).length === 12);
  assert.strictEqual(pwvOf(""), undefined);
  assert.ok(!pwvOf(oldHash).includes(oldHash.slice(7, 19)), "the digest does not contain the stored hash");
  const { pool } = makeMockPool([["FROM Students WHERE id = @id", () => [{ id: 4, profileCompleted: 1, mustChangePassword: 0, password: newHash }]]]);
  const user = { id: 4, role: "student", username: "s", source: "Students", tenant: "default", permissions: [], auth_time: now() - H };
  const stale = await run(handlersOf(authRouter, "post", "/refresh"), { pool, user: { ...user, pwv: pwvOf(oldHash) } });
  assert.strictEqual(stale.statusCode, 401);
  assert.strictEqual(stale.body.code, "PASSWORD_CHANGED");
  const same = await run(handlersOf(authRouter, "post", "/refresh"), { pool, user: { ...user, pwv: pwvOf(newHash) } });
  assert.strictEqual(same.statusCode, 200);
  assert.strictEqual(jwt.verify(same.body.token, SECRET()).pwv, pwvOf(newHash));
  const legacy = await run(handlersOf(authRouter, "post", "/refresh"), { pool, user });
  assert.strictEqual(legacy.statusCode, 200, "a token from before this update is not signed out");
  assert.strictEqual(jwt.verify(legacy.body.token, SECRET()).pwv, pwvOf(newHash), "and picks up the fingerprint");
  const { signSession } = require("../utils/sessionToken");
  assert.ok(!("pwv" in jwt.verify(signSession({ id: 1, role: "admin", pwv: undefined }), SECRET())), "undefined claims are not written");
});

test("POST /auth/reauth: right password -> new auth_time; wrong -> 400 (not 401); 10 wrong -> 429", async () => {
  const hash = await bcrypt.hash("secret1", 4);
  const { pool } = makeMockPool([["FROM Teachers WHERE id = @id", () => [{ id: 7, password: hash }]]]);
  const user = { id: 7, role: "teacher", username: "t", source: "Teachers", tenant: "rt", permissions: [], auth_time: now() - 20 * H };
  const h = handlersOf(authRouter, "post", "/reauth");
  const ok = await run(h, { pool, user, body: { password: "secret1" }, headers: {} });
  assert.strictEqual(ok.statusCode, 200);
  assert.ok(Math.abs(jwt.verify(ok.body.token, SECRET()).auth_time - now()) <= 2);
  const bad = await run(h, { pool, user, body: { password: "nope" }, headers: {} });
  assert.strictEqual(bad.statusCode, 400, "a wrong password must not look like a dead session");
  assert.strictEqual(bad.body.code, "WRONG_PASSWORD");
  for (let i = 0; i < 9; i++) await run(h, { pool, user, body: { password: "nope" }, headers: {} });
  const locked = await run(h, { pool, user, body: { password: "secret1" }, headers: {} });
  assert.strictEqual(locked.statusCode, 429);
  authRouter._loginFails.clear();
});

test("POST /auth/recent-auth (official report download): fresh -> ok, older than 15 min -> REAUTH_REQUIRED", async () => {
  const h = handlersOf(authRouter, "post", "/recent-auth");
  const ok = await run(h, { user: { role: "student", auth_time: now() - 60 }, body: { action: "download_report" } });
  assert.deepStrictEqual(ok.body, { ok: true });
  const no = await run(h, { user: { role: "student", auth_time: now() - 30 * 60 }, body: { action: "download_report" } });
  assert.strictEqual(no.statusCode, 401);
  assert.strictEqual(no.body.action, "download_report");
});

test("passkey re-auth: a challenge issued to another account is refused", async () => {
  const pk = require("../routes/passkey");
  const h = handlersOf(pk, "post", "/reauth/verify");
  process.env.WEBAUTHN_ORIGINS = "https://app.example.test";
  const challengeToken = jwt.sign({ purpose: "reauth", ch: "x", sid: 99, src: "Students", tn: "default" }, SECRET(), { expiresIn: "5m" });
  const r = await run(h, { headers: { origin: "https://app.example.test" }, user: { id: 4, role: "student", source: "Students", tenant: "default" }, body: { challengeToken, response: { id: "c" } } });
  assert.strictEqual(r.statusCode, 400);
  delete process.env.WEBAUTHN_ORIGINS;
});
