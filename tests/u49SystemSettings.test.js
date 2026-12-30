/* Settings & keys: values typed into Finance instead of server env vars.
   Encrypted at rest, env fallback preserved, secrets never leave the server.
   Mocked pool only — SQL syntax is NOT verified on a real SQL Server. */
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeReq, makeRes } = require("./helpers/mockPool");
suite("u49SystemSettings.test.js");

const SS = require("../utils/systemSettings");
const ctl = require("../controllers/systemSettingsFinance.controller");
const MASTER = { SETTINGS_ENCRYPTION_KEY: "test-master-key-123456" };

function poolWith(rows = []) {
  return makeMockPool([
    ["CREATE TABLE doravo_settings (", () => []],
    ["DELETE FROM doravo_settings", () => []],
    ["MERGE doravo_settings", () => []],
    ["INSERT INTO doravo_settings_audit", () => []],
    ["FROM doravo_settings WHERE", () => rows],
    ["SELECT DISTINCT tenant_key FROM doravo_settings", () => []],
  ]);
}

/* ---------------- master key + encryption ---------------- */
test("masterSecret: SETTINGS_ENCRYPTION_KEY, then TENANT_SECRET_KEY, then JWT_SECRET; the known dev fallback is refused", () => {
  assert.strictEqual(SS.masterSecret({ SETTINGS_ENCRYPTION_KEY: "aaaaaaaaaaaaaaaa", TENANT_SECRET_KEY: "bbbbbbbbbbbbbbbb" }), "aaaaaaaaaaaaaaaa");
  assert.strictEqual(SS.masterSecret({ TENANT_SECRET_KEY: "bbbbbbbbbbbbbbbb", JWT_SECRET: "cccccccccccccccc" }), "bbbbbbbbbbbbbbbb");
  assert.strictEqual(SS.masterSecret({ JWT_SECRET: "cccccccccccccccc" }), "cccccccccccccccc");
  assert.strictEqual(SS.masterSecret({ JWT_SECRET: "doravo_core_secret" }), "", "the hard-coded dev default must not encrypt real secrets");
  assert.strictEqual(SS.masterSecret({ JWT_SECRET: "short" }), "");
  assert.strictEqual(SS.masterReady(MASTER), true);
  assert.strictEqual(SS.masterName(MASTER), "SETTINGS_ENCRYPTION_KEY");
});

test("encode/decode: secrets round-trip encrypted; a wrong master reads as unreadable, never garbage", () => {
  const blob = SS.encodeValue("my-passkey-123", true, MASTER);
  assert.ok(blob.startsWith("v1:"), "encrypted blob carries the v1 prefix");
  assert.ok(!blob.includes("my-passkey-123"), "plaintext never appears in the stored blob");
  assert.deepStrictEqual(SS.decodeValue(blob, MASTER), { value: "my-passkey-123", unreadable: false });
  assert.deepStrictEqual(SS.decodeValue(blob, { SETTINGS_ENCRYPTION_KEY: "other-master-key-999" }), { value: null, unreadable: true });
  assert.deepStrictEqual(SS.decodeValue(blob, {}), { value: null, unreadable: true });
  assert.strictEqual(SS.decodeValue("p1:123456").value, "123456", "non-secret values are stored plain with the p1 prefix");
  assert.throws(() => SS.encodeValue("x", true, {}), /master key/);
});

/* ---------------- validation ---------------- */
test("validateValue: shortcodes are digits-only, selects and numbers are checked, URLs tidied", () => {
  const byKey = (k) => SS.DEFS.find((d) => d.key === k);
  assert.strictEqual(SS.validateValue(byKey("MPESA_SHORTCODE"), " 654 321 "), "654321");
  assert.throws(() => SS.validateValue(byKey("MPESA_SHORTCODE"), "12AB"), /digits/);
  assert.throws(() => SS.validateValue(byKey("MPESA_ENV"), "live"), /choose one of/);
  assert.strictEqual(SS.validateValue(byKey("MPESA_ENV"), "production"), "production");
  assert.strictEqual(SS.validateValue(byKey("REFERRAL_SCHOOL_REWARD_KES"), "1500"), "1500");
  assert.throws(() => SS.validateValue(byKey("REFERRAL_SCHOOL_REWARD_KES"), "-5"), /0 or more/);
  assert.throws(() => SS.validateValue(byKey("LIVEKIT_URL"), "your-project.livekit.cloud"), /wss:\/\//);
  assert.strictEqual(SS.validateValue(byKey("PUBLIC_SITE_URL"), "https://doravocore.co.ke/"), "doravocore.co.ke");
});

/* ---------------- save / keep / clear ---------------- */
test("saveSetting: a secret is stored encrypted, a blank secret keeps the saved one, clear removes the row", async () => {
  SS.__clearOverlayForTest();
  const { pool, log } = poolWith();
  const saved = await SS.saveSetting(pool, { tenant: "Erigi", key: "MPESA_PASSKEY", value: "passkey-xyz", by: "op1" }, MASTER);
  assert.deepStrictEqual(saved, { saved: true, key: "MPESA_PASSKEY", tenant: "erigi" });
  const merge = log.find((l) => l.matched === "MERGE doravo_settings");
  assert.ok(merge.inputs.v.startsWith("v1:") && !merge.inputs.v.includes("passkey-xyz"), "only the encrypted blob is written");
  assert.strictEqual(SS.overlayValue("erigi", "MPESA_PASSKEY"), "passkey-xyz", "overlay updates at once — no restart");

  const before = log.length;
  const kept = await SS.saveSetting(pool, { tenant: "erigi", key: "MPESA_PASSKEY", value: "", by: "op1" }, MASTER);
  assert.strictEqual(kept.kept, true);
  assert.ok(!log.slice(before).some((l) => l.matched === "MERGE doravo_settings"), "blank secret writes nothing");

  const cleared = await SS.saveSetting(pool, { tenant: "erigi", key: "MPESA_PASSKEY", value: "", clear: true, by: "op1" }, MASTER);
  assert.strictEqual(cleared.cleared, true);
  assert.strictEqual(SS.overlayValue("erigi", "MPESA_PASSKEY"), undefined);
  assert.ok(log.some((l) => l.matched === "DELETE FROM doravo_settings"));
  SS.__clearOverlayForTest();
});

test("saveSetting: platform-wide keys refuse a school tenant; unknown keys and unencrypted secrets are refused", async () => {
  SS.__clearOverlayForTest();
  const { pool } = poolWith();
  await assert.rejects(() => SS.saveSetting(pool, { tenant: "erigi", key: "LIVEKIT_URL", value: "wss://x.livekit.cloud" }, MASTER), /platform-wide/);
  await assert.rejects(() => SS.saveSetting(pool, { tenant: "default", key: "NOPE_KEY", value: "x" }, MASTER), /Unknown setting/);
  await assert.rejects(() => SS.saveSetting(pool, { tenant: "default", key: "MPESA_CONSUMER_SECRET", value: "s3cr3t" }, {}), /master key/);
  const ok = await SS.saveSetting(pool, { tenant: "default", key: "MPESA_CONSUMER_SECRET", value: "s3cr3t-value", by: "op" }, MASTER);
  assert.strictEqual(ok.saved, true, "M-Pesa keys may also be saved platform-wide as the shared default");
  SS.__clearOverlayForTest();
});

/* ---------------- resolution order ---------------- */
test("resolution: saved-for-school beats school env beats saved-platform beats plain env (tenantEnv)", () => {
  // Synchronous on purpose: tinytest runs tests concurrently, so no awaits
  // may sit between seeding the overlay and asserting on it.
  const { tenantEnv } = require("../services/studentFees/util");
  const savedEnv = { ...process.env };
  try {
    SS.__clearOverlayForTest();
    process.env.MPESA_SHORTCODE = "111111";
    process.env.MPESA_SHORTCODE_ERIGI = "222222";
    assert.strictEqual(tenantEnv("erigi", "MPESA_SHORTCODE"), "222222", "school env wins over shared env");

    SS.__setOverlayForTest("default", "MPESA_SHORTCODE", "333333");
    assert.strictEqual(tenantEnv("erigi", "MPESA_SHORTCODE"), "222222", "school env still beats the saved platform default");
    assert.strictEqual(tenantEnv("other", "MPESA_SHORTCODE"), "333333", "saved platform value beats plain env");

    SS.__setOverlayForTest("erigi", "MPESA_SHORTCODE", "444444");
    assert.strictEqual(tenantEnv("erigi", "MPESA_SHORTCODE"), "444444", "saved-for-school wins over everything");
    assert.strictEqual(tenantEnv("erigi", "MPESA_ENV", "sandbox"), "sandbox", "registry caller fallback intact");
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
    SS.__clearOverlayForTest();
  }
});

/* ---------------- the desk's view ---------------- */
test("listForTenant: secrets are reported set/source only (never the value); env and defaults show through", async () => {
  const rows = [
    { setting_key: "MPESA_SHORTCODE", value_enc: "p1:654321", is_secret: 0, updated_by: "op1", updated_at: "when" },
    { setting_key: "MPESA_PASSKEY", value_enc: SS.encodeValue("hidden-passkey", true, MASTER), is_secret: 1, updated_by: "op1", updated_at: "when" },
  ];
  const { pool } = poolWith(rows);
  const env = { ...MASTER, MPESA_CONSUMER_KEY: "env-key-value" };
  const view = await SS.listForTenant(pool, "erigi", env);
  assert.strictEqual(view.masterReady, true);
  const fields = Object.fromEntries(view.groups.flatMap((g) => g.fields.map((f) => [f.key, f])));
  assert.strictEqual(fields.MPESA_SHORTCODE.source, "settings");
  assert.strictEqual(fields.MPESA_SHORTCODE.value, "654321");
  assert.strictEqual(fields.MPESA_PASSKEY.source, "settings");
  assert.strictEqual(fields.MPESA_PASSKEY.set, true);
  assert.ok(!("value" in fields.MPESA_PASSKEY), "a secret's value is never sent to the desk");
  assert.strictEqual(fields.MPESA_CONSUMER_KEY.source, "env", "server env still shows through as the fallback");
  assert.strictEqual(fields.MPESA_CONSUMER_SECRET.source, "none");
  assert.strictEqual(fields.MPESA_ENV.source, "default");
  assert.strictEqual(fields.MPESA_ENV.value, "sandbox");
  const master = view.serverOnly.find((s) => s.id === "master");
  assert.strictEqual(master.set, true, "server-only keys report their status, never their value");
});

/* ---------------- controller ---------------- */
test("controller: GET shapes the desk payload; PUT saves with the operator's name; errors stay friendly", async () => {
  SS.__clearOverlayForTest();
  const { pool } = poolWith([]);
  const req = makeReq({ pool, query: { tenant: "Erigi" }, user: { username: "doravo-finance" } });
  req.settingsPool = pool;
  const res = makeRes();
  await ctl.getSettings(req, res);
  assert.strictEqual(res.body.success, true);
  assert.strictEqual(res.body.tenant, "erigi");
  assert.ok(res.body.groups.some((g) => g.id === "mpesa"));
  assert.ok(res.body.tenantsWithSettings.includes("default"));

  const putReq = makeReq({ pool, body: { tenant: "erigi", key: "MPESA_SHORTCODE", value: "777888" }, user: { username: "doravo-finance" } });
  putReq.settingsPool = pool;
  const putRes = makeRes();
  await ctl.putSetting(putReq, putRes);
  assert.strictEqual(putRes.body.success, true, putRes.body.message);

  const badReq = makeReq({ pool, body: { tenant: "erigi", key: "LIVEKIT_URL", value: "wss://x.livekit.cloud" }, user: {} });
  badReq.settingsPool = pool;
  const badRes = makeRes();
  await ctl.putSetting(badReq, badRes);
  assert.strictEqual(badRes.statusCode, 400);
  assert.ok(/platform-wide/.test(badRes.body.message));
  SS.__clearOverlayForTest();
});
