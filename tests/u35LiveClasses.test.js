/* Update 35 — Live Classes: rules (access, billing, trials, seats, attendance, recap), LiveKit tokens and
   teacher controls, the money flow (STK -> access -> 80/20 earnings -> payout), the three logins
   (learner / creator / school) and the M-Pesa hook.
   Mocked pool only: SQL syntax is NOT verified on a real SQL Server. */
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool } = require("./helpers/mockPool");
suite("u35LiveClasses.test.js");
const jwt = require("jsonwebtoken");
const express = require("express");
const http = require("http");
const R = require("../utils/live/rules");
const S = require("../utils/live/service");
const LK = require("../utils/live/livekit");
const { STATEMENTS, ensureLiveSchema } = require("../utils/live/schema");
const createRouter = require("../routes/live");
const createHooks = require("../routes/liveHooks");
const { hookToken } = require("../services/studentFees/util");

const SET = R.mergeSettings({});
const NOW = new Date("2026-12-01T08:00:00Z");
const LKENV = { LIVEKIT_URL: "wss://demo.livekit.cloud", LIVEKIT_API_KEY: "APIdemo", LIVEKIT_API_SECRET: "s3cret-s3cret-s3cret-s3cret-s3cret-42", NODE_ENV: "test" };
const room = (o = {}) => ({ id: 7, scope: "public", status: "open", price: 300, billing: "once", max_seats: 3, trial_free: true, contributor_id: 11, tenant: null, teacher_id: null, cohosts: [], audience: { classes: [], studentIds: [] }, title: "KCSE Chemistry revision", owner_name: "Mr Otieno", ...o });
const sess = (o = {}) => ({ id: 40, room_id: 7, status: "scheduled", starts_at: new Date(NOW.getTime() + 3600000), duration_min: 60, locked: false, ...o });

/* ---------------- rules ---------------- */
test("rules: settings default to teacher 80 % / Doravo 20 %, KSh 500 payout minimum; split and identities", () => {
  assert.strictEqual(SET.commissionPct, 20);
  assert.strictEqual(SET.minPayout, 500);
  assert.deepStrictEqual(R.split(500, SET.commissionPct), { gross: 500, commission: 100, net: 400 });
  assert.strictEqual(R.mergeSettings({ commissionPct: 95 }).commissionPct, 20, "silly commission refused");
  assert.strictEqual(R.memberKey({ kind: "learner", id: 5 }), "L:5");
  assert.strictEqual(R.memberKey({ kind: "student", tenant: "Asumbi", id: 9 }), "S:asumbi:9");
  assert.deepStrictEqual(R.parseKey("S:asumbi:9"), { kind: "student", tenant: "asumbi", id: 9 });
  assert.deepStrictEqual(R.parseKey("C:12"), { kind: "contributor", tenant: null, id: 12 });
  assert.strictEqual(R.parseKey("L:asumbi:5"), null, "a learner key never carries a school");
  assert.strictEqual(R.parseKey("S:9"), null, "a student key always carries a school");
  assert.strictEqual(R.parseKey("X:1"), null);
});

test("rules: room input — school rooms need an audience and are free; public rooms need a price in range and a description", () => {
  let r = R.cleanRoom({ title: "Form 3 Physics", subject: "Physics", price: 999 }, { scope: "school", settings: SET });
  assert.ok(r.problems.some((p) => /class or student/.test(p)));
  r = R.cleanRoom({ title: "Form 3 Physics", subject: "Physics", price: 999, audience: { classes: ["form 3 east", "FORM 3 EAST"], studentIds: [4, "4", -1] } }, { scope: "school", settings: SET });
  assert.deepStrictEqual(r.problems, []);
  assert.strictEqual(r.room.price, 0, "school rooms are always free");
  assert.deepStrictEqual(r.room.audience, { classes: ["FORM 3 EAST"], studentIds: [4] });
  r = R.cleanRoom({ title: "Ch", subject: "Chemistry", price: 20, description: "short" }, { scope: "public", settings: SET });
  assert.ok(r.problems.some((p) => /lowest price/.test(p)) && r.problems.some((p) => /40 letters/.test(p)) && r.problems.some((p) => /title/.test(p)));
  r = R.cleanRoom({ title: "KCSE Chemistry revision", subject: "Chemistry", price: "350", billing: "monthly", description: "Weekly revision of the whole KCSE syllabus with past papers and marking." }, { scope: "public", settings: SET });
  assert.deepStrictEqual(r.problems, []);
  assert.strictEqual(r.room.price, 350); assert.strictEqual(r.room.billing, "monthly"); assert.strictEqual(r.room.trialFree, true, "trial on by default");
  assert.strictEqual(R.cleanRoom({ title: "Free maths club", subject: "Maths", price: 0, description: "x".repeat(50) }, { scope: "public", settings: SET }).room.trialFree, false, "no trial on a free class");
  assert.strictEqual(R.priceText({ price: 350, billing: "monthly" }), "KSh 350 / month");
  assert.strictEqual(R.priceText({ price: 0, billing: "once" }), "Free");
});

test("rules: lessons — time checks, weekly repeats; reminders only once and only soon", () => {
  assert.ok(R.cleanSession({ startsAt: "2026-11-30T08:00:00Z" }, { now: NOW }).problems[0].includes("passed"));
  const ok = R.cleanSession({ startsAt: "2026-12-02T08:00:00Z", durationMin: 9999 }, { now: NOW });
  assert.deepStrictEqual(ok.problems, []); assert.strictEqual(ok.session.durationMin, 60, "absurd duration falls back");
  const weeks = R.repeatWeekly("2026-12-02T08:00:00Z", 3);
  assert.deepStrictEqual(weeks.map((d) => d.toISOString().slice(0, 10)), ["2026-12-02", "2026-12-09", "2026-12-16"]);
  assert.strictEqual(R.repeatWeekly(NOW, 99).length, 26);
  const due = R.dueReminders([sess({ starts_at: new Date(NOW.getTime() + 10 * 60000) }), sess({ id: 2, starts_at: new Date(NOW.getTime() + 40 * 60000) }), sess({ id: 3, reminder_sent: true, starts_at: new Date(NOW.getTime() + 5 * 60000) })], NOW);
  assert.deepStrictEqual(due.map((s) => s.id), [40]);
  const ics = R.icsFor({ uid: "live-40", title: "Chem; revision", startsAt: "2026-12-02T08:00:00Z", durationMin: 90, url: "https://x/y" });
  assert.ok(ics.includes("DTSTART:20261202T080000Z") && ics.includes("DTEND:20261202T093000Z") && ics.includes("Chem\\; revision") && ics.includes("TRIGGER:-PT15M"));
});

test("rules: who may enter — school audience by class or name; public by paid / free / trial access; suspended rooms nobody", () => {
  const school = room({ scope: "school", tenant: "asumbi", teacher_id: 3, cohosts: [8], contributor_id: null, audience: { classes: ["FORM 3 EAST"], studentIds: [99] } });
  assert.strictEqual(R.roleInRoom(school, { kind: "teacher", tenant: "asumbi", id: 3 }), "host");
  assert.strictEqual(R.roleInRoom(school, { kind: "teacher", tenant: "asumbi", id: 8 }), "host", "co-teacher");
  assert.strictEqual(R.roleInRoom(school, { kind: "teacher", tenant: "other", id: 3 }), null, "same id in another school is nobody");
  assert.strictEqual(R.roleInRoom(school, { kind: "student", tenant: "asumbi", id: 5, className: "form 3 east " }), "member");
  assert.strictEqual(R.roleInRoom(school, { kind: "student", tenant: "asumbi", id: 99, className: "FORM 1" }), "member", "picked by name");
  assert.strictEqual(R.roleInRoom(school, { kind: "student", tenant: "asumbi", id: 6, className: "FORM 2" }), null);
  assert.strictEqual(R.roleInRoom(school, { kind: "office", tenant: "asumbi", id: 1 }), "observer");
  assert.strictEqual(R.roleInRoom(school, { kind: "learner", id: 5 }), null);
  const pub = room();
  assert.strictEqual(R.roleInRoom(pub, { kind: "contributor", id: 11 }), "host");
  assert.strictEqual(R.roleInRoom(pub, { kind: "teacher", tenant: "asumbi", id: 3, contributorId: 11 }), "host", "school teacher selling through their creator account");
  assert.strictEqual(R.roleInRoom(pub, { kind: "learner", id: 5 }, []), null);
  assert.strictEqual(R.roleInRoom(pub, { kind: "learner", id: 5 }, [{ status: "active", session_id: null, expires_at: null }]), "member");
  assert.strictEqual(R.roleInRoom(pub, { kind: "learner", id: 5 }, [{ status: "active", session_id: null, expires_at: new Date(NOW.getTime() - 1) }], null, NOW), null, "monthly access expired");
  assert.strictEqual(R.roleInRoom(pub, { kind: "learner", id: 5 }, [{ status: "active", session_id: 40 }], sess(), NOW), "member", "paid for this lesson");
  assert.strictEqual(R.roleInRoom(pub, { kind: "learner", id: 5 }, [{ status: "active", session_id: 41 }], sess(), NOW), null, "paid for another lesson");
  assert.strictEqual(R.roleInRoom(pub, { kind: "learner", id: 5 }, [{ status: "revoked", session_id: null }]), null, "refunded");
  assert.strictEqual(R.roleInRoom(room({ status: "suspended" }), { kind: "contributor", id: 11 }), null);
});

test("rules: join decision — waiting lobby before start, locked lessons keep people already in, ended -> recap", () => {
  const r = room();
  assert.strictEqual(R.joinDecision({ room: r, session: sess(), role: "host", now: NOW }).ok, true, "the teacher can always open it");
  let d = R.joinDecision({ room: r, session: sess({ starts_at: new Date(NOW.getTime() + 10 * 60000) }), role: "member", now: NOW, settings: SET });
  assert.strictEqual(d.ok, false); assert.strictEqual(d.waiting, true);
  d = R.joinDecision({ room: r, session: sess({ starts_at: new Date(NOW.getTime() + 3 * 3600000) }), role: "member", now: NOW, settings: SET });
  assert.strictEqual(d.waiting, false);
  assert.strictEqual(R.joinDecision({ room: r, session: sess({ status: "live" }), role: "member", now: NOW }).ok, true);
  assert.ok(/locked/.test(R.joinDecision({ room: r, session: sess({ status: "live", locked: true }), role: "member", now: NOW }).reason));
  assert.strictEqual(R.joinDecision({ room: r, session: sess({ status: "live", locked: true }), role: "member", now: NOW, alreadyIn: true }).ok, true);
  assert.ok(/recap/.test(R.joinDecision({ room: r, session: sess({ status: "ended" }), role: "member", now: NOW }).reason));
  assert.ok(/Enrol/.test(R.joinDecision({ room: r, session: sess(), role: null }).reason));
});

test("rules: buying — seats, already enrolled, per-lesson, monthly renewal extends from the current expiry; free trial once", () => {
  assert.ok(/full/.test(R.purchaseProblem({ room: room(), seatsTaken: 3, now: NOW })));
  assert.strictEqual(R.purchaseProblem({ room: room(), seatsTaken: 2, now: NOW }), null);
  assert.ok(/already enrolled/.test(R.purchaseProblem({ room: room(), access: [{ status: "active", session_id: null, source: "paid" }], now: NOW })));
  assert.strictEqual(R.purchaseProblem({ room: room(), access: [{ status: "active", session_id: 40, source: "trial" }], seatsTaken: 1, now: NOW }), null, "a trial does not block buying");
  assert.ok(/free/.test(R.purchaseProblem({ room: room({ price: 0 }), now: NOW })));
  assert.ok(/Choose the lesson/.test(R.purchaseProblem({ room: room({ billing: "session" }), now: NOW })));
  assert.strictEqual(R.purchaseProblem({ room: room({ billing: "session" }), session: sess(), seatsTaken: 99, now: NOW }), null, "per-lesson classes have no seat cap on the whole class");
  const monthly = room({ billing: "monthly" });
  assert.strictEqual(R.purchaseProblem({ room: monthly, access: [{ status: "active", session_id: null, source: "paid", expires_at: new Date(NOW.getTime() + 86400000) }], seatsTaken: 3, now: NOW }), null, "renew even when full");
  const g1 = R.grantFor(monthly, { paidAt: NOW });
  assert.strictEqual(g1.expiresAt.toISOString(), "2026-12-31T08:00:00.000Z");
  const g2 = R.grantFor(monthly, { paidAt: NOW, currentExpiry: "2026-12-10T08:00:00Z" });
  assert.strictEqual(g2.expiresAt.toISOString(), "2027-01-09T08:00:00.000Z", "renewing early keeps the remaining days");
  assert.deepStrictEqual(R.grantFor(room({ billing: "session" }), { sessionId: 40 }), { sessionId: 40, expiresAt: null });
  assert.strictEqual(R.trialProblem({ room: room(), session: sess(), access: [], everTrial: false, now: NOW }), null);
  assert.ok(/already used/.test(R.trialProblem({ room: room(), session: sess(), everTrial: true, now: NOW })));
  assert.ok(/no free trial/.test(R.trialProblem({ room: room({ trial_free: false }), session: sess(), now: NOW })));
});

test("rules: attendance counts only real presence; recap is cleaned and capped", () => {
  assert.strictEqual(R.heartbeatSeconds(new Date(NOW.getTime() - 30000), NOW), 30);
  assert.strictEqual(R.heartbeatSeconds(new Date(NOW.getTime() - 5 * 60000), NOW), 0, "a 5-minute gap is not counted");
  const sum = R.attendanceSummary([{ member_key: "L:1", member_name: "Amina", seconds: 3000 }, { member_key: "L:2", member_name: "Brian", seconds: 600 }, { member_key: "C:1", role: "host", seconds: 3600 }], 60);
  assert.strictEqual(sum.count, 2, "the teacher is not in the register");
  assert.deepStrictEqual(sum.rows.map((r) => [r.name, r.pct, r.status]), [["Amina", 83, "present"], ["Brian", 17, "brief"]]);
  const rc = R.cleanRecap({ boards: [{ key: "b1", strokes: [{ c: "red", w: 999, p: [0.1, 0.2, 2, -1] }, { p: [0.5] }] }], chat: [{ n: "Amina", t: "  Hello  " }, { n: "x", t: "" }], polls: [{ q: "2+2?", options: ["3", "4"], votes: [1, 9], correct: 1 }] });
  assert.deepStrictEqual(rc.boards[0].strokes, [{ c: "#111111", w: 3, e: false, p: [0.1, 0.2, 1, 0] }]);
  assert.deepStrictEqual(rc.chat.map((m) => m.t), ["Hello"]);
  assert.strictEqual(rc.polls[0].correct, 1);
  const a = R.livekitRoomName(40, "k"), b = R.livekitRoomName(40, "other");
  assert.ok(/^dv-40-[0-9a-f]{16}$/.test(a) && a !== b, "room names cannot be guessed without the secret");
});

/* ---------------- LiveKit ---------------- */
test("livekit: token grants — teacher publishes camera/mic/screen and is room admin; students watch + chat only; not set up -> 503", async () => {
  assert.strictEqual(LK.isConfigured({}), false);
  assert.throws(() => LK.accessToken({ identity: "L:1", room: "r" }, {}), /not set up/);
  const t = LK.accessToken({ identity: "C:11", name: "Mr Otieno", room: "dv-40-x", metadata: { role: "host" }, canPublish: true, sources: LK.SOURCES_HOST, roomAdmin: true }, LKENV);
  const d = jwt.verify(t, LKENV.LIVEKIT_API_SECRET, { algorithms: ["HS256"] });
  assert.strictEqual(d.iss, "APIdemo"); assert.strictEqual(d.sub, "C:11"); assert.strictEqual(d.name, "Mr Otieno");
  assert.deepStrictEqual(d.video.canPublishSources, ["camera", "microphone", "screen_share", "screen_share_audio"]);
  assert.strictEqual(d.video.roomAdmin, true); assert.strictEqual(d.video.room, "dv-40-x"); assert.strictEqual(JSON.parse(d.metadata).role, "host");
  const s = jwt.verify(LK.accessToken({ identity: "L:1", room: "dv-40-x" }, LKENV), LKENV.LIVEKIT_API_SECRET);
  assert.strictEqual(s.video.canPublish, false); assert.strictEqual(s.video.canPublishData, true); assert.strictEqual(s.video.roomAdmin, undefined);
  // teacher controls call the RoomService API with an admin token
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body), auth: opts.headers.Authorization }); return { ok: true, status: 200, text: async () => JSON.stringify(url.endsWith("ListParticipants") ? { participants: [
    { identity: "C:11", tracks: [{ sid: "TR_h", source: "MICROPHONE", type: "AUDIO" }] },
    { identity: "L:1", tracks: [{ sid: "TR_a", source: "MICROPHONE", type: "AUDIO", muted: false }, { sid: "TR_v", source: "CAMERA", type: "VIDEO" }] },
    { identity: "L:2", tracks: [{ sid: "TR_b", source: "MICROPHONE", type: "AUDIO", muted: true }] }] } : {}) }; };
  await LK.setPermission("dv-40-x", "L:1", { canPublish: true, sources: LK.SOURCES_SPEAKER_AUDIO }, { env: LKENV, fetchImpl });
  assert.strictEqual(calls[0].url, "https://demo.livekit.cloud/twirp/livekit.RoomService/UpdateParticipant");
  assert.deepStrictEqual(calls[0].body.permission, { can_subscribe: true, can_publish: true, can_publish_data: true, can_publish_sources: ["MICROPHONE"] });
  assert.strictEqual(jwt.verify(calls[0].auth.slice(7), LKENV.LIVEKIT_API_SECRET).video.roomAdmin, true);
  const muted = await LK.muteAll("dv-40-x", ["C:11"], { env: LKENV, fetchImpl });
  assert.strictEqual(muted, 1, "only the student's open microphone; never the teacher, never a camera");
  assert.deepStrictEqual(calls.filter((c) => c.url.endsWith("MutePublishedTrack")).map((c) => c.body.track_sid), ["TR_a"]);
});

/* ---------------- schema ---------------- */
test("schema: every table IF NOT EXISTS, once per pool; notes in the database (survive Render redeploys)", async () => {
  assert.ok(STATEMENTS.every((s) => /IF NOT EXISTS/.test(s)));
  for (const t of ["live_rooms", "live_sessions", "live_notes", "live_learners", "live_access", "live_orders", "live_earnings", "live_payouts", "live_attendance", "live_ratings", "live_notices", "live_audit", "live_settings"]) assert.ok(STATEMENTS.some((s) => s.includes(`CREATE TABLE ${t}`)), t);
  assert.ok(STATEMENTS.some((s) => /data VARBINARY\(MAX\)/.test(s)));
  assert.ok(STATEMENTS.some((s) => /UX_live_orders_receipt[\s\S]*WHERE mpesa_receipt IS NOT NULL/.test(s)), "one receipt pays one order");
  const { pool, log } = makeMockPool([]);
  await ensureLiveSchema(pool); await ensureLiveSchema(pool);
  assert.strictEqual(log.length, STATEMENTS.length);
});

/* ---------------- money flow ---------------- */
function moneyPool(state) {
  return makeMockPool([
    ["SELECT TOP 1 * FROM live_rooms WHERE id = @id", () => [{ ...state.room, audience_json: "{}", settings_json: "{}", cohosts_json: "[]" }]],
    ["SELECT TOP 1 * FROM live_sessions WHERE id = @id", () => (state.session ? [state.session] : [])],
    ["FROM live_access WHERE room_id = @r AND member_key = @m", () => state.access],
    ["SELECT COUNT(DISTINCT member_key) AS n FROM live_access", () => [{ n: state.seats || 0 }]],
    ["INSERT INTO live_orders", (i) => { state.order = { id: state.oid || 501, room_id: i.r, session_id: i.se, member_key: i.m, member_name: i.n, phone: i.ph, amount: i.a, pay_amount: i.pa, status: "pending", created_at: NOW }; return [{ id: state.oid || 501 }]; }],
    ["UPDATE live_orders SET checkout_request_id", (i) => { state.order.checkout_request_id = i.co; return []; }],
    ["UPDATE live_orders SET status = 'failed'", (i) => { state.order.status = "failed"; state.order.failure_reason = i.f; return []; }],
    ["SELECT TOP 1 * FROM live_orders WHERE id = @id", () => (state.order ? [state.order] : [])],
    ["SELECT TOP 1 id, status FROM live_orders WHERE checkout_request_id = @co", (i) => (state.order && state.order.checkout_request_id === i.co ? [{ id: state.order.id, status: state.order.status }] : [])],
    ["UPDATE live_orders SET status = 'paid'", (i) => { if (state.order.status === "paid") return []; state.order.status = "paid"; state.order.mpesa_receipt = i.rc; return [{ id: state.order.id }]; }],
    ["UPDATE live_access SET status = 'active'", () => state.updAccess || []],
    ["INSERT INTO live_access", (i) => { state.granted.push({ ...i }); return [{ id: 900 + state.granted.length }]; }],
    ["INSERT INTO live_earnings", (i) => { state.earned.push({ ...i }); return []; }],
    ["INSERT INTO live_notices", (i) => { state.notices.push(i.t); return []; }],
  ]);
}

test("money: M-Pesa prompt -> callback -> access for the learner + 80/20 earnings for the teacher; idempotent; wrong amount refused", async () => {
  const state = { room: room({ price: 300 }), access: [], granted: [], earned: [], notices: [] };
  const { pool, log } = moneyPool(state);
  const pushes = [];
  const out = await S.startOrder(pool, { roomId: 7, member: { kind: "learner", id: 5, name: "Amina W" }, phone: "0712 345 678" },
    { stkPush: async (t, a) => { pushes.push({ t, ...a }); return { checkoutRequestId: "ws_CO_1", merchantRequestId: "m1" }; }, callbackUrl: "https://api/x" }, NOW);
  assert.strictEqual(out.orderId, 501);
  assert.deepStrictEqual(pushes[0], { t: "market", phone: "254712345678", amount: 300, accountRef: "DCL501", description: "Doravo class ", callbackUrl: "https://api/x" });
  assert.strictEqual(state.order.member_key, "L:5");
  // a status query never pays
  assert.strictEqual((await S.orderStatus(pool, "L:5", 501, {}, NOW)).status, "pending");
  await assert.rejects(() => S.orderStatus(pool, "L:6", 501, {}, NOW), /not found/, "someone else's order");
  const r = await S.handleStkCallback(pool, { checkoutRequestId: "ws_CO_1", state: "success", receipt: "SKL4ABCD12", amount: 300, paidAt: NOW }, SET);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(state.granted.length, 1);
  assert.strictEqual(state.granted[0].m, "L:5"); assert.strictEqual(state.granted[0].s, "paid"); assert.strictEqual(state.granted[0].e, null, "one-off = no expiry");
  assert.deepStrictEqual([state.earned[0].g, state.earned[0].cm, state.earned[0].n, state.earned[0].c], [300, 60, 240, 11]);
  assert.strictEqual(state.earned[0].av.toISOString(), "2026-12-04T08:00:00.000Z", "payable after the 3-day refund window");
  assert.ok(state.notices[0].includes("You are enrolled"));
  const again = await S.handleStkCallback(pool, { checkoutRequestId: "ws_CO_1", state: "success", receipt: "SKL4ABCD12", amount: 300 }, SET);
  assert.strictEqual(again.already, true); assert.strictEqual(state.earned.length, 1, "Safaricom retries never pay twice");
  assert.ok(log.some((l) => l.sql.includes("UPDATE live_orders SET status = 'paid'") && l.sql.includes("WHERE id = @id AND status IN ('pending','failed','cancelled')")));
  // underpaid
  const st2 = { room: room({ price: 300 }), access: [], granted: [], earned: [], notices: [], order: { id: 502, room_id: 7, member_key: "L:5", amount: 300, status: "pending" } };
  const p2 = moneyPool(st2).pool;
  assert.strictEqual((await S.completePayment(p2, 502, { receipt: "SKL4ABCD13", amount: 100 }, SET)).reason, "underpaid");
  assert.strictEqual(st2.granted.length, 0);
});

// update 71: the learner types the amount (pay more = the rest stays in the Doravo wallet) or pays from the wallet
test("wallet (u71): pay more -> enrolled and the rest stays in the learner's wallet; next class paid from the wallet with no prompt; too little refused", async () => {
  const WST = require("../utils/wallet/store");
  const wallet = WST.memoryStore();
  const state = { room: room({ price: 300 }), access: [], granted: [], earned: [], notices: [] };
  const { pool } = moneyPool(state);
  const pushes = [];
  const stk = async (t, a) => { pushes.push({ t, ...a }); return { checkoutRequestId: "ws_CO_1", merchantRequestId: "m1" }; };
  await assert.rejects(() => S.startOrder(pool, { roomId: 7, member: { kind: "learner", id: 5, name: "Amina W" }, phone: "0712345678", amount: 200 }, { stkPush: stk, wallet, settings: SET }, NOW), (e) => e.status === 400 && /at least KSh 300/.test(e.message));
  const out = await S.startOrder(pool, { roomId: 7, member: { kind: "learner", id: 5, name: "Amina W" }, phone: "0712345678", amount: 1000 }, { stkPush: stk, wallet, settings: SET }, NOW);
  assert.deepStrictEqual([out.amount, out.payAmount, pushes[0].amount], [300, 1000, 1000], "the prompt asks for what the learner typed");
  assert.strictEqual(state.order.pay_amount, 1000);
  const r = await S.handleStkCallback(pool, { checkoutRequestId: "ws_CO_1", state: "success", receipt: "SKL4ABCD12", amount: 1000, paidAt: NOW }, SET, wallet);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(state.granted.length, 1, "enrolled");
  assert.strictEqual(state.earned[0].g, 300, "the teacher's share is on the price, not on the extra");
  const own = require("../utils/wallet/rules").owner("live", "L:5");
  assert.strictEqual((await wallet.wallet(own)).balance, 700, "KSh 700 stays in the wallet");
  await S.handleStkCallback(pool, { checkoutRequestId: "ws_CO_1", state: "success", receipt: "SKL4ABCD12", amount: 1000, paidAt: NOW }, SET, wallet);
  assert.strictEqual((await wallet.wallet(own)).balance, 700, "a repeated callback changes nothing");
  // the next class: from the wallet, no M-Pesa prompt
  const st2 = { oid: 502, room: room({ id: 8, price: 300 }), access: [], granted: [], earned: [], notices: [] };
  const p2 = moneyPool(st2).pool;
  const w = await S.startOrder(p2, { roomId: 8, member: { kind: "learner", id: 5, name: "Amina W" }, useWallet: true }, { stkPush: async () => { throw new Error("no prompt"); }, wallet, settings: SET }, NOW);
  assert.deepStrictEqual([w.status, w.paidFrom, w.balance], ["paid", "wallet", 400]);
  assert.strictEqual(st2.granted.length, 1);
  assert.strictEqual(st2.order.phone, "", "no phone needed");
  // wallet too small for "Pay from wallet"
  const st3 = { oid: 503, room: room({ id: 9, price: 500 }), access: [], granted: [], earned: [], notices: [] };
  await assert.rejects(() => S.startOrder(moneyPool(st3).pool, { roomId: 9, member: { kind: "learner", id: 5 }, useWallet: true }, { stkPush: stk, wallet, settings: SET }, NOW), (e) => e.status === 409 && /KSh 100/.test(e.message));
  // M-Pesa paid less than the price (wallet empty meanwhile): the money waits in the wallet, nothing is given
  const st4 = { oid: 504, room: room({ id: 10, price: 900 }), access: [], granted: [], earned: [], notices: [] };
  const p4 = moneyPool(st4).pool;
  await S.startOrder(p4, { roomId: 10, member: { kind: "learner", id: 6 }, phone: "0712345678", amount: 900 }, { stkPush: stk, wallet, settings: SET }, NOW);
  const r4 = await S.handleStkCallback(p4, { checkoutRequestId: "ws_CO_1", state: "success", receipt: "SKL4ABCD99", amount: 500, paidAt: NOW }, SET, wallet);
  assert.deepStrictEqual([r4.ok, r4.inWallet], [false, true]);
  assert.strictEqual(st4.granted.length, 0); assert.strictEqual(st4.order.status, "failed");
  assert.strictEqual((await wallet.wallet(require("../utils/wallet/rules").owner("live", "L:6"))).balance, 500, "never lost");
});

test("money: full class / already enrolled are refused before any M-Pesa prompt; M-Pesa not set up -> 503", async () => {
  const push = async () => { throw new Error("should not be called"); };
  let st = { room: room(), access: [], granted: [], earned: [], notices: [], seats: 3 };
  await assert.rejects(() => S.startOrder(moneyPool(st).pool, { roomId: 7, member: { kind: "learner", id: 5 }, phone: "0712345678" }, { stkPush: push }, NOW), /full/);
  st = { room: room(), access: [{ status: "active", session_id: null, source: "paid" }], granted: [], earned: [], notices: [] };
  await assert.rejects(() => S.startOrder(moneyPool(st).pool, { roomId: 7, member: { kind: "learner", id: 5 }, phone: "0712345678" }, { stkPush: push }, NOW), /already enrolled/);
  st = { room: room(), access: [], granted: [], earned: [], notices: [] };
  await assert.rejects(() => S.startOrder(moneyPool(st).pool, { roomId: 7, member: { kind: "learner", id: 5 }, phone: "123" }, { stkPush: push }, NOW), /M-Pesa number/);
  st = { room: room(), access: [], granted: [], earned: [], notices: [] };
  const noMpesa = async () => { throw Object.assign(new Error("not configured"), { status: 503 }); };
  await assert.rejects(() => S.startOrder(moneyPool(st).pool, { roomId: 7, member: { kind: "learner", id: 5 }, phone: "0712345678" }, { stkPush: noMpesa }, NOW), (e) => e.status === 503);
  assert.strictEqual(st.order.status, "failed");
});

test("money: monthly renewal extends access; school students can buy public classes with their school login (S: key)", async () => {
  const st = { room: room({ billing: "monthly", price: 400 }), access: [{ id: 1, session_id: null, status: "active", source: "paid", expires_at: new Date("2026-12-10T08:00:00Z") }], granted: [], earned: [], notices: [],
    updAccess: [{ id: 1 }], order: { id: 503, room_id: 7, member_key: "S:asumbi:12", member_name: "Kevin", amount: 400, status: "pending", phone: "254700000000" } };
  const { pool, log } = moneyPool(st);
  await S.completePayment(pool, 503, { receipt: "SKL4ABCD14", amount: 400, paidAt: NOW }, SET);
  const upd = log.find((l) => l.sql.startsWith("UPDATE live_access SET status = 'active'"));
  assert.ok(upd, "the existing access row is extended, not duplicated");
  assert.strictEqual(upd.inputs.e.toISOString(), "2027-01-09T08:00:00.000Z");
  assert.strictEqual(upd.inputs.m, "S:asumbi:12");
  assert.strictEqual(st.granted.length, 0);
  assert.deepStrictEqual([st.earned[0].n, st.earned[0].cm], [320, 80]);
});

test("payouts: monthly plan over KSh 500 from live earnings; refunds reverse held earnings and revoke access", async () => {
  const rows = [{ id: 1, contributor_id: 11, net: 240, status: "held", available_at: new Date("2026-11-20"), payout_id: null }, { id: 2, contributor_id: 11, net: 320, status: "held", available_at: new Date("2026-11-25"), payout_id: null },
    { id: 3, contributor_id: 12, net: 240, status: "held", available_at: new Date("2026-11-25"), payout_id: null }];
  const { pool } = makeMockPool([
    ["FROM live_earnings WHERE status = 'held' AND payout_id IS NULL", () => rows],
    ["FROM mkt_contributors WHERE id IN", () => [{ id: 11, display_name: "Mr Otieno", status: "verified", payout_phone: "254711111111" }, { id: 12, display_name: "Ms Njeri", status: "verified", payout_phone: "254722222222" }]],
  ]);
  const prev = await S.payoutPreview(pool, "2026-11", SET);
  assert.deepStrictEqual(prev.pay.map((p) => [p.contributorId, p.amount]), [[11, 560]]);
  assert.deepStrictEqual(prev.carry.map((p) => p.contributorId), [12], "below KSh 500 carries to next month");
  const st = { order: { id: 600, member_key: "L:5", amount: 300, status: "paid" } };
  const ref = makeMockPool([
    ["SELECT TOP 1 * FROM live_orders WHERE id = @id", () => [st.order]],
    ["SELECT TOP 1 id, status, payout_id FROM live_earnings WHERE order_id = @o", () => [{ id: 1, status: "held", payout_id: null }]],
  ]);
  await S.refundOrder(ref.pool, 600, "Teacher did not show up", "finance:x");
  const q = ref.log.find((l) => l.sql.includes("SET status = 'refunded'"));
  assert.ok(q && q.sql.includes("UPDATE live_access SET status = 'revoked'") && q.sql.includes("UPDATE live_earnings SET status = 'reversed'"));
  const paidOut = makeMockPool([["SELECT TOP 1 * FROM live_orders WHERE id = @id", () => [st.order]], ["FROM live_earnings WHERE order_id = @o", () => [{ id: 1, status: "paid", payout_id: 4 }]]]);
  await assert.rejects(() => S.refundOrder(paidOut.pool, 600, "x", "f"), /already been paid/);
});

test("rooms: only the owner (or co-teacher) manages a classroom; public rooms need a VERIFIED creator account", async () => {
  const school = S.hydrateRoom({ id: 1, scope: "school", tenant: "asumbi", teacher_id: 3, cohosts_json: "[8]", audience_json: "{}", settings_json: "{}" });
  assert.strictEqual(S.isHost(school, { kind: "teacher", tenant: "asumbi", id: 3 }), true);
  assert.strictEqual(S.isHost(school, { kind: "teacher", tenant: "asumbi", id: 8 }), true);
  assert.strictEqual(S.isHost(school, { kind: "teacher", tenant: "ngiya", id: 3 }), false);
  assert.strictEqual(S.isHost(school, { kind: "contributor", id: 3, contributorId: 3 }), false);
  const { pool } = makeMockPool([]);
  await assert.rejects(() => S.createRoom(pool, { kind: "contributor", id: 2, contributorId: 2, contributorStatus: "pending" }, { scope: "public" }, SET), /not verified/);
  await assert.rejects(() => S.createRoom(pool, { kind: "teacher", tenant: "asumbi", id: 3 }, { scope: "public" }, SET), /creator account/);
  await assert.rejects(() => S.createRoom(pool, { kind: "contributor", id: 2, contributorId: 2, contributorStatus: "verified" }, { scope: "school" }, SET), /school teacher/);
  const created = [];
  const p2 = makeMockPool([
    ["INSERT INTO live_rooms", (i) => { created.push(i); return [{ id: 77 }]; }],
    ["SELECT TOP 1 * FROM live_rooms WHERE id = @id", () => [{ id: 77, scope: "public", contributor_id: 2, title: "KCSE Chemistry revision", price: 350, billing: "monthly", max_seats: 100, status: "open", code: "ABCD2345", audience_json: "{}", settings_json: "{}", cohosts_json: "[]" }]],
  ]);
  const r = await S.createRoom(p2.pool, { kind: "contributor", id: 2, contributorId: 2, contributorStatus: "verified", name: "Mr Otieno" },
    { scope: "public", title: "KCSE Chemistry revision", subject: "Chemistry", price: 350, billing: "monthly", description: "Weekly revision of the whole KCSE syllabus with past papers.", publish: true }, SET);
  assert.strictEqual(r.id, 77); assert.strictEqual(created[0].cid, 2); assert.strictEqual(created[0].tid, null); assert.strictEqual(created[0].st, "open");
  assert.ok(/^[A-Z2-9]{8}$/.test(created[0].code));
});

/* ---------------- logins / router ---------------- */
async function serve(router) {
  const app = express(); app.use("/api/live", router);
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}/api/live`;
  const call = async (method, path, { token, body } = {}) => {
    const res = await fetch(base + path, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    let data = null; try { data = await res.json(); } catch { data = null; }
    return { status: res.status, data };
  };
  return { srv, call };
}
test("logins: a learner token is never a school login or a creator login; teach pages refuse learners; desk is Finance only", async () => {
  const { signLearner, readLearnerToken } = createRouter._test;
  const lt = signLearner({ id: 5 });
  assert.deepStrictEqual(readLearnerToken(lt).lid, 5);
  assert.throws(() => jwt.verify(lt, process.env.JWT_SECRET || "doravo_core_secret"), "a learner token does not verify as a school token");
  const { pool } = makeMockPool([["SELECT TOP 1 * FROM live_learners WHERE id = @id", () => [{ id: 5, name: "Amina", phone: "254712345678", status: "active" }]]]);
  const protect = (req, res) => res.status(401).json({ message: "school login required" });
  const router = createRouter({ livePool: async () => pool, protect, financeOnly: (q, s, n) => n(), reminders: false, env: { NODE_ENV: "test" }, readContributorToken: () => null,
    marketService: { contributorById: async () => null }, marketPool: async () => pool, moduleActive: async () => true });
  const { srv, call } = await serve(router);
  try {
    assert.strictEqual((await call("GET", "/teach/rooms", { token: lt })).status, 403, "learners cannot teach");
    assert.strictEqual((await call("GET", "/school/overview", { token: lt })).status, 403);
    assert.strictEqual((await call("GET", "/my/orders")).status, 401);
    assert.strictEqual((await call("GET", "/desk/overview", { token: lt })).status, 401, "desk goes through the school protect + financeOnly");
    const me = await call("GET", "/me", { token: lt });
    assert.strictEqual(me.status, 200); assert.strictEqual(me.data.kind, "learner"); assert.strictEqual(me.data.memberKey, "L:5");
    const meta = await call("GET", "/public/meta");
    assert.strictEqual(meta.data.settings.teacherPct, 80); assert.strictEqual(meta.data.videoReady, false);
    const bad = await call("POST", "/public/learner/signup", { body: { name: "Am", phone: "1", password: "x" } });
    assert.strictEqual(bad.status, 400);
  } finally { srv.close(); }
});

test("room: a member gets a watch-only LiveKit token for a live lesson (and sees enrolled on /classes/:id/me); the teacher gets publish + admin; strangers 403", async () => {
  const lt = createRouter._test.signLearner({ id: 5 });
  const rRow = { id: 7, scope: "public", status: "open", contributor_id: 11, title: "Chem", price: 300, billing: "once", max_seats: 50, code: "X", audience_json: "{}", settings_json: "{}", cohosts_json: "[]" };
  let access = [{ id: 1, session_id: null, status: "active", source: "paid", expires_at: null }];
  const { pool } = makeMockPool([
    ["SELECT TOP 1 * FROM live_learners WHERE id = @id", () => [{ id: 5, name: "Amina", phone: "254712345678", status: "active" }]],
    ["SELECT TOP 1 * FROM live_sessions WHERE id = @id", () => [{ id: 40, room_id: 7, status: "live", starts_at: NOW, duration_min: 60, locked: false }]],
    ["SELECT TOP 1 * FROM live_rooms WHERE id = @id", () => [rRow]],
    ["FROM live_access WHERE room_id = @r AND member_key = @m", () => access],
    ["FROM live_notes WHERE room_id = @id", () => [{ id: 3, room_id: 7, name: "Organic.pdf", mime: "application/pdf", kind: "pdf", size: 1000, downloadable: true }]],
    ["FROM live_settings", () => []],
  ]);
  const router = createRouter({ livePool: async () => pool, protect: (q, s) => s.status(401).end(), financeOnly: (q, s, n) => n(), reminders: false, env: LKENV,
    readContributorToken: (t) => (t === "creator-11" ? { cid: 11 } : null), marketService: { contributorById: async (p, id) => ({ id, kind: "independent", status: "verified", display_name: "Mr Otieno" }) }, marketPool: async () => pool });
  const { srv, call } = await serve(router);
  try {
    const m = await call("GET", "/room/40", { token: lt });
    assert.strictEqual(m.status, 200); assert.strictEqual(m.data.role, "member"); assert.strictEqual(m.data.canJoin, true);
    const g = jwt.verify(m.data.livekit.token, LKENV.LIVEKIT_API_SECRET).video;
    assert.strictEqual(g.canPublish, false); assert.strictEqual(g.canPublishData, true); assert.ok(g.room.startsWith("dv-40-"));
    assert.strictEqual(m.data.livekit.url, "wss://demo.livekit.cloud");
    const h = await call("GET", "/room/40", { token: "creator-11" });
    assert.strictEqual(h.data.role, "host");
    const hg = jwt.verify(h.data.livekit.token, LKENV.LIVEKIT_API_SECRET);
    assert.strictEqual(hg.video.canPublish, true); assert.strictEqual(hg.video.roomAdmin, true); assert.strictEqual(hg.sub, "C:11");
    assert.strictEqual((await call("POST", "/room/40/moderate", { token: lt, body: { action: "muteAll" } })).status, 403, "students cannot use teacher controls");
    const st = await call("GET", "/classes/7/me", { token: lt });
    assert.strictEqual(st.status, 200); assert.strictEqual(st.data.enrolled, true); assert.strictEqual(st.data.source, "paid");
    assert.deepStrictEqual(st.data.sessionIds, []); assert.strictEqual(st.data.usedTrial, false);
    assert.strictEqual((await call("GET", "/classes/7/me")).status, 401, "class status needs a login");
    access = [];
    const no = await call("GET", "/room/40", { token: lt });
    assert.strictEqual(no.status, 403); assert.ok(/Enrol/.test(no.data.message));
  } finally { srv.close(); }
});

/* ---------------- upgrade: student cameras, suspensions, LMS link ---------------- */
test("upgrade rules: LMS link is cleaned (lesson needs its course; public rooms ignore it) and media sources follow the grants", () => {
  const aud = { audience: { classes: ["FORM 3"], studentIds: [] } };
  let r = R.cleanRoom({ title: "Form 3 Physics live", subject: "Physics", ...aud, lms: { courseId: "12", lessonId: 5, courseTitle: "Physics F3", lessonTitle: "Waves" } }, { scope: "school", settings: SET });
  assert.deepStrictEqual(r.problems, []);
  assert.deepStrictEqual(r.room.lms, { courseId: 12, lessonId: 5, courseTitle: "Physics F3", lessonTitle: "Waves" });
  r = R.cleanRoom({ title: "Form 3 Physics live", subject: "Physics", ...aud, lms: { lessonId: 5, lessonTitle: "Waves" } }, { scope: "school", settings: SET });
  assert.ok(r.problems.some((p) => /LMS course first/.test(p)));
  r = R.cleanRoom({ title: "KCSE Chemistry revision", subject: "Chemistry", price: 0, description: "x".repeat(50), lms: { courseId: 12 } }, { scope: "public", settings: SET });
  assert.strictEqual(r.room.lms.courseId, null, "public classes carry no LMS link");
  const camRoom = { settings: { studentCams: true } };
  assert.deepStrictEqual(R.mediaSources(camRoom, { mic: false, cam: true }), ["camera"], "camera only: the student may share their camera without speaking");
  assert.deepStrictEqual(R.mediaSources(camRoom, { mic: true, cam: true }), ["microphone", "camera"]);
  assert.deepStrictEqual(R.mediaSources(camRoom, { mic: true, cam: false }), ["microphone"]);
  assert.deepStrictEqual(R.mediaSources({ settings: { studentCams: false } }, { mic: true, cam: true }), ["microphone"], "cameras stay off when the classroom does not allow them");
  assert.strictEqual(R.studentsMaySelfCamera(camRoom, "member"), true);
  assert.strictEqual(R.studentsMaySelfCamera(camRoom, "observer"), false);
  assert.ok(STATEMENTS.some((s) => s.includes("CREATE TABLE live_removals")), "suspensions table");
  assert.ok(STATEMENTS.some((s) => s.includes("ALTER TABLE live_rooms ADD lms_course_id")), "LMS columns added to existing classrooms");
});

test("upgrade service: a suspension is recorded per lesson, blocks the member, and can be lifted; heartbeat reports the credited seconds", async () => {
  const state = { removal: null };
  const { pool } = makeMockPool([
    ["DELETE FROM live_removals", () => { state.removal = null; return []; }],
    ["INSERT INTO live_removals", (i) => { state.removal = { session_id: i.s, room_id: i.r, member_key: i.m, member_name: i.n, reason: i.re, removed_by: i.by, created_at: NOW }; return []; }],
    ["FROM live_removals WHERE session_id = @s AND member_key = @m", (i) => (state.removal && i.m === "L:5" ? [state.removal] : [])],
  ]);
  const saved = await S.suspendMember(pool, { sessionId: 40, roomId: 7, memberKey: "L:5", memberName: "Amina", reason: "Removed by the teacher", by: "C:11" });
  // suspendMember's upsert ends by reading the row back through the same pool
  assert.ok(saved === null || saved.memberKey === "L:5");
  assert.strictEqual((await S.removalFor(pool, 40, "L:5")).reason, "Removed by the teacher");
  assert.strictEqual(await S.removalFor(pool, 40, "L:6"), null);
  await S.clearRemoval(pool, 40, "L:5");
  assert.strictEqual(await S.removalFor(pool, 40, "L:5"), null, "teacher allowed them back");
  const hb = makeMockPool([
    ["SELECT TOP 1 id, last_seen, seconds, joins FROM live_attendance", () => [{ id: 1, last_seen: new Date(Date.now() - 30000), seconds: 60, joins: 1 }]],
    ["UPDATE live_attendance SET seconds", () => []],
  ]).pool;
  const r = await S.heartbeat(hb, { session: { id: 40, room_id: 7 }, memberKey: "L:5", name: "Amina", role: "member" });
  assert.ok(r.credited >= 28 && r.credited <= 31, `credited ~30s, got ${r.credited}`);
});

test("upgrade room: student cameras are granted by token, the teacher can allow/stop camera and speaking separately, and removal suspends (no rejoin) until restored", async () => {
  const lt = createRouter._test.signLearner({ id: 5 });
  const state = { removed: null, perms: [], kicked: false };
  const rRow = { id: 7, scope: "public", status: "open", contributor_id: 11, title: "Chem", price: 0, billing: "once", max_seats: 50, code: "X", audience_json: "{}", settings_json: JSON.stringify({ studentCams: true }), cohosts_json: "[]" };
  const lk = { ...LK, setPermission: async (roomName, identity, perm) => { state.perms.push({ identity, perm }); }, removeParticipant: async () => { state.kicked = true; } };
  const { pool } = makeMockPool([
    ["SELECT TOP 1 * FROM live_learners WHERE id = @id", () => [{ id: 5, name: "Amina", phone: "254712345678", status: "active" }]],
    ["SELECT TOP 1 * FROM live_sessions WHERE id = @id", () => [{ id: 40, room_id: 7, status: "live", starts_at: NOW, duration_min: 60, locked: false }]],
    ["SELECT TOP 1 * FROM live_rooms WHERE id = @id", () => [rRow]],
    ["FROM live_access WHERE room_id = @r AND member_key = @m", () => [{ id: 1, session_id: null, status: "active", source: "free", expires_at: null }]],
    ["FROM live_notes WHERE room_id = @id", () => []],
    ["DELETE FROM live_removals", () => { state.removed = null; return []; }],
    ["INSERT INTO live_removals", (i) => { state.removed = { session_id: i.s, room_id: i.r, member_key: i.m, member_name: i.n, reason: i.re, removed_by: i.by, created_at: NOW }; return []; }],
    ["FROM live_removals WHERE session_id = @s AND member_key = @m", () => (state.removed ? [state.removed] : [])],
    ["INSERT INTO live_audit", () => []],
    ["FROM live_settings", () => []],
  ]);
  const router = createRouter({ livePool: async () => pool, protect: (q, s) => s.status(401).end(), financeOnly: (q, s, n) => n(), reminders: false, env: LKENV, livekit: lk,
    readContributorToken: (t) => (t === "creator-11" ? { cid: 11 } : null), marketService: { contributorById: async () => ({ id: 11, kind: "independent", status: "verified", display_name: "Mr Otieno" }) }, marketPool: async () => pool });
  const { srv, call } = await serve(router);
  try {
    const m = await call("GET", "/room/40", { token: lt });
    assert.strictEqual(m.status, 200);
    assert.deepStrictEqual(m.data.media, { camera: true, microphone: false }, "students may publish their camera, not their microphone");
    const g = jwt.verify(m.data.livekit.token, LKENV.LIVEKIT_API_SECRET).video;
    assert.strictEqual(g.canPublish, true); assert.deepStrictEqual(g.canPublishSources, ["camera"]);
    // teacher grants: camera only, mic+camera, then revoke mic (camera stays), then stop camera
    assert.strictEqual((await call("POST", "/room/40/moderate", { token: "creator-11", body: { action: "allowCamera", identity: "L:5" } })).status, 200);
    assert.deepStrictEqual(state.perms.at(-1).perm.sources, ["camera"]);
    await call("POST", "/room/40/moderate", { token: "creator-11", body: { action: "allowSpeak", identity: "L:5" } });
    assert.deepStrictEqual(state.perms.at(-1).perm.sources, ["microphone", "camera"]);
    await call("POST", "/room/40/moderate", { token: "creator-11", body: { action: "revokeSpeak", identity: "L:5" } });
    assert.deepStrictEqual(state.perms.at(-1).perm, { canPublish: true, sources: ["camera"] }, "ending the speaking turn keeps the student's own camera");
    await call("POST", "/room/40/moderate", { token: "creator-11", body: { action: "revokeCamera", identity: "L:5", withMic: false } });
    assert.deepStrictEqual(state.perms.at(-1).perm, { canPublish: false, sources: [] });
    // removal suspends: room, heartbeat and token are all refused with the suspension code
    const rem = await call("POST", "/room/40/moderate", { token: "creator-11", body: { action: "remove", identity: "L:5", name: "Amina", reason: "Removed by the teacher" } });
    assert.strictEqual(rem.status, 200); assert.strictEqual(rem.data.suspended, true); assert.strictEqual(state.kicked, true); assert.strictEqual(state.removed.member_key, "L:5");
    const blocked = await call("GET", "/room/40", { token: lt });
    assert.strictEqual(blocked.status, 403); assert.strictEqual(blocked.data.code, "LESSON_SUSPENDED"); assert.ok(/suspended/.test(blocked.data.message));
    assert.strictEqual((await call("POST", "/room/40/heartbeat", { token: lt, body: {} })).status, 403, "no heartbeat either: the suspension is hard");
    // the teacher can allow them back
    await call("POST", "/room/40/moderate", { token: "creator-11", body: { action: "restore", identity: "L:5" } });
    assert.strictEqual((await call("GET", "/room/40", { token: lt })).status, 200, "restored students can rejoin");
  } finally { srv.close(); }
});

test("upgrade LMS: heartbeat time in a linked lesson is credited to the student's LMS lesson progress (enrolled students only)", async () => {
  const credited = [];
  const tenant = makeMockPool([
    ["FROM Students WHERE id = @id", () => [{ id: 9, name: "Kevin", studentClass: "FORM 3" }]],
    ["FROM lms_course_enrolments", () => [{ status: "active" }]],
  ]).pool;
  const rRow = { id: 7, scope: "school", tenant: "asumbi", teacher_id: 3, status: "open", title: "Physics live", audience_json: JSON.stringify({ classes: ["FORM 3"], studentIds: [] }), settings_json: JSON.stringify({ studentCams: true }), cohosts_json: "[]", lms_course_id: 55, lms_lesson_id: 66, lms_course_title: "Physics F3", lms_lesson_title: "Waves" };
  const live = makeMockPool([
    ["SELECT TOP 1 * FROM live_sessions WHERE id = @id", () => [{ id: 40, room_id: 7, status: "live", starts_at: NOW, duration_min: 60, locked: false }]],
    ["SELECT TOP 1 * FROM live_rooms WHERE id = @id", () => [rRow]],
    ["FROM live_notes WHERE room_id = @id", () => []],
    ["SELECT TOP 1 id, last_seen, seconds, joins FROM live_attendance", () => [{ id: 1, last_seen: new Date(Date.now() - 30000), seconds: 60, joins: 1 }]],
    ["UPDATE live_attendance SET seconds", () => []],
    ["FROM live_removals WHERE session_id = @s AND member_key = @m", () => []],
    ["FROM live_settings", () => []],
  ]).pool;
  const router = createRouter({ livePool: async () => live, reminders: false, env: { NODE_ENV: "test" },
    protect: (req, res, next) => { req.user = { id: 9, role: "student", username: "kevin", tenant: "asumbi" }; req.pool = tenant; req.tenant = "asumbi"; next(); },
    financeOnly: (q, s, n) => n(), readContributorToken: () => null, marketService: { contributorById: async () => null }, marketPool: async () => live, moduleActive: async () => true,
    lmsProgress: { recordView: async (pool, courseId, lessonId, studentId, body, tenantKey) => { credited.push({ courseId, lessonId, studentId, body, tenantKey }); return { ok: true }; } } });
  const { srv, call } = await serve(router);
  try {
    const hb = await call("POST", "/room/40/heartbeat", { token: "school-token", body: {} });
    assert.strictEqual(hb.status, 200, JSON.stringify(hb.data));
    assert.strictEqual(credited.length, 1, "one LMS credit");
    assert.strictEqual(credited[0].courseId, 55); assert.strictEqual(credited[0].lessonId, 66); assert.strictEqual(credited[0].studentId, 9); assert.strictEqual(credited[0].tenantKey, "asumbi");
    assert.ok(credited[0].body.seconds >= 28 && credited[0].body.seconds <= 31, `seconds credited: ${credited[0].body.seconds}`);
    const roomRes = await call("GET", "/room/40", { token: "school-token" });
    assert.deepStrictEqual(roomRes.data.room.lms, { courseId: 55, lessonId: 66, courseTitle: "Physics F3", lessonTitle: "Waves" }, "the room carries its LMS link");
  } finally { srv.close(); }
});

/* ---------------- M-Pesa hook ---------------- */
test("hook: wrong token 404; a valid STK callback pays the order and tells the teacher; our failure -> 500 so Safaricom retries", async () => {
  const paid = [];
  const service = { livePool: null, getSettings: async () => SET, handleStkCallback: async (p, parsed) => { paid.push(parsed.checkoutRequestId); return { ok: true, already: false, room: { contributor_id: 11, title: "Chem" }, split: { net: 240 } }; } };
  const told = [];
  const router = createHooks({ service, livePool: async () => ({}), mpesa: { parseStkCallback: (b) => (b.ok ? { checkoutRequestId: "ws_CO_9", state: "success" } : null) },
    marketService: { notice: async (p, cid, t) => told.push([cid, t]) }, marketPool: async () => ({}) });
  const app = express(); app.use("/api/live/hooks", router);
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}/api/live/hooks`;
  try {
    const bad = await fetch(`${base}/stk/nope`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.strictEqual(bad.status, 404);
    const tok = hookToken("market", "live-stk");
    const ok = await fetch(`${base}/stk/${tok}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ok: true }) });
    assert.strictEqual(ok.status, 200); assert.strictEqual((await ok.json()).ResultCode, 0);
    assert.deepStrictEqual(paid, ["ws_CO_9"]);
    assert.strictEqual(told[0][0], 11); assert.ok(told[0][1].includes("KSh 240"));
    service.handleStkCallback = async () => { throw new Error("db down"); };
    const fail = await fetch(`${base}/stk/${tok}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ok: true }) });
    assert.strictEqual(fail.status, 500);
  } finally { srv.close(); }
});

test("wiring: server mounts /api/live and its hook before the body parser; live_/mkt_ tables hidden from the raw record editor; module sold separately", () => {
  const s = require("fs").readFileSync(require("path").join(__dirname, "..", "server.js"), "utf8");
  assert.ok(s.indexOf('app.use("/api/live/hooks"') > 0 && s.indexOf('app.use("/api/live/hooks"') < s.indexOf("const defaultJson = express.json"));
  assert.ok(s.includes('app.use("/api/live", require("./routes/live")());'));
  assert.ok(/!\/\^\(live_\|mkt_\)\/i\.test\(n\)/.test(s));
  const M = require("../utils/moduleRegistry");
  assert.strictEqual(M.MODULE_DEFS.live.defaultOn, false);
  assert.strictEqual(M.MODULE_DEFS.live.soldSeparately, true);
  assert.deepStrictEqual(M.MODULE_DEFS.live.pages, { admin: ["Live Classes"], student: ["/student/live"], teacher: ["/teacher/live"] });
});
