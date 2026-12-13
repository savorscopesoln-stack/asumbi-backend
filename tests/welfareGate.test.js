/* Update 90: welfare quick wins and the gate.
   - Welfare settings (pick-up check mode, daily summary): validation and save.
   - Safe pick-up check at the gate: parent's SMS code (hashed, 12 h, 5 tries, 60 s resend gap) or the
     collector's ID details; recorded on the exit.
   - Gate visitor log: sign in / out, the Nairobi day, on-site count.
   - Daily summary to the principal: when it is due, the text, once a day.
   - Call / WhatsApp contacts for a student; "Remind all overdue". */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeReq, makeRes } = require("./helpers/mockPool");
suite("welfareGate.test.js");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const S = require("../services/welfare/settings");
const P = require("../services/gate/pickup");
const V = require("../services/gate/visitors");
const D = require("../services/welfare/dailySummary");
const C = require("../services/welfare/contacts");
const X = require("../services/leaveOut/outside");

const MIN = 60000, HOUR = 3600000;
const NOW = Date.UTC(2026, 10, 30, 15, 0); // Mon 30 Nov 2026, 18:00 Nairobi

/* ---------- settings ---------- */
test("settings: defaults are all off; shape reads a row", () => {
  assert.deepStrictEqual(S.shape(null), { pickup_mode: "off", summary_on: false, summary_hour: 18, summary_phones: [], updated_at: null, updated_by_name: null });
  const s = S.shape({ pickup_mode: "all", summary_on: true, summary_hour: 7, summary_phones: "0712345678,0722000111", updated_by_name: "Head" });
  assert.strictEqual(s.pickup_mode, "all");
  assert.strictEqual(s.summary_on, true);
  assert.strictEqual(s.summary_hour, 7);
  assert.deepStrictEqual(s.summary_phones, ["0712345678", "0722000111"]);
});

test("settings: validateSettings checks the mode, hour and up to 3 Kenyan phones (normalised to 07...)", () => {
  assert.strictEqual(S.validateSettings({ pickup_mode: "sometimes" }).ok, false);
  assert.strictEqual(S.validateSettings({ summary_hour: 24 }).ok, false);
  assert.strictEqual(S.validateSettings({ summary_hour: 6.5 }).ok, false);
  assert.strictEqual(S.validateSettings({ summary_phones: "0712345678,0722000111,0733000222,0744000333" }).ok, false);
  const bad = S.validateSettings({ summary_phones: "12345" });
  assert.ok(/Not a valid Kenyan phone/.test(bad.errors.join(" ")));
  const ok = S.validateSettings({ pickup_mode: "long_emergency", summary_on: true, summary_hour: "19", summary_phones: "+254712345678, 0712345678 ,0722000111" });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.value.pickup_mode, "long_emergency");
  assert.strictEqual(ok.value.summary_hour, 19);
  assert.deepStrictEqual(ok.value.summary_phones, ["0712345678", "0722000111"], "duplicates merged");
  const keep = S.validateSettings({}, { ...S.shape(null), pickup_mode: "all" });
  assert.strictEqual(keep.value.pickup_mode, "all", "missing keys keep the current value");
});

test("settings: getSettings falls back to defaults when the table is missing; saveSettings upserts id 1", async () => {
  const broken = { request: () => ({ input() { return this; }, query: async () => { throw new Error("Invalid object name"); } }) };
  assert.strictEqual((await S.getSettings(broken)).pickup_mode, "off");
  let row = null;
  const { pool, log } = makeMockPool([
    ["UPDATE welfare_settings SET pickup_mode", (i) => { row = { pickup_mode: i.pm, summary_on: i.so, summary_hour: i.sh, summary_phones: i.sp, updated_by_name: i.by }; return []; }],
    ["SELECT TOP 1 * FROM welfare_settings", () => (row ? [row] : [])],
  ]);
  const out = await S.saveSettings(pool, { pickup_mode: "all", summary_on: true, summary_hour: 7, summary_phones: ["0712345678"] }, "Mrs Head");
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.body.settings.pickup_mode, "all");
  assert.deepStrictEqual(out.body.settings.summary_phones, ["0712345678"]);
  assert.ok(log.some((l) => /IF @@ROWCOUNT = 0 INSERT INTO welfare_settings/.test(l.sql)), "insert when there is no row yet");
  const bad = await S.saveSettings(pool, { pickup_mode: "x" }, "Mrs Head");
  assert.strictEqual(bad.status, 400);
});

/* ---------- pick-up check ---------- */
const leave = (over = {}) => ({ id: 7, student_id: 41, leave_type: "long", status: "approved", duration: 2880, exit_time: null, reentry_time: null,
  pickup_code_hash: null, pickup_code_sent_at: null, pickup_code_tries: 0, student_name: "Achieng Otieno", admissionNo: "ADM/22/104", studentClass: "F2A", ...over });

test("needsPickup: off never; long_emergency for long-stay and emergency only; all for every leave", () => {
  for (const t of ["long", "emergency", "short_stay"]) assert.strictEqual(P.needsPickup("off", t), false);
  assert.strictEqual(P.needsPickup("long_emergency", "long"), true);
  assert.strictEqual(P.needsPickup("long_emergency", "emergency"), true);
  assert.strictEqual(P.needsPickup("long_emergency", "short_stay"), false);
  assert.strictEqual(P.needsPickup("all", "short_stay"), true);
  assert.strictEqual(P.needsPickup(undefined, "long"), false);
});

test("pick-up codes: 6 digits, stored only as a hash tied to the leave", () => {
  assert.strictEqual(P.makeCode(() => 42), "000042");
  assert.ok(/^\d{6}$/.test(P.makeCode()));
  const h = P.hashCode(7, "123456");
  assert.ok(/^[0-9a-f]{64}$/.test(h));
  assert.notStrictEqual(h, P.hashCode(8, "123456"), "same code, other leave: other hash");
  assert.strictEqual(h, P.hashCode(7, " 123456 "));
});

test("checkPickup: nothing given -> 428; the parent's code must be sent, fresh, under 5 tries and right", () => {
  assert.strictEqual(P.checkPickup(leave(), null).status, 428);
  assert.strictEqual(P.checkPickup(leave(), {}).status, 428);
  assert.strictEqual(P.checkPickup(leave(), { method: "code", code: "123456" }).status, 400, "no code sent yet");
  const sent = new Date(NOW - HOUR);
  const L = leave({ pickup_code_hash: P.hashCode(7, "123456"), pickup_code_sent_at: sent });
  const right = P.checkPickup(L, { method: "code", code: "123 456" }, NOW);
  assert.strictEqual(right.ok, true);
  assert.deepStrictEqual(right.fields, { method: "code", name: null, id_no: null, relation: null, phone: null });
  const wrong = P.checkPickup(L, { method: "code", code: "654321" }, NOW);
  assert.strictEqual(wrong.ok, false);
  assert.strictEqual(wrong.wrongCode, true);
  assert.ok(/expired/.test(P.checkPickup(L, { method: "code", code: "123456" }, sent.getTime() + P.CODE_TTL_MS + 1).message));
  assert.strictEqual(P.checkPickup({ ...L, pickup_code_tries: 5 }, { method: "code", code: "123456" }, NOW).status, 429);
  assert.strictEqual(P.checkPickup(L, { method: "fingerprint" }, NOW).status, 400);
});

test("checkPickup: the collector's ID needs name, ID number and relationship; values are cleaned", () => {
  const miss = P.checkPickup(leave(), { method: "id", name: "Jo", id_no: "12", relation: "" });
  assert.strictEqual(miss.status, 400);
  assert.ok(/full name/.test(miss.message) && /ID or passport/.test(miss.message) && /related/.test(miss.message));
  const ok = P.checkPickup(leave(), { method: "id", name: "  Mary <b>Atieno</b> ", id_no: "23456789", relation: "Mother", phone: "" });
  assert.strictEqual(ok.ok, true);
  assert.deepStrictEqual(ok.fields, { method: "id", name: "Mary bAtieno/b", id_no: "23456789", relation: "Mother", phone: null });
});

const gatePool = (l, { guardians = [{ guardian1_name: "Mary", guardian1_phone: "0722000111", guardian2_phone: "0733000222" }], mode = "long_emergency", adm = [{ guardian1_name: "Mary Atieno", guardian1_relationship: "Mother", guardian1_id_no: "23456789" }] } = {}) => makeMockPool([
  ["FROM leave_outs lo LEFT JOIN Students s ON s.id = lo.student_id WHERE lo.gate_code = @code", () => (l ? [l] : [])],
  ["SELECT TOP 1 * FROM welfare_settings", () => [{ pickup_mode: mode }]],
  ["SELECT guardian1_name, guardian1_relationship, guardian1_id_no", () => adm],
  ["FROM student_admission_details WHERE student_id = @sid", () => guardians],
  ["FROM SchoolSettings", () => [{ schoolName: "Kisumu Girls", phone: "0700111222" }]],
]);

test("sendPickupCode: texts a code to every guardian phone, saves only the hash, resets tries", async () => {
  const sms = [];
  const deps = { sendSms: async (_t, to, text) => { sms.push({ to, text }); return { sent: true }; } };
  const { pool, log } = gatePool(leave());
  const out = await P.sendPickupCode(pool, { gateCode: "AB12", now: NOW, deps, rand: () => 123456 });
  assert.strictEqual(out.status, 200);
  assert.strictEqual(sms.length, 2);
  assert.ok(sms[0].text.includes("123456") && sms[0].text.startsWith("Kisumu Girls") && sms[0].text.includes("Achieng"));
  assert.ok(sms[0].text.length <= 160, "one SMS page");
  assert.ok(out.body.phones.every((p) => p.includes("···")), "phones masked in the answer");
  const upd = log.find((l) => /SET pickup_code_hash = @h/.test(l.sql));
  assert.strictEqual(upd.inputs.h, P.hashCode(7, "123456"));
  assert.ok(!JSON.stringify(log.map((l) => l.inputs)).includes("\"123456\""), "the plain code is never stored");
});

test("sendPickupCode: refuses when out already, not approved, within 60 s, no phones or SMS failing", async () => {
  const deps = { sendSms: async () => ({ sent: true }) };
  assert.strictEqual((await P.sendPickupCode(gatePool(null).pool, { gateCode: "X", deps })).status, 404);
  assert.strictEqual((await P.sendPickupCode(gatePool(leave()).pool, { gateCode: "", deps })).status, 400);
  assert.strictEqual((await P.sendPickupCode(gatePool(leave({ exit_time: new Date() })).pool, { gateCode: "X", deps })).status, 409);
  assert.strictEqual((await P.sendPickupCode(gatePool(leave({ status: "pending_admin" })).pool, { gateCode: "X", deps })).status, 400);
  assert.strictEqual((await P.sendPickupCode(gatePool(leave({ pickup_code_sent_at: new Date(NOW - 30000) })).pool, { gateCode: "X", now: NOW, deps })).status, 429);
  assert.strictEqual((await P.sendPickupCode(gatePool(leave(), { guardians: [] }).pool, { gateCode: "X", now: NOW, deps })).status, 422);
  const fail = { sendSms: async () => ({ sent: false }) };
  const { pool, log } = gatePool(leave());
  assert.strictEqual((await P.sendPickupCode(pool, { gateCode: "X", now: NOW, deps: fail })).status, 422);
  assert.ok(!log.some((l) => /SET pickup_code_hash/.test(l.sql)), "no code saved when no SMS went out");
});

/* ---------- gate routes ---------- */
const gateHandler = (method, p) => {
  const router = require("../routes/gate");
  const layer = router.stack.find((l) => l.route && l.route.path === p && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${p} exists`);
  const st = layer.route.stack;
  return { handle: st[st.length - 1].handle, guards: st.length };
};
const gateUser = { id: 3, role: "admin", name: "Gate Desk" };

test("route POST /gate/verify: the check is skipped when off; when on, 428 + what the desk needs", async () => {
  const off = gatePool(leave(), { mode: "off" });
  const r0 = makeRes();
  await gateHandler("post", "/verify").handle(makeReq({ pool: off.pool, body: { code: "AB12" }, user: gateUser }), r0);
  assert.strictEqual(r0.body.action, "exit", "mode off: straight out");

  const on = gatePool(leave());
  const r1 = makeRes();
  await gateHandler("post", "/verify").handle(makeReq({ pool: on.pool, body: { code: "AB12" }, user: gateUser }), r1);
  assert.strictEqual(r1.statusCode, 428);
  assert.strictEqual(r1.body.pickup_required, true);
  assert.strictEqual(r1.body.can_send_code, true);
  assert.strictEqual(r1.body.parent_phones.length, 2);
  assert.deepStrictEqual(r1.body.guardians, [{ name: "Mary Atieno", relation: "Mother", id_no: "23456789" }]);
  assert.ok(!on.log.some((l) => /SET exit_time = @exitTime/.test(l.sql)), "no exit recorded");

  const short = gatePool(leave({ leave_type: "short_stay" }));
  const r2 = makeRes();
  await gateHandler("post", "/verify").handle(makeReq({ pool: short.pool, body: { code: "AB12" }, user: gateUser }), r2);
  assert.strictEqual(r2.body.action, "exit", "short stays are not checked under long_emergency");
});

test("route POST /gate/verify: collector's ID or the right code records the exit with who collected; a wrong code counts a try", async () => {
  const a = gatePool(leave());
  const r1 = makeRes();
  await gateHandler("post", "/verify").handle(makeReq({ pool: a.pool, body: { code: "AB12", pickup: { method: "id", name: "Mary Atieno", id_no: "23456789", relation: "Mother" } }, user: gateUser }), r1);
  assert.strictEqual(r1.body.action, "exit");
  assert.deepStrictEqual(r1.body.leave.pickup, { method: "id", name: "Mary Atieno", id_no: "23456789", relation: "Mother", phone: null });
  const upd = a.log.find((l) => /SET exit_time = @exitTime/.test(l.sql));
  assert.strictEqual(upd.inputs.pm, "id");
  assert.strictEqual(upd.inputs.ci, "23456789");

  const L = leave({ pickup_code_hash: P.hashCode(7, "111222"), pickup_code_sent_at: new Date(Date.now() - MIN) });
  const b = gatePool(L);
  const r2 = makeRes();
  await gateHandler("post", "/verify").handle(makeReq({ pool: b.pool, body: { code: "AB12", pickup: { method: "code", code: "999999" } }, user: gateUser }), r2);
  assert.strictEqual(r2.statusCode, 400);
  assert.strictEqual(r2.body.pickup_required, true);
  assert.ok(b.log.some((l) => /pickup_code_tries = ISNULL\(pickup_code_tries, 0\) \+ 1/.test(l.sql)), "wrong try counted");

  const c = gatePool(L);
  const r3 = makeRes();
  await gateHandler("post", "/verify").handle(makeReq({ pool: c.pool, body: { code: "AB12", pickup: { method: "code", code: "111222" } }, user: gateUser }), r3);
  assert.strictEqual(r3.body.action, "exit");
  assert.strictEqual(c.log.find((l) => /SET exit_time = @exitTime/.test(l.sql)).inputs.pm, "code");
});

test("route POST /gate/verify: coming back in is never held up by the pick-up check", async () => {
  const { pool } = gatePool(leave({ exit_time: new Date(Date.now() - HOUR) }), { mode: "all" });
  const res = makeRes();
  await gateHandler("post", "/verify").handle(makeReq({ pool, body: { code: "AB12" }, user: gateUser }), res);
  assert.notStrictEqual(res.statusCode, 428);
  assert.strictEqual(res.body.action, "reentry");
});

test("gate routes: pick-up code and visitor endpoints exist behind the gate staff check", () => {
  for (const [m, p] of [["post", "/pickup-code"], ["get", "/visitors"], ["post", "/visitors"], ["put", "/visitors/:id/out"]]) {
    assert.strictEqual(gateHandler(m, p).guards, 2, `${p} has authorize() before the handler`);
  }
  const src = read("routes/gate.js");
  assert.ok(src.includes("pickup_method, lo.collected_by_name") || /collected_by_name/.test(src.slice(src.indexOf('router.get("/report"'))), "the day's report includes who collected");
});

/* ---------- visitors ---------- */
test("validateVisitor: name, whom and why are required; phone optional but valid; values cleaned", () => {
  const miss = V.validateVisitor({ name: "Al" });
  assert.strictEqual(miss.ok, false);
  assert.ok(/full name/.test(miss.message) && /whom/.test(miss.message) && /reason/.test(miss.message));
  assert.strictEqual(V.validateVisitor({ name: "Peter Ouma", visiting: "Bursar", purpose: "Fees", phone: "abc" }).ok, false);
  const ok = V.validateVisitor({ name: "  Peter   Ouma ", visiting: "Bursar", purpose: "Fees", phone: "0712 345 678", vehicle: "kda 123a", people: "3" });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.value.name, "Peter Ouma");
  assert.strictEqual(ok.value.vehicle, "KDA 123A");
  assert.strictEqual(ok.value.people, 3);
  assert.strictEqual(V.validateVisitor({ name: "Peter Ouma", visiting: "B", purpose: "F", people: 99 }).value.people, 1);
});

test("visitor days are Nairobi days: dayOf / dayRange", () => {
  assert.strictEqual(V.dayOf(null, Date.UTC(2026, 10, 30, 21, 30)), "2026-12-01", "00:30 Nairobi is the next day");
  assert.strictEqual(V.dayOf("2026-11-02", NOW), "2026-11-02");
  assert.strictEqual(V.dayOf("not-a-date", NOW), "2026-11-30");
  const r = V.dayRange("2026-11-30");
  assert.strictEqual(r.from.toISOString(), "2026-11-29T21:00:00.000Z");
  assert.strictEqual(r.to.toISOString(), "2026-11-30T21:00:00.000Z");
});

test("visitors: list puts those on site first and counts them; sign in / sign out (409 when already out)", async () => {
  const rows = [
    { id: 2, name: "Peter Ouma", visiting: "Bursar", purpose: "Fees", people: 1, time_in: new Date(NOW - HOUR), time_out: null },
    { id: 1, name: "Jane Akinyi", visiting: "F2A", purpose: "Visit", people: 2, time_in: new Date(NOW - 3 * HOUR), time_out: new Date(NOW - 2 * HOUR), out_by_name: "Gate Desk" },
  ];
  const { pool, log } = makeMockPool([
    ["FROM gate_visitors WHERE (time_in >= @from", () => rows],
    ["INSERT INTO gate_visitors", (i) => [{ id: 3, name: i.name, visiting: i.visiting, purpose: i.purpose, people: i.people, time_in: i.t, in_by_name: i.by }]],
    ["UPDATE gate_visitors SET time_out", (i) => (i.id === 2 ? [{ ...rows[0], time_out: i.t, out_by_name: i.by }] : [])],
    ["SELECT TOP 1 id, name FROM gate_visitors", (i) => (i.id === 1 ? [{ id: 1, name: "Jane Akinyi" }] : [])],
  ]);
  const list = await V.listVisitors(pool, { date: "2026-11-30", now: NOW });
  assert.strictEqual(list.on_site, 1);
  assert.strictEqual(list.total, 2);
  assert.strictEqual(list.rows[1].out_by, "Gate Desk");
  const q = log.find((l) => /FROM gate_visitors WHERE/.test(l.sql));
  assert.strictEqual(q.inputs.from.toISOString(), "2026-11-29T21:00:00.000Z");

  const bad = await V.signIn(pool, { name: "X" }, "Gate Desk", NOW);
  assert.strictEqual(bad.status, 400);
  const inn = await V.signIn(pool, { name: "Tom Were", visiting: "Principal", purpose: "Meeting" }, "Gate Desk", NOW);
  assert.strictEqual(inn.status, 201);
  assert.strictEqual(inn.body.visitor.in_by, "Gate Desk");

  assert.strictEqual((await V.signOut(pool, 2, "Gate Desk", NOW)).status, 200);
  assert.strictEqual((await V.signOut(pool, 1, "Gate Desk", NOW)).status, 409);
  assert.strictEqual((await V.signOut(pool, 9, "Gate Desk", NOW)).status, 404);
  assert.strictEqual((await V.signOut(pool, "abc", "Gate Desk", NOW)).status, 400);
});

/* ---------- daily summary ---------- */
test("isDue: only when on, at or after the hour (Nairobi), once a day", () => {
  const s = { summary_on: true, summary_hour: 18, summary_last_date: null };
  assert.strictEqual(D.isDue(s, NOW), true, "18:00 Nairobi");
  assert.strictEqual(D.isDue(s, NOW - MIN), false, "17:59");
  assert.strictEqual(D.isDue({ ...s, summary_last_date: "2026-11-30" }, NOW), false, "already sent today");
  assert.strictEqual(D.isDue({ ...s, summary_last_date: "2026-11-29" }, NOW), true);
  assert.strictEqual(D.isDue({ ...s, summary_on: false }, NOW), false);
});

test("formatSummary: short text with only the parts in use", () => {
  const full = D.formatSummary({ date: "2026-11-30", leave: { out_now: 3, overdue: 1, left_today: 5, returned_today: 4, pending: 2 }, visitors: 12, fees: { count: 9, amount: 145000 }, attendance: { sessions: 2, present: 812, late: 9 } }, "Kisumu Girls");
  assert.strictEqual(full.title, "Daily summary, Mon 30 Nov");
  assert.strictEqual(full.text, "Kisumu Girls, Mon 30 Nov: 3 students out (1 overdue), 5 left and 4 returned today, 2 leave requests waiting; 12 visitors; fees KES 145,000 today (9 payments); attendance 812 present, 9 late.");
  assert.ok(full.text.length <= 300);
  const none = D.formatSummary({ date: "2026-11-30", leave: null, visitors: null, fees: null, attendance: null }, "Kisumu Girls");
  assert.strictEqual(none.text, "Kisumu Girls, Mon 30 Nov: no activity recorded today.");
  assert.ok(D.formatSummary({ date: "2026-11-30", leave: { out_now: 1, overdue: 0, left_today: 1, returned_today: 0, pending: 0 }, visitors: 1, fees: null, attendance: null }).text.includes("1 student out, 1 left and 0 returned today; 1 visitor."));
});

const summaryPool = (settingsRow, claimOk = true) => makeMockPool([
  ["SELECT TOP 1 * FROM welfare_settings", () => (settingsRow ? [settingsRow] : [])],
  ["UPDATE welfare_settings SET summary_last_date", () => (claimOk ? [{ id: 1 }] : [])],
  ["FROM SchoolSettings", () => [{ schoolName: "Kisumu Girls" }]],
  ["AS out_now", () => [{ out_now: 2, overdue: 1, left_today: 3, returned_today: 1, pending: 0 }]],
  ["FROM gate_visitors", () => [{ n: 4 }]],
  ["FROM fee_payments", () => [{ n: 2, amount: 15000 }]],
  ["FROM att_sessions", () => [{ sessions: 0 }]],
  ["FROM Users WHERE ISNULL(isMaster, 0) = 0", () => [{ id: 1 }, { id: 5 }]],
]);

test("runDailySummary: when due, claims today, notifies every administrator in the app and texts the summary phones", async () => {
  const notes = [], sms = [];
  const deps = { notifyUsers: async (_p, to, n) => { notes.push({ to, n }); }, sendSms: async (_t, to, text) => { sms.push({ to, text }); return { sent: true }; } };
  const { pool, log } = summaryPool({ summary_on: true, summary_hour: 18, summary_phones: "0712345678", summary_last_date: "2026-11-29" });
  const out = await D.runDailySummary(pool, { now: NOW, deps });
  assert.ok(out, "sent");
  assert.strictEqual(out.inApp, 2);
  assert.strictEqual(out.sms, 1);
  assert.deepStrictEqual(notes[0].to, [{ id: 1, source: "Users" }, { id: 5, source: "Users" }]);
  assert.strictEqual(notes[0].n.type, "daily_summary");
  assert.ok(sms[0].text.startsWith("Kisumu Girls, Mon 30 Nov: 2 students out (1 overdue)"));
  assert.ok(sms[0].text.includes("4 visitors") && sms[0].text.includes("KES 15,000") && !sms[0].text.includes("attendance"));
  assert.strictEqual(log.find((l) => /SET summary_last_date/.test(l.sql)).inputs.d, "2026-11-30");
});

test("runDailySummary: nothing when off, not yet time, no settings row, or another server claimed today", async () => {
  const deps = { notifyUsers: async () => { throw new Error("should not send"); }, sendSms: async () => { throw new Error("should not send"); } };
  assert.strictEqual(await D.runDailySummary(summaryPool(null).pool, { now: NOW, deps }), null);
  assert.strictEqual(await D.runDailySummary(summaryPool({ summary_on: false, summary_hour: 18 }).pool, { now: NOW, deps }), null);
  assert.strictEqual(await D.runDailySummary(summaryPool({ summary_on: true, summary_hour: 19 }).pool, { now: NOW, deps }), null);
  assert.strictEqual(await D.runDailySummary(summaryPool({ summary_on: true, summary_hour: 18 }, false).pool, { now: NOW, deps }), null);
});

test("daily summary is wired: scheduler started in server.js, boarding job scope, env switch", () => {
  const server = read("server.js");
  assert.ok(server.includes('require("./services/welfare/dailySummary").startDailySummaryScheduler(getPool, jobScope.keysFor("dailySummary"))'));
  assert.ok(server.includes('app.use("/api/welfare", protect, require("./routes/welfare")())'));
  const { JOBS } = require("../utils/jobScope");
  assert.strictEqual(JOBS.dailySummary({ mods: { boarding: { enabled: false, flags: [] } } }), false);
  assert.strictEqual(JOBS.dailySummary({ mods: { boarding: { enabled: true, flags: [] } } }), true);
  const prev = process.env.DAILY_SUMMARY_WORKER;
  process.env.DAILY_SUMMARY_WORKER = "false";
  try { assert.strictEqual(D.startDailySummaryScheduler(() => null, () => []), null); } finally {
    if (prev === undefined) delete process.env.DAILY_SUMMARY_WORKER; else process.env.DAILY_SUMMARY_WORKER = prev;
  }
});

/* ---------- contacts ---------- */
test("canOpenContacts: admins always; sub-admins and module admins with a student, fee, leave or gate page", () => {
  assert.strictEqual(C.canOpenContacts({ role: "admin" }), true);
  assert.strictEqual(C.canOpenContacts({ role: "teacher", permissions: ["Students"] }), false);
  assert.strictEqual(C.canOpenContacts({ role: "student" }), false);
  assert.strictEqual(C.canOpenContacts({ role: "sub_admin", permissions: ["Exams"] }), false);
  assert.strictEqual(C.canOpenContacts({ role: "sub_admin", permissions: ["Fees"] }), true);
  assert.strictEqual(C.canOpenContacts({ role: "module_admin", permissions: ["Gate"] }), true);
});

test("shapeContacts: guardian phones (no duplicates), saved WhatsApp numbers win, greetings", () => {
  const c = C.shapeContacts(
    { id: 41, name: "Achieng Otieno", admissionNo: "ADM/22/104", studentClass: "F2A", phone: "0711000222" },
    { guardian1_name: "Mary Atieno", guardian1_relationship: "Mother", guardian1_phone: "0722000111", guardian1_alt_phone: "+254722000111", guardian1_id_no: "23456789", guardian2_name: "John", guardian2_relationship: "Father", guardian2_phone: "0733000222" },
    { parent_number: "+254799000111", parent_label: "Mum" },
    { name: "Kisumu Girls" },
  );
  assert.strictEqual(c.guardians.length, 2, "the alt. phone equal to the main phone is dropped");
  assert.deepStrictEqual(c.guardians[0], { name: "Mary Atieno", relation: "Mother", phone: "0722000111", id_no: "23456789" });
  assert.strictEqual(c.wa.parent, "254799000111", "the saved WhatsApp number wins");
  assert.strictEqual(c.wa.student, "254711000222");
  assert.strictEqual(c.whatsapp.parent_label, "Mum");
  assert.strictEqual(c.greeting.parent, "Hello, this is Kisumu Girls about Achieng (ADM/22/104).");
  const bare = C.shapeContacts({ id: 2, name: "Ken", phone: "12" }, null, null, null);
  assert.strictEqual(bare.student.phone, null);
  assert.strictEqual(bare.wa.parent, null);
  assert.deepStrictEqual(bare.guardians, []);
});

test("route GET /welfare/contacts/:id: 403 without access, 404 unknown, private no-store answer", async () => {
  const router = require("../routes/welfare")();
  const layer = router.stack.find((l) => l.route && l.route.path === "/contacts/:studentId");
  const h = layer.route.stack[layer.route.stack.length - 1].handle;
  const { pool } = makeMockPool([
    ["FROM Students WHERE id = @id", (i) => (i.id === 41 ? [{ id: 41, name: "Achieng Otieno", phone: "0711000222" }] : [])],
    ["FROM SchoolSettings", () => [{ schoolName: "Kisumu Girls" }]],
  ]);
  const r1 = makeRes();
  await h(makeReq({ pool, params: { studentId: "41" }, user: { id: 9, role: "teacher" } }), r1);
  assert.strictEqual(r1.statusCode, 403);
  const r2 = makeRes();
  await h(makeReq({ pool, params: { studentId: "42" }, user: { id: 1, role: "admin" } }), r2);
  assert.strictEqual(r2.statusCode, 404);
  const r3 = makeRes();
  const headers = {};
  r3.setHeader = (k, v) => { headers[k] = v; };
  await h(makeReq({ pool, params: { studentId: "41" }, user: { id: 1, role: "admin" } }), r3);
  assert.strictEqual(r3.statusCode, 200);
  assert.strictEqual(r3.body.wa.student, "254711000222");
  assert.strictEqual(headers["Cache-Control"], "private, no-store");
});

test("welfare routes: settings and summary are boarding-gated, writes are admin-only; contacts are not boarding-gated", () => {
  const router = require("../routes/welfare")();
  const guards = (m, p) => router.stack.find((l) => l.route && l.route.path === p && l.route.methods[m]).route.stack.length;
  assert.strictEqual(guards("get", "/settings"), 3);
  assert.strictEqual(guards("put", "/settings"), 3);
  assert.strictEqual(guards("get", "/summary/preview"), 3);
  assert.strictEqual(guards("post", "/summary/send-now"), 3);
  assert.strictEqual(guards("get", "/contacts/:studentId"), 1, "the handler checks the role and pages itself");
  const src = read("routes/welfare.js");
  assert.strictEqual((src.match(/authorize\("admin", "module_admin"\)/g) || []).length, 3);
});

/* ---------- remind all overdue ---------- */
test("remindAllOverdue: reminds each overdue student once, skips those reminded in the last minute", async () => {
  const exit = new Date(NOW - 3 * HOUR);
  const rows = [
    { id: 7, duration: 60, exit_time: exit, last_reminder_at: null },            // overdue
    { id: 8, duration: 60, exit_time: exit, last_reminder_at: new Date(NOW - 20000) }, // overdue, just reminded
    { id: 9, duration: 600, exit_time: exit, last_reminder_at: null },           // not yet due
  ];
  const full = (id) => ({ id, student_id: 40 + id, leave_type: "short_stay", status: "approved", duration: 60, exit_time: exit, reentry_time: null,
    student_name: "Achieng Otieno", admissionNo: "ADM", studentClass: "F2A", student_phone: "0711000222", reminder_count: 0, last_reminder_at: null });
  const { pool, log } = makeMockPool([
    ["FROM leave_outs lo WHERE lo.exit_time IS NOT NULL AND lo.reentry_time IS NULL", () => rows],
    ["FROM leave_outs lo LEFT JOIN Students s ON s.id = lo.student_id WHERE lo.id = @id", (i) => [full(i.id)]],
    ["FROM student_admission_details WHERE student_id = @sid", () => [{ guardian1_name: "Mary", guardian1_phone: "0722000111" }]],
    ["FROM SchoolSettings", () => [{ schoolName: "Kisumu Girls" }]],
  ]);
  const sms = [];
  const deps = { notifyUsers: async () => {}, sendSms: async (_t, to) => { sms.push(to); return { sent: true }; } };
  const out = await X.remindAllOverdue(pool, { to: "both", role: "admin", actorName: "Office", now: NOW, deps });
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.body.overdue, 2);
  assert.strictEqual(out.body.done, 1);
  assert.strictEqual(out.body.skipped, 1);
  assert.strictEqual(sms.length, 2, "student + parent of leave 7 only");
  assert.ok(/Reminded 1 of 2 overdue students/.test(out.body.message));
  assert.strictEqual(log.filter((l) => /SET reminder_count/.test(l.sql)).length, 1);

  assert.strictEqual((await X.remindAllOverdue(pool, { to: "everyone", role: "admin", now: NOW, deps })).status, 400);
  const empty = makeMockPool([["FROM leave_outs lo WHERE lo.exit_time IS NOT NULL", () => [rows[2]]]]);
  const none = await X.remindAllOverdue(empty.pool, { to: "student", role: "admin", now: NOW, deps });
  assert.strictEqual(none.body.done, 0);
  assert.ok(/Nobody is overdue/.test(none.body.message));
});

test("route POST /leave-outs/outside/remind-overdue exists behind the staff role check, before /:id/remind", () => {
  const router = require("../routes/leaveOutRoutes")(Promise.resolve({}), require("mssql"));
  const paths = router.stack.filter((l) => l.route && l.route.methods.post).map((l) => l.route.path);
  const i = paths.indexOf("/outside/remind-overdue");
  assert.ok(i >= 0);
  assert.ok(i < paths.indexOf("/:id/remind"));
  const layer = router.stack.find((l) => l.route && l.route.path === "/outside/remind-overdue");
  assert.strictEqual(layer.route.stack.length, 2);
});

/* ---------- schema ---------- */
test("schema: welfare_settings, gate_visitors (+ index) and the pick-up columns on leave_outs", () => {
  const src = read("utils/ensureSchema.js");
  assert.ok(/name='welfare_settings'[\s\S]{0,80}CREATE TABLE welfare_settings/.test(src));
  assert.ok(/name='gate_visitors'[\s\S]{0,80}CREATE TABLE gate_visitors/.test(src));
  assert.ok(src.includes("CREATE INDEX IX_gate_visitors_time_in ON gate_visitors (time_in)"));
  for (const c of ["pickup_code_hash", "pickup_code_sent_at", "pickup_code_tries", "pickup_method", "collected_by_name", "collected_by_id_no", "collected_by_relation", "collected_by_phone"]) {
    assert.ok(src.includes(`["${c}", `), c);
  }
  assert.ok(!/dbo\.(welfare_settings|gate_visitors)/.test(src));
});
