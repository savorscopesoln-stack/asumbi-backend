/* The "all four" improvements: bursar self-serve payment keys, parent
   messaging centre, Finance health & webhooks. (The fourth — wizard draft
   autosave — is frontend-only and covered by the structural test + browser
   walkthrough.) Mocked pools only. */
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeReq, makeRes } = require("./helpers/mockPool");
suite("u50AllFourImprovements.test.js");

const SS = require("../utils/systemSettings");
const schoolKeys = require("../controllers/schoolPaymentKeys.controller");
const parentMsg = require("../controllers/parentMessaging.controller");
const health = require("../controllers/healthFinance.controller");

function settingsPool(rows = []) {
  return makeMockPool([
    ["CREATE TABLE doravo_settings (", () => []],
    ["DELETE FROM doravo_settings", () => []],
    ["MERGE doravo_settings", () => []],
    ["INSERT INTO doravo_settings_audit", () => []],
    ["FROM doravo_settings WHERE", () => rows],
    ["SELECT DISTINCT tenant_key FROM doravo_settings", () => []],
  ]);
}

/* ---------------- bursar self-serve keys ---------------- */
test("school keys: list shows only the M-Pesa group with secrets masked; save is tenant-scoped and audited", async () => {
  const rows = [
    { setting_key: "MPESA_SHORTCODE", value_enc: "p1:654321", is_secret: 0, updated_by: "bursar1", updated_at: "when" },
    { setting_key: "MPESA_PASSKEY", value_enc: SS.encodeValue("hidden-passkey", true, { SETTINGS_ENCRYPTION_KEY: "test-master-key-123456" }), is_secret: 1, updated_by: "bursar1", updated_at: "when" },
  ];
  const { pool } = settingsPool(rows);
  const req = makeReq({ pool, user: { username: "bursar1" } });
  req.settingsPool = pool; req.tenant = "Erigi";
  const out = await schoolKeys.listKeys(req);
  assert.strictEqual(out.tenant, "erigi");
  const fields = Object.fromEntries(out.fields.map((f) => [f.key, f]));
  assert.ok(fields.MPESA_SHORTCODE && fields.MPESA_PASSKEY && fields.MPESA_CONSUMER_KEY, "M-Pesa fields present");
  assert.ok(!fields.LIVEKIT_URL, "platform keys are not part of the school screen");
  assert.strictEqual(fields.MPESA_PASSKEY.set, true);
  assert.ok(!("value" in fields.MPESA_PASSKEY), "secret value never leaves the server");

  const badReq = makeReq({ pool, user: { username: "bursar1" }, body: { key: "LIVEKIT_URL", value: "wss://x.livekit.cloud" } });
  badReq.settingsPool = pool; badReq.tenant = "erigi";
  await assert.rejects(() => schoolKeys.saveKey(badReq), /only holds the school's M-Pesa keys/);
});

test("school keys: saving a passkey needs the master key and stores it encrypted", async () => {
  // Tenant "bowen" + injected env: suites run concurrently in tinytest, so
  // this test must not mutate process.env or the shared overlay.
  const { pool, log } = settingsPool();
  const req = makeReq({ pool, user: { username: "bursar1" }, body: { key: "MPESA_PASSKEY", value: "new-passkey-1" } });
  req.settingsPool = pool; req.tenant = "bowen"; req.settingsEnv = {};
  await assert.rejects(() => schoolKeys.saveKey(req), /master key/);

  req.settingsEnv = { SETTINGS_ENCRYPTION_KEY: "test-master-key-123456" };
  const out = await schoolKeys.saveKey(req);
  assert.strictEqual(out.success, true);
  const merge = log.find((l) => l.matched === "MERGE doravo_settings");
  assert.ok(merge.inputs.v.startsWith("v1:") && !merge.inputs.v.includes("new-passkey-1"), "encrypted at rest");
  assert.strictEqual(SS.decodeValue(merge.inputs.v, req.settingsEnv).value, "new-passkey-1", "decrypts with the master key");
});

/* ---------------- parent messaging ---------------- */
test("renderTemplate: siblings merge with summed balance, absence/results/meeting/custom read naturally", () => {
  const ctx = {
    school: "Erigi School", paybillNote: "through paybill 654321",
    learners: [
      { name: "Amina Otieno", cls: "Grade 7 East", balance: 8000 },
      { name: "Baraka Otieno", cls: "Grade 5 West", balance: 4500 },
    ],
  };
  const fee = parentMsg.renderTemplate("fee_reminder", ctx, {});
  assert.ok(fee.startsWith("Dear parent, Amina, Baraka"), fee);
  assert.ok(fee.includes("KES 12,500"), fee);
  assert.ok(fee.includes("paybill 654321"), fee);
  const single = parentMsg.renderTemplate("absence_today", { ...ctx, learners: [ctx.learners[0]] }, {});
  assert.ok(single.includes("was marked absent today"), single);
  const res = parentMsg.renderTemplate("results_ready", { ...ctx, learners: [ctx.learners[0]] }, {});
  assert.ok(res.includes("results for Amina (Grade 7 East) are now ready"), res);
  const meet = parentMsg.renderTemplate("meeting", ctx, { text: "Parents' meeting on Friday 10 July at 10am." });
  assert.ok(meet.includes("Friday 10 July") && meet.includes("Amina, Baraka"), meet);
  const custom = parentMsg.renderTemplate("custom", { ...ctx, learners: [ctx.learners[0]] }, { text: "{learner} ({class}) owes {balance} at {school}." });
  assert.strictEqual(custom, "Amina (Grade 7 East) owes 8,000 at Erigi School.");
  assert.strictEqual(parentMsg.phoneKey("+254 712 345 678"), parentMsg.phoneKey("0712345678"));
  assert.strictEqual(parentMsg.maskPhone("0712345678"), "•••678");
});

test("parent messaging send: quota reserved per SMS, failures refunded, every message logged", async () => {
  const { pool, log } = makeMockPool([
    ["CREATE TABLE parent_msg_log", () => []],
    ["INSERT INTO parent_msg_log", () => []],
    ["AS settingsSaved", () => [{ settingsSaved: 0 }]],
    ["period = 'BUNDLES'", () => [{ sent: 5 }]],
    ["UPDATE sms_usage SET sent = sent + 1", () => [{ used: 1 }]],
    ["FROM tenant_modules", () => [{}]],
    ["FROM SchoolSettings", () => [{ schoolName: "Erigi School" }]],
  ]);
  const sent = [];
  const recipients = [
    { phone: "0712000001", learners: [{ name: "Amina Otieno", cls: "Grade 7 East", balance: 8000 }] },
    { phone: "0712000002", learners: [{ name: "Baraka Otieno", cls: "Grade 5 West", balance: 4500 }] },
  ];
  const deps = {
    resolveRecipients: async () => recipients,
    sendSms: async ({ to, message }) => { sent.push({ to, message }); return to.endsWith("0001") ? { ok: true } : { ok: false, reason: "no route to destination" }; },
  };
  const out = await parentMsg.send(pool, "erigi", { template: "fee_reminder", channel: "sms" }, "bursar1", deps);
  assert.strictEqual(out.parents, 2);
  assert.strictEqual(out.sent, 1);
  assert.strictEqual(out.failed, 1);
  assert.strictEqual(sent.length, 2);
  assert.ok(sent[0].message.includes("Erigi School"), "school name in the message");
  const inserts = log.filter((l) => l.matched === "INSERT INTO parent_msg_log");
  assert.strictEqual(inserts.length, 2, "both attempts logged");
  assert.ok(inserts.every((l) => !String(l.inputs.p).includes("0712")), "log stores masked phones only");
  assert.ok(log.some((l) => /sent = sent - 1/.test(l.sql)), "failed SMS refunded from the allowance");

  await assert.rejects(
    () => parentMsg.send(pool, "erigi", { template: "meeting", channel: "sms" }, "bursar1", deps),
    /message text first/,
  );
});

/* ---------------- health & webhooks ---------------- */
function healthHomePool() {
  return makeMockPool([
    ["CREATE TABLE doravo_settings (", () => []],
    ["AS settingsSaved", () => [{ settingsSaved: 3, linkEvents24h: 42 }]],
    ["FROM doravo_settings_audit", () => [{ id: 9, tenant_key: "erigi", setting_key: "MPESA_PASSKEY", action: "set", changed_by: "bursar1", created_at: "when" }]],
    ["GROUP BY event_type", () => [
      { event_type: "login.success", n: 30 },
      { event_type: "login.failed", n: 5 },
      { event_type: "login.denied", n: 2 },
    ]],
  ]);
}
function tenantPoolWithIntents(rows) {
  return makeMockPool([
    ["FROM fee_payment_intents WHERE id = @id", () => rows],
    ["UPDATE fee_payment_intents", () => []],
    ["FROM fee_payment_intents", () => rows],
  ]);
}

test("health overview: tenants pinged, stuck intents listed, audit + sign-in counts shaped", async () => {
  const { pool } = healthHomePool();
  const erigiPool = tenantPoolWithIntents([{ id: 7, student_id: 3, amount: 5000, channel: "mpesa_stk", status: "pending", provider_request_id: "ws_123", result_desc: null, created_at: "2026-07-01T08:00:00Z" }]).pool;
  const req = makeReq({ pool });
  req.healthPool = pool;
  req.tenantKeys = ["erigi", "bowen"];
  req.pingTenant = async (t) => { if (t === "bowen") throw new Error("login timeout"); return { ok: true, ms: 42 }; };
  req.tenantPool = async () => erigiPool;
  const res = makeRes();
  await health.getOverview(req, res);
  assert.strictEqual(res.body.success, true, res.body.message);
  assert.strictEqual(res.body.summary.tenantsUp, 1);
  assert.strictEqual(res.body.summary.tenantsDown, 1);
  assert.strictEqual(res.body.summary.stuckCount, 1);
  assert.strictEqual(res.body.summary.failedLogins24h, 7);
  assert.strictEqual(res.body.settingsAudit[0].changed_by, "bursar1");
  const erigi = res.body.tenants.find((t) => t.tenant === "erigi");
  assert.strictEqual(erigi.ok, true);
  assert.strictEqual(erigi.stuck[0].provider_request_id, "ws_123");
});

test("stk retry: cancelled settles the intent; non-pending and missing intents are refused cleanly", async () => {
  const { pool, log } = tenantPoolWithIntents([{ id: 7, student_id: 3, amount: 5000, status: "pending", provider_request_id: "ws_123" }]);
  const req = makeReq({ body: { tenant: "erigi", intentId: 7 } });
  req.tenantPool = async () => pool;
  req.stkQuery = async () => ({ state: "cancelled", resultDesc: "User cancelled" });
  const res = makeRes();
  await health.retryStk(req, res);
  assert.strictEqual(res.body.success, true, res.body.message);
  assert.strictEqual(res.body.state, "cancelled");
  const upd = log.find((l) => l.matched === "UPDATE fee_payment_intents");
  assert.strictEqual(upd.inputs.s, "cancelled");

  const doneReq = makeReq({ body: { tenant: "erigi", intentId: 7 } });
  doneReq.tenantPool = async () => tenantPoolWithIntents([{ id: 7, status: "completed", provider_request_id: "ws_123" }]).pool;
  doneReq.stkQuery = async () => ({ state: "success" });
  const doneRes = makeRes();
  await health.retryStk(doneReq, doneRes);
  assert.strictEqual(doneRes.statusCode, 409);

  const missingReq = makeReq({ body: { tenant: "erigi", intentId: 404 } });
  missingReq.tenantPool = async () => tenantPoolWithIntents([]).pool;
  const missingRes = makeRes();
  await health.retryStk(missingReq, missingRes);
  assert.strictEqual(missingRes.statusCode, 404);
});
