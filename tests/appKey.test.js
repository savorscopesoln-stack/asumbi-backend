/* Update 77 — fingerprint / face sign-in in the Android app (utils/appKey.js, routes/appKey.js) and the shared
   password-less login rules (utils/loginSession.js), plus website passkeys keeping app keys out. */
const { suite, test, assert } = require("./helpers/tinytest");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const AK = require("../utils/appKey");
const { buildLogin } = require("../utils/loginSession");

suite("appKey.test.js");

const SECRET = () => process.env.JWT_SECRET || "doravo_core_secret";
const res = () => { const r = { statusCode: 200 }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
const handlersOf = (router, method, p) => {
  const layer = router.stack.find((l) => l.route && l.route.path === p && l.route.methods[method]);
  assert.ok(layer, `${method} ${p} exists`);
  return layer.route.stack.map((s) => s.handle);
};
async function run(handlers, req, skip = 1) {
  const out = res();
  for (const h of handlers.slice(skip)) { let next = false; await h(req, out, () => { next = true; }); if (!next) break; }
  return out;
}
/* a phone key: P-256, public key as X.509 SPKI DER, signatures DER — what Android Keystore gives */
const phone = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    pub: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    sign: (purpose, ch) => crypto.sign("sha256", Buffer.from(AK.message(purpose, ch)), privateKey).toString("base64"),
  };
};

test("a phone signature is accepted only for its own purpose and challenge", () => {
  const p = phone();
  const ch = AK.newChallenge();
  const sig = p.sign("login", ch);
  assert.strictEqual(AK.verifySignature(p.pub, "login", ch, sig), true);
  assert.strictEqual(AK.verifySignature(p.pub, "register", ch, sig), false, "a login signature cannot turn a key on");
  assert.strictEqual(AK.verifySignature(p.pub, "reauth", ch, sig), false);
  assert.strictEqual(AK.verifySignature(p.pub, "login", ch + "x", sig), false);
  assert.strictEqual(AK.verifySignature(phone().pub, "login", ch, sig), false, "another phone's key");
  assert.strictEqual(AK.verifySignature(p.pub, "login", ch, ""), false);
  assert.strictEqual(AK.verifySignature("not a key", "login", ch, sig), false);
});

test("only P-256 public keys are taken", () => {
  const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 1024 }).publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const p384 = crypto.generateKeyPairSync("ec", { namedCurve: "secp384r1" }).publicKey.export({ format: "der", type: "spki" }).toString("base64");
  assert.strictEqual(AK.readPublicKey(rsa), null);
  assert.strictEqual(AK.readPublicKey(p384), null);
  assert.ok(AK.readPublicKey(phone().pub));
});

test("key ids, credential ids and one-time challenges", () => {
  assert.ok(AK.validKeyId("abcdefghijklmnopqrstuvwx"));
  assert.ok(!AK.validKeyId("short"));
  assert.ok(!AK.validKeyId("has spaces in it here!!"));
  assert.strictEqual(AK.credentialIdOf("abc"), "app:abc");
  assert.ok(AK.isAppCredential("app:abc") && !AK.isAppCredential("AbCdEf"));
  const ch = AK.newChallenge();
  assert.strictEqual(AK.useChallengeOnce(ch), true);
  assert.strictEqual(AK.useChallengeOnce(ch), false, "a copied signature cannot be sent again");
});

const deps = (over = {}) => ({
  registry: { isLocked: () => false, isMini: () => false },
  billing: { billing: () => ({ stateOf: async () => ({ stage: "ok" }) }), loginDecision: () => null },
  getPool: async () => ({}),
  ...over,
});

test("password-less login: the same rules as the password login", async () => {
  const st = { id: 7, username: "s1", name: "Amina", profileCompleted: 1, password: "$2b$10$abc" };
  const ok = await buildLogin({ tenant: "default", source: "Students", user: st }, deps());
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.user.role, "student");
  const d = jwt.verify(ok.body.token, SECRET());
  assert.strictEqual(d.id, 7);
  assert.strictEqual(d.role, "student");

  const fin = await buildLogin({ tenant: "default", source: "Users", user: { id: 1, role: "finance" } }, deps());
  assert.strictEqual(fin.status, 403);
  const must = await buildLogin({ tenant: "default", source: "Teachers", user: { id: 2, mustChangePassword: 1 } }, deps());
  assert.strictEqual(must.status, 403);
  assert.strictEqual(must.body.code, "MUST_CHANGE_PASSWORD");
  const none = await buildLogin({ tenant: "default", source: "Students", user: null }, deps());
  assert.strictEqual(none.status, 401);

  const sub = await buildLogin({ tenant: "default", source: "Users", user: { id: 3, role: "sub_admin", permissions: "[\"/Marks\"]" } }, deps());
  assert.deepStrictEqual(sub.body.user.permissions, ["/Marks"]);
});

test("password-less login: an ended demo and an unpaid subscription stop it like the password login", async () => {
  const ended = deps({ registry: { isLocked: () => true, lockNote: () => "This demo school has ended.", isMini: () => true } });
  const t = await buildLogin({ tenant: "demo1", source: "Teachers", user: { id: 4 } }, ended);
  assert.strictEqual(t.status, 403);
  assert.strictEqual(t.body.code, "DEMO_ENDED");
  const admin = await buildLogin({ tenant: "demo1", source: "Users", user: { id: 5, role: "admin" } }, ended);
  assert.strictEqual(admin.status, 200);
  assert.strictEqual(admin.body.user.demoEnded, true);

  const unpaid = deps({ billing: { billing: () => ({ stateOf: async () => ({ stage: "paused" }) }), loginDecision: () => ({ status: 402, code: "BILLING_PAUSED", message: "Paused" }) } });
  const s = await buildLogin({ tenant: "x", source: "Students", user: { id: 6 } }, unpaid);
  assert.strictEqual(s.status, 402);
  assert.strictEqual(s.body.code, "BILLING_PAUSED");
});

test("app-key routes: challenges are checked before anything is looked up", async () => {
  const r = require("../routes/appKey");
  // a turn-on challenge made for another account is refused
  const other = jwt.sign({ purpose: "appreg", ch: "x", sid: 99, src: "Students", tn: "default" }, SECRET(), { expiresIn: "5m" });
  const reg = await run(handlersOf(r, "post", "/register/verify"), { user: { id: 4, role: "student", source: "Students", tenant: "default" }, body: { challengeToken: other } });
  assert.strictEqual(reg.statusCode, 400);
  // a login challenge cannot be used to confirm it's you, and the other way round
  const login = jwt.sign({ purpose: "applogin", ch: "x" }, SECRET(), { expiresIn: "5m" });
  const re = await run(handlersOf(r, "post", "/reauth/verify"), { user: { id: 4, role: "student", source: "Students", tenant: "default" }, body: { challengeToken: login } });
  assert.strictEqual(re.statusCode, 400);
  const reauthTok = jwt.sign({ purpose: "appreauth", ch: "x", sid: 4, src: "Students", tn: "default" }, SECRET(), { expiresIn: "5m" });
  const li = await run(handlersOf(r, "post", "/login/verify"), { headers: {}, body: { challengeToken: reauthTok, keyId: "abcdefghijklmnopqrstuvwx", signature: "AA==" } });
  assert.strictEqual(li.statusCode, 400);
  // a bad key id is refused without a lookup
  const bad = await run(handlersOf(r, "post", "/login/verify"), { headers: {}, body: { challengeToken: login, keyId: "x", signature: "AA==" } });
  assert.strictEqual(bad.statusCode, 400);
  // the turn-on options are refused for an exam-only session
  const exam = await run(handlersOf(r, "post", "/register/options"), { user: { id: 4, role: "student", source: "Students", examOnly: true } });
  assert.strictEqual(exam.statusCode, 403);
});

test("app-key login: the options carry the exact text the phone signs", async () => {
  const r = require("../routes/appKey");
  const out = await run(handlersOf(r, "post", "/login/options"), { headers: {}, body: {} });
  assert.ok(out.body.challengeToken);
  assert.strictEqual(out.body.message, AK.message("login", out.body.challenge));
});

test("website passkeys: app keys are never offered or verified as WebAuthn credentials", async () => {
  const src = fs.readFileSync(path.join(__dirname, "../routes/passkey.js"), "utf8");
  assert.strictEqual((src.match(/credentialId NOT LIKE 'app:%'/g) || []).length, 2, "register exclude list and reauth allow list");
  assert.ok(/isAppCredential\(credentialId\)/.test(src));
  assert.ok(/buildLogin\(/.test(src), "website passkey sign-in uses the shared login rules");
  const pk = require("../routes/passkey");
  const ch = jwt.sign({ purpose: "auth", ch: "x" }, SECRET(), { expiresIn: "5m" });
  const r = await run(handlersOf(pk, "post", "/login/verify"), { headers: { origin: "https://www.doravocore.co.ke" }, body: { challengeToken: ch, response: { id: "app:abcdefghijklmnopqrstuvwx" } } }, 0);
  assert.strictEqual(r.statusCode, 400);
});

test("server: the app-key routes are mounted", () => {
  const src = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  assert.ok(src.includes('app.use("/api/auth/app-key", require("./routes/appKey"))'));
});
