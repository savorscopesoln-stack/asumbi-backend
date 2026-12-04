/* End-to-end: school API route (in-memory DB) + the real invigilator app process + a simulated student laptop over HTTPS.
   Run from the backend folder: node tests/offlineExams/e2e.js */
process.env.OFFLINE_EXAMS_SECRET = "e2e-secret"; process.env.JWT_SECRET = "jwt-e2e";
process.env.FRONTEND_URL = "https://www.doravocore.co.ke";
const path = require("path"), fs = require("fs"), https = require("https"), { spawn } = require("child_process");
const BE = path.join(__dirname, "..", "..");
const os = require("os");
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "invig-"));
const { createMemoryRepo } = require("./memoryRepo");
const EAT = 3 * 3600000, L = (ms) => new Date(ms + EAT);
const now = Date.now();
const seed = {
  students: [{ id: 1, name: "Amina Otieno", username: "amina", admissionNo: "ADM001", studentClass: "Form 3A" }, { id: 2, name: "Brian Kiptoo", username: "brian", admissionNo: "ADM002", studentClass: "Form 3A" }],
  papers: [{ id: 10, title: "Mathematics P1", subject: "Mathematics", duration_minutes: 120, total_marks: 10, exam_password: "Maths#2026", offline_mode: 1, status: "approved", require_seb: 1,
    available_from: L(now - 600000), available_until: L(now + 3 * 3600000), eligible: [1, 2] }],
  questions: { 10: [{ id: 101, question_text: "2+2", question_type: "mcq", marks: 2, options: [{ option_label: "A", option_text: "3" }, { option_label: "B", option_text: "4" }], images: [] },
                    { id: 102, question_text: "Explain", question_type: "essay", marks: 8, options: [], images: [] }] },
};
const mem = createMemoryRepo(seed);
require.cache[require.resolve(BE + "/services/offlineExams/repo.js")] = { exports: mem.repo, loaded: true, id: "repo" };
// Stand-ins for the real database helpers (nothing on disk is touched).
require.cache[require.resolve(BE + "/utils/examAttempts.js")] = { exports: { persistAttempt: (pool, a) => mem.persist(a.assessmentId, a.studentId, a.answers) }, loaded: true, id: "examAttempts" };
const tlPath = path.join(BE, "utils", "tenantLicense.js");
if (!fs.existsSync(tlPath)) require.cache[tlPath] = { exports: { isTrialExpired: async () => false }, loaded: true, id: "tenantLicense" };
const fakeIps = path.join(DATA_DIR, "fakeips.js");
fs.writeFileSync(fakeIps, 'const os=require("os");const real=os.networkInterfaces;os.networkInterfaces=()=>({...real(),wlan0:[{address:"10.20.30.40",netmask:"255.255.255.0",family:"IPv4",internal:false,cidr:"10.20.30.40/24"}]});');
const express = require("express"), jwt = require("jsonwebtoken");
const app = express();
app.use("/api/offline-exams/sync", express.json({ limit: "20mb" }));
app.use("/api/offline-exams/room/upload", express.json({ limit: "20mb" }));
app.use(express.json({ limit: "2mb" }));
app.use((req, res, next) => { req.pool = {}; req.tenant = req.get("x-db-tenant") || "kisumu"; next(); });
app.use("/api/offline-exams", require(BE + "/routes/offlineExams.js"));
const tok = (u) => jwt.sign(u, "jwt-e2e");
const STAFF = tok({ id: 9, role: "sub_admin", permissions: ["Invigilator"], tenant: "kisumu" });
const NOPERM = tok({ id: 8, role: "sub_admin", permissions: ["Fees"], tenant: "kisumu" });
const STUDENT = tok({ id: 1, role: "student", tenant: "kisumu", username: "amina" });

const assert = require("assert");
const j = async (url, opts = {}) => { const r = await fetch(url, opts); const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = t; } return { status: r.status, d, h: r.headers }; };
const H = (t, extra = {}) => ({ "Content-Type": "application/json", Authorization: "Bearer " + t, ...extra });
const DASH = "http://127.0.0.1:18090", DH = { "Content-Type": "application/json", "X-Dashboard": "1" };

(async () => {
  const srv = app.listen(17001, "127.0.0.1");
  const API = "http://127.0.0.1:17001/api/offline-exams";
  // staff permission
  assert.equal((await j(API + "/admin/overview", { headers: H(NOPERM) })).status, 403);
  const room = await j(API + "/admin/rooms", { method: "POST", headers: H(STAFF), body: JSON.stringify({ name: "Main Hall" }) });
  assert.equal(room.status, 200, JSON.stringify(room.d));
  console.log("room key length", room.d.room_key.length);

    const child = spawn(process.execPath, ["-r", fakeIps, path.join(BE, "services/offlineExams/invigilator-app/app.js")], {
    env: { ...process.env, INVIGILATOR_DATA_DIR: path.join(DATA_DIR, "data"), INVIGILATOR_NO_BROWSER: "1", INVIGILATOR_DASH_PORT: "18090", INVIGILATOR_ROOM_PORT: "18443" }, stdio: ["ignore", "pipe", "pipe"] });
  let logs = ""; child.stdout.on("data", (d) => (logs += d)); child.stderr.on("data", (d) => (logs += d));
  await new Promise((r) => setTimeout(r, 900));
  try {
    // dashboard guards
    assert.equal((await j(DASH + "/api/setup", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 403, "POST without X-Dashboard refused");
    const evil = await new Promise((resolve) => require("http").get({ host: "127.0.0.1", port: 18090, path: "/api/state", headers: { Host: "evil.example:18090" } }, (res) => { res.resume(); resolve(res.statusCode); }));
    assert.equal(evil, 403, "foreign Host refused (DNS rebinding)");
    const html = await j(DASH + "/"); assert.ok(String(html.d).includes("<title>Invigilator</title>"));
    let r = await j(DASH + "/api/setup", { method: "POST", headers: DH, body: JSON.stringify({ room_key: "garbage" }) });
    assert.equal(r.status, 400);
    r = await j(DASH + "/api/setup", { method: "POST", headers: DH, body: JSON.stringify({ room_key: room.d.room_key }) });
    assert.equal(r.status, 200, JSON.stringify(r.d));
    r = await j(DASH + "/api/download", { method: "POST", headers: DH, body: "{}" });
    assert.equal(r.status, 200, JSON.stringify(r.d) + logs);
    let st = (await j(DASH + "/api/state")).d;
    console.log("dash: address", st.address, "cert ips", st.cert.ips.join(","), "covers", st.cert_covers_now, "papers", st.papers.length, "server", st.room_server);
    assert.ok(st.cert_covers_now && st.room_server);
    const overview = (await j(API + "/admin/overview", { headers: H(STAFF) })).d;
    console.log("cloud sees room address:", overview.rooms[0].address);

    // student morning download
    const today = (await j(API + "/me/today", { headers: H(STUDENT) })).d;
    assert.equal(today.papers.length, 1); assert.equal(today.rooms[0].name, "Main Hall");
    assert.equal((await j(API + "/me/pack/10?device=devA", { headers: H(STUDENT) })).status, 403, "non-SEB refused");
    const pack = (await j(API + "/me/pack/10?device=devA", { headers: H(STUDENT, { "User-Agent": "Mozilla/5.0 SEB/3.10.3" }) })).d;
    assert.ok(pack.pack && pack.ticket && pack.pass);
    assert.equal((await j(API + "/me/today", { headers: H(STAFF) })).status, 403, "staff cannot use student routes");

    // student laptop -> invigilator laptop over HTTPS, trusting only the school CA
    const ca = fs.readFileSync(path.join(DATA_DIR, "data", "school-exams-ca.crt"), "utf8");
    const certHost = new URL(st.address).hostname; // 10.20.30.40 (simulated Wi-Fi address)
    const host = "127.0.0.1";
    const tls = require("tls");
    const req = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
      const rq = https.request({ host, port: 18443, path: p, method, ca, checkServerIdentity: (_h, cert) => tls.checkServerIdentity(certHost, cert), headers: { "Content-Type": "application/json", Origin: "https://www.doravocore.co.ke", ...headers } }, (res) => {
        let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => { let o; try { o = JSON.parse(d); } catch { o = d; } resolve({ status: res.statusCode, d: o, h: res.headers }); });
      });
      rq.on("error", reject); if (body) rq.write(JSON.stringify(body)); rq.end();
    });
    const pre = await req("OPTIONS", "/status", null, { "Access-Control-Request-Method": "POST", "Access-Control-Request-Private-Network": "true" });
    assert.equal(pre.status, 204); assert.equal(pre.h["access-control-allow-private-network"], "true");
    const bad = await new Promise((resolve) => https.get({ agent: false, host, port: 18443, path: "/ping", ca, checkServerIdentity: (_h, cert) => tls.checkServerIdentity("10.99.99.99", cert) }, () => resolve("connected")).on("error", (e) => resolve(e.code)));
    assert.equal(bad, "ERR_TLS_CERT_ALTNAME_INVALID");
    const noCa = await new Promise((resolve) => https.get({ agent: false, host, port: 18443, path: "/ping", checkServerIdentity: (_h, cert) => tls.checkServerIdentity(certHost, cert) }, () => resolve("connected")).on("error", (e) => resolve(e.code)));
    assert.ok(["SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(noCa), noCa);
    const ping = await req("GET", "/ping"); assert.equal(ping.d.room, "Main Hall");
    let s1 = await req("POST", "/status", { pass: pack.pass, assessment_id: 10, device_id: "devA", seq: 3, answers: { 101: "B" }, answered: 1, total: 2, time_left_ms: 3600000, internet: false, phase: "writing", client_time: Date.now(), events: [{ id: "e1", type: "paper_started", at: Date.now() }] });
    assert.equal(s1.status, 200, JSON.stringify(s1.d)); assert.equal(s1.d.control.extra_minutes, 0);
    const forged = await req("POST", "/status", { pass: pack.pass.slice(0, -3) + "AAA", assessment_id: 10, device_id: "x", seq: 1, answers: {} });
    assert.equal(forged.status, 403);
    // invigilator adds time + flags
    r = await j(DASH + "/api/control", { method: "POST", headers: DH, body: JSON.stringify({ assessment_id: 10, student_id: 1, action: "add_time", minutes: 10 }) });
    assert.equal(r.status, 200);
    s1 = await req("POST", "/status", { pass: pack.pass, assessment_id: 10, device_id: "devA", seq: 5, answers: { 101: "B", 102: "My essay" }, answered: 2, total: 2, internet: true, phase: "writing" });
    assert.equal(s1.d.control.extra_minutes, 10);
    st = (await j(DASH + "/api/state")).d;
    const amina = st.papers[0].students.find((s) => s.id === 1);
    console.log("dash row:", JSON.stringify({ connected: amina.connected, answered: amina.answered, internet: amina.internet, extra: amina.extra_minutes }));
    assert.ok(amina.connected && amina.internet && amina.answered === 2);
    // Brian lost his storage: room gives the paper back
    const rest = await req("POST", "/restore", { assessment_id: 10, username: "ADM002", device_id: "devB" });
    assert.equal(rest.status, 200); assert.ok(rest.d.pack && rest.d.rpass);
    const sB = await req("POST", "/status", { rpass: rest.d.rpass, assessment_id: 10, device_id: "devB", seq: 4, answers: { 101: "A" }, answered: 1, total: 2, final: true });
    assert.equal(sB.status, 200);
    assert.equal((await req("POST", "/restore", { assessment_id: 10, username: "nobody" })).status, 404);

    // upload room copies to the school; Brian never uploads himself
    r = await j(DASH + "/api/upload", { method: "POST", headers: DH, body: "{}" });
    assert.equal(r.status, 200, JSON.stringify(r.d)); assert.equal(r.d.stored, 2);
    console.log("cloud copies:", mem.db.copies.map((c) => `${c.source}:${c.student_id}:seq${c.seq}:${c.status}`).join(" "), "events:", mem.db.events.map((e) => e.type).join(","));
    // Amina reconnects and syncs with fewer saved changes than the room saw
    const sync = await j(API + "/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ device_id: "devA", papers: [{ assessment_id: 10, ticket: pack.ticket, seq: 4, answers: { 101: "B" }, submitted_at: Date.now() }] }) });
    assert.equal(sync.d.results[0].status, "submitted");
    const subA = mem.db.submissions.find((s) => s.student_id === 1);
    console.log("Amina submission answers:", JSON.stringify(subA.answers));
    assert.equal(subA.answers.length, 2, "room copy with seq 5 beat the laptop's seq 4");
    // staff submits Brian's room copy
    const ov = (await j(API + "/admin/overview", { headers: H(STAFF) })).d;
    const brianCopy = ov.pending_room_copies.find((c) => c.student_id === 2);
    r = await j(API + `/admin/copies/${brianCopy.id}/submit`, { method: "POST", headers: H(STAFF) });
    assert.equal(r.d.status, "submitted");
    assert.equal(mem.db.submissions.length, 2);
    // downloads
    const kit = await fetch(API + "/admin/install-kit", { headers: H(STAFF) });
    assert.equal(kit.status, 200); console.log("install kit bytes", (await kit.arrayBuffer()).byteLength);
    const seb = await fetch(API + "/seb-config?origin=https://evil.example");
    assert.equal(seb.status, 200);
    const caRes = await j(API + "/ca.crt"); assert.ok(String(caRes.d).includes("BEGIN CERTIFICATE"));
    // exam rooms: the exams office groups students and assigns invigilators; invigilators see only their rooms
    mem.db.teachers.push({ id: 21, name: "Mr. Paul Otieno", username: "t1" }, { id: 22, name: "Mrs. Grace Wekesa", username: "t2" });
    const T1 = tok({ id: 21, role: "teacher", tenant: "kisumu" }), T2 = tok({ id: 22, role: "teacher", tenant: "kisumu" });
    assert.equal((await j(API + "/admin/groups", { method: "POST", headers: H(T1), body: JSON.stringify({ name: "x" }) })).status, 403, "teachers cannot manage rooms");
    const grp = await j(API + "/admin/groups", { method: "POST", headers: H(STAFF), body: JSON.stringify({ name: "Computer Lab 1" }) });
    assert.equal(grp.status, 200, JSON.stringify(grp.d));
    const gid = grp.d.group.id;
    r = await j(API + `/admin/groups/${gid}/invigilators`, { method: "PUT", headers: H(STAFF), body: JSON.stringify({ invigilators: [{ kind: "teacher", id: 21 }] }) });
    assert.equal(r.d.group.invigilators[0].name, "Mr. Paul Otieno");
    r = await j(API + `/admin/groups/${gid}/students`, { method: "POST", headers: H(STAFF), body: JSON.stringify({ student_ids: [1] }) });
    assert.equal(r.d.added, 1);
    assert.equal((await j(API + "/admin/student-picker?class=Form%203A", { headers: H(STAFF) })).d.students.length, 2);
    assert.equal((await j(API + "/invigilate/rooms", { headers: H(STUDENT) })).status, 403, "students cannot open rooms");
    assert.deepEqual((await j(API + "/invigilate/rooms", { headers: H(T2) })).d.rooms, []);
    const mine = await j(API + "/invigilate/rooms", { headers: H(T1) });
    assert.equal(mine.d.rooms.length, 1);
    assert.equal((await j(API + `/invigilate/rooms/${gid}`, { headers: H(T2) })).status, 403);
    const view = await j(API + `/invigilate/rooms/${gid}`, { headers: H(T1) });
    assert.equal(view.status, 200, JSON.stringify(view.d));
    assert.deepEqual(view.d.students.map((x) => x.id), [1], "only Amina, not Brian");
    assert.equal(view.d.students[0].cells[10].state, "received");
    r = await j(API + "/admin/settings", { method: "PUT", headers: H(STAFF), body: JSON.stringify({ room_laptops: false, sync_after: "each" }) });
    assert.equal(r.d.room_laptops, false); assert.equal(r.d.sync_after, "each");
    assert.equal((await j(API + "/admin/settings", { method: "PUT", headers: H(STAFF), body: JSON.stringify({ room_laptops: "yes" }) })).status, 400);
    const t2 = (await j(API + "/me/today", { headers: H(STUDENT) })).d;
    assert.deepEqual(t2.rooms, []); assert.deepEqual(t2.exam_rooms, ["Computer Lab 1"]);
    console.log("exam rooms OK");

    // the state file is encrypted at rest
    const raw = fs.readFileSync(path.join(DATA_DIR, "data", "state.bin"));
    assert.ok(!raw.toString("latin1").includes("My essay"));
    console.log("E2E OK");
  } catch (e) { console.error("FAIL", e); console.error(logs); process.exitCode = 1; }
  finally { child.kill(); srv.close(); setTimeout(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }), 300); }
})();
