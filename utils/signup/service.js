/* =========================================================================
   ONLINE SIGN-UP (update 58): anyone opens a school at /start-school, pays the fee for the school type with
   M-Pesa (Doravo's paybill, the MPESA_*_MARKET account), and the school is made at once as a SHARED school
   (utils/tenancy/registry.js createMini kind "shared") inside a host school Finance listed, with the default
   package Finance ticked. Its admin signs in as admin@<key> with the password chosen at sign-up and is taken
   through the school setup (utils/schoolSetup.js).

   Status of a sign-up: pending (waiting for M-Pesa) -> paid -> creating -> ready
                        pending -> failed / cancelled (no money taken; they can try again)
                        paid stays paid while no host school has room (Finance sees it and adds a host)
   A school is never made twice: only "paid" moves to "creating", once.

   ctx (built by routes/signup.js from the registry; tests pass a fake):
     keyTaken(key) -> bool      hostRoom(key) -> free places (0 = full / not usable)
     createMini({...})          miniOf(key) -> { status, message } | null
     perHost()
   DEMO SCHOOLS (update 60): the landing page's "Create a demo school" opens /start-school?demo=1. Same flow, but
     any school type, the demo fee Finance set (0 = free, no M-Pesa), one demo per phone number in 90 days, and
     the school is suspended (nothing deleted) when its days are over (default 7). Finance can keep it or add days.
   Feature requests: a school admin asks for a module or page from the "Not included in your plan" page;
   Finance switches it on (deps.enable) or declines.
========================================================================= */
const crypto = require("crypto");
const M = require("../tenancy/mini");
const P = require("../institutionProfiles");
const { msisdn } = require("../market/rules");

const err = (status, message) => Object.assign(new Error(message), { status });
const str = (v, max) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
const RECEIPT_RE = /^[A-Z0-9]{8,12}$/;
const accountRef = (id) => `DSU${id}`;
const iso = (d) => (d ? new Date(d).toISOString() : null);
const HOLD_MS = 30 * 60000; // a pending sign-up holds its key for 30 minutes
const DAY_MS = 86400000;
const DEMO_PHONE_DAYS = 90; // one demo school per phone number in this many days

const DEMO_DEFAULTS = Object.freeze({ enabled: false, fee: 0, days: 7 });
const DEFAULTS = Object.freeze({ enabled: false, prices: {}, setup: null, hosts: [], supportPhone: "", manualPay: "", welcome: "", demo: DEMO_DEFAULTS });

function mergeSettings(s) {
  const v = { ...DEFAULTS, ...(s && typeof s === "object" ? s : {}) };
  v.prices = v.prices && typeof v.prices === "object" ? v.prices : {};
  v.hosts = Array.isArray(v.hosts) ? v.hosts : [];
  v.demo = { ...DEMO_DEFAULTS, ...(v.demo && typeof v.demo === "object" ? v.demo : {}) };
  return v;
}
const demoEnd = (days, now) => new Date(now + days * DAY_MS);

/* Finance > Online sign-up saves this. */
function cleanSettings(body, current) {
  const b = body || {};
  const cur = mergeSettings(current);
  const prices = {};
  for (const t of P.TYPE_KEYS) {
    const raw = (b.prices || {})[t];
    if (raw === "" || raw == null) continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1 || n > 1000000) return { ok: false, error: `The fee for ${P.getType(t).label} must be a number from 1 to 1,000,000 (leave it empty to not offer that type).` };
    prices[t] = Math.round(n);
  }
  let setup = cur.setup;
  if (b.setup !== undefined) {
    const v = require("../tenancy/sharedSetup").cleanSetup(b.setup);
    if (!v.ok) return { ok: false, error: v.error };
    setup = v.value;
  }
  const hosts = [...new Set((Array.isArray(b.hosts) ? b.hosts : cur.hosts).map((h) => String(h || "").trim().toLowerCase()).filter(Boolean))];
  for (const h of hosts) if (!/^[a-z][a-z0-9_-]{0,39}$/.test(h)) return { ok: false, error: `"${h}" is not a school key.` };
  const v = {
    enabled: b.enabled === undefined ? !!cur.enabled : !!b.enabled,
    prices, setup, hosts: hosts.slice(0, 40),
    supportPhone: str(b.supportPhone !== undefined ? b.supportPhone : cur.supportPhone, 40),
    manualPay: str(b.manualPay !== undefined ? b.manualPay : cur.manualPay, 300),
    welcome: str(b.welcome !== undefined ? b.welcome : cur.welcome, 300),
    demo: cur.demo,
  };
  if (b.demo !== undefined) {
    const d = b.demo || {};
    const fee = d.fee === "" || d.fee == null ? 0 : Number(d.fee);
    const days = d.days === "" || d.days == null ? 7 : Number(d.days);
    if (!Number.isFinite(fee) || fee < 0 || fee > 100000) return { ok: false, error: "The demo fee must be a number from 0 (free) to 100,000." };
    if (!Number.isInteger(days) || days < 1 || days > 60) return { ok: false, error: "A demo school lasts from 1 to 60 days." };
    v.demo = { enabled: !!d.enabled, fee: Math.round(fee), days };
  }
  if (v.enabled && !Object.keys(v.prices).length) return { ok: false, error: "Set the fee for at least one school type before opening online sign-up." };
  if ((v.enabled || v.demo.enabled) && !v.setup) return { ok: false, error: "Tick the default package first (what every new school gets)." };
  if ((v.enabled || v.demo.enabled) && !v.hosts.length) return { ok: false, error: "Pick at least one host school (the database new schools go into)." };
  return { ok: true, value: v };
}

/* places left in every listed host, minus sign-ups already heading there */
async function hostRooms(store, s, ctx, now = Date.now()) {
  const held = {};
  for (const r of await store.activeSignups(new Date(now - HOLD_MS))) if (r.host_key && ["paid", "creating"].includes(r.status)) held[r.host_key] = (held[r.host_key] || 0) + 1;
  return s.hosts.map((h) => ({ key: h, room: Math.max(0, (ctx.hostRoom(h) || 0) - (held[h] || 0)) }));
}

/* PUBLIC: what the sign-up page shows */
async function plans(store, ctx) {
  const s = mergeSettings(await store.getSettings());
  const types = P.TYPE_KEYS.filter((t) => s.prices[t] > 0).map((t) => { const d = P.getType(t); return { type: t, label: d.label, short: d.short || d.label, desc: d.desc || "", levels: d.levels || [], price: s.prices[t] }; });
  const room = (await hostRooms(store, s, ctx)).reduce((a, h) => a + h.room, 0);
  const open = !!(s.enabled && s.setup && types.length && room > 0);
  const modules = s.setup ? require("../tenancy/sharedSetup").summary(s.setup) : null;
  const demoOpen = !!(s.demo.enabled && s.setup && room > 0);
  return {
    open, types, supportPhone: s.supportPhone, welcome: s.welcome, included: modules ? modules.modules : [],
    reason: open ? "" : !s.enabled ? "Online sign-up is not open yet." : room <= 0 ? "We are adding room for new schools. Try again later today." : "Online sign-up is not open yet.",
    // update 60: demo schools (any school type, one fee)
    demo: {
      open: demoOpen, fee: s.demo.fee, days: s.demo.days,
      types: P.TYPE_KEYS.map((t) => { const d = P.getType(t); return { type: t, label: d.label, short: d.short || d.label, desc: d.desc || "", levels: d.levels || [], price: s.demo.fee }; }),
      reason: demoOpen ? "" : !s.demo.enabled ? "Demo schools are not open yet." : room <= 0 ? "We are adding room for new schools. Try again later today." : "Demo schools are not open yet.",
    },
  };
}

/* "Hillside Academy, Kisumu" -> "hillside_academy" */
function suggestKey(name) {
  const stop = new Set(["school", "the", "of", "and", "college", "institute", "academy", "centre", "center"]);
  const words = String(name || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
  let parts = words.filter((w) => !stop.has(w));
  if (!parts.length) parts = words;
  let k = parts.slice(0, 3).join("_").replace(/^[^a-z]+/, "");
  if (!k) k = "school";
  if (k.length < 3) k = `${k}_school`;
  return k.slice(0, 30);
}

async function keyProblem(store, key, ctx, now = Date.now()) {
  const ck = M.checkKey(key);
  if (ck.error) return { error: `${ck.error} Use small letters, numbers and _ (3 to 40, starting with a letter).` };
  const k = ck.key;
  if (k.length < 3) return { error: "Use at least 3 letters." };
  if (await ctx.keyTaken(k)) return { error: `"${k}" is already used by another school. Try another.`, key: k };
  const held = (await store.activeSignups(new Date(now - HOLD_MS))).some((r) => r.tenant_key === k);
  if (held) return { error: `"${k}" is being opened by someone right now. Try another.`, key: k };
  return { key: k };
}

/* PUBLIC: suggest a free key for a school name */
async function checkKey(store, { key, name }, ctx) {
  const base = key ? String(key).toLowerCase() : suggestKey(name);
  const first = await keyProblem(store, base, ctx);
  if (!first.error) return { key: first.key, free: true };
  if (key) return { key: base, free: false, message: first.error };
  for (let i = 2; i < 30; i += 1) {
    const k = `${base.slice(0, 36)}${i}`;
    if (!(await keyProblem(store, k, ctx)).error) return { key: k, free: true };
  }
  return { key: base, free: false, message: first.error };
}

/* PUBLIC: start a sign-up and send the M-Pesa prompt.
   deps: { stkPush(tenant, {...}), callbackUrl, hash(password) } */
async function startSignup(store, body, ctx, deps = {}, now = Date.now()) {
  const s = mergeSettings(await store.getSettings());
  const p = await plans(store, ctx);
  const b = body || {};
  const demo = !!b.demo;
  if (demo && !p.demo.open) throw err(503, p.demo.reason || "Demo schools are not open right now.");
  if (!demo && !p.open) throw err(503, p.reason || "Online sign-up is not open right now.");
  const free = demo && !(p.demo.fee > 0);
  const v = {
    schoolName: str(b.schoolName, 160), type: String(b.type || "").toLowerCase(), motto: str(b.motto, 200),
    contactName: str(b.contactName, 120), phone: msisdn(b.phone), email: str(b.email, 160), password: String(b.password || ""),
  };
  if (v.schoolName.length < 4) throw err(400, "Type the school's full name.");
  const plan = (demo ? p.demo.types : p.types).find((t) => t.type === v.type);
  if (!plan) throw err(400, "Pick the type of school.");
  if (v.contactName.length < 3) throw err(400, "Type your full name.");
  if (!v.phone) throw err(400, free ? "Type your phone number, e.g. 0712 345 678." : "Type the M-Pesa number that will pay, e.g. 0712 345 678.");
  if (v.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email)) throw err(400, "That email address does not look right.");
  if (v.password.length < 8 || !/[A-Za-z]/.test(v.password) || !/\d/.test(v.password)) throw err(400, "Choose a password of at least 8 characters with letters and numbers.");
  if (v.password.length > 72) throw err(400, "That password is too long (72 characters at most).");
  // a second tap within 90 s with the same school key and phone reuses the first prompt
  const wanted = String(b.key || suggestKey(v.schoolName)).toLowerCase();
  const recent = (await store.listSignups({ status: "pending", limit: 50 }))
    .find((r) => r.tenant_key === wanted && r.phone === v.phone && !r.manual && r.checkout_request_id && now - new Date(r.created_at).getTime() < 90000);
  if (recent) return { token: recent.token, status: "pending", amount: recent.amount, key: recent.tenant_key, login: `admin@${recent.tenant_key}`, reused: true, message: `We already sent an M-Pesa prompt to 0${v.phone.slice(-9)}. Enter your PIN on your phone.` };
  const k = await keyProblem(store, wanted, ctx, now);
  if (k.error) throw err(409, k.error);
  if (demo) {
    const had = await store.demoByPhone(v.phone, new Date(now - DEMO_PHONE_DAYS * DAY_MS));
    if (had) throw err(409, `0${v.phone.slice(-9)} already opened a demo school (${had.school_name}, sign in as admin@${had.tenant_key}). To keep it or get more days, contact Doravo${s.supportPhone ? ` on ${s.supportPhone}` : ""}.`);
  }
  const hash = await (deps.hash || ((pw) => require("bcryptjs").hash(pw, 10)))(v.password);
  const token = crypto.randomBytes(18).toString("base64url");
  const id = await store.insertSignup({
    token, school_name: v.schoolName, school_type: v.type, tenant_key: k.key, motto: v.motto || null, contact_name: v.contactName,
    phone: v.phone, email: v.email || null, amount: plan.price, status: free ? "paid" : "pending", admin_hash: hash, demo,
    ...(free ? { paid_amount: 0, paid_at: new Date(now), confirmed_by: "free demo" } : {}),
  });
  const base = { token, amount: plan.price, key: k.key, login: `admin@${k.key}`, accountRef: accountRef(id), demo, days: demo ? p.demo.days : null };
  if (free) { // no M-Pesa: make it now (the order page follows it)
    await provision(store, id, ctx, now);
    return { ...base, status: "paid", message: "Making your demo school." };
  }
  try {
    if (!deps.stkPush) throw Object.assign(new Error("M-Pesa is not set up"), { status: 503 });
    if (deps.callbackUrl !== undefined && !/^https:\/\/[^/\s]+\//i.test(String(deps.callbackUrl || ""))) throw Object.assign(new Error("M-Pesa callback URL is not set"), { status: 503 });
    const out = await deps.stkPush("market", { phone: v.phone, amount: Math.ceil(plan.price), accountRef: accountRef(id), description: demo ? "Doravo demo" : "Doravo school", callbackUrl: deps.callbackUrl });
    await store.updateSignup(id, { checkout_request_id: out.checkoutRequestId || null, merchant_request_id: out.merchantRequestId || null });
    return { ...base, status: "pending", message: out.customerMessage || "Check your phone and enter your M-Pesa PIN." };
  } catch (e) {
    if (e.status === 503) {
      await store.updateSignup(id, { manual: true });
      return { ...base, status: "pending", manual: true,
        message: s.manualPay ? `${s.manualPay} Use account ${accountRef(id)} and KSh ${Math.ceil(plan.price)}.`
          : `The M-Pesa prompt is not available right now. Contact Doravo${s.supportPhone ? ` on ${s.supportPhone}` : ""} with sign-up ${accountRef(id)}.` };
    }
    await store.updateSignup(id, { status: "failed", failure_reason: String(e.message || "M-Pesa error").slice(0, 300) });
    throw err(502, `M-Pesa could not send the prompt (${String(e.message || "error").slice(0, 120)}). No money was taken. Try again in a minute.`);
  }
}

/* Pick the listed host with the most room and make the school. Only a "paid" sign-up moves on, once. */
async function provision(store, id, ctx, now = Date.now()) {
  const r = await store.getSignup(id);
  if (!r || r.status !== "paid") return { ok: false, reason: r ? `status ${r.status}` : "not found" };
  const s = mergeSettings(await store.getSettings());
  const rooms = (await hostRooms(store, s, ctx, now)).filter((h) => h.room > 0).sort((a, b) => b.room - a.room);
  if (!rooms.length) {
    await store.updateSignup(id, { failure_reason: "Paid. Waiting for room: Finance must add a host school with free places." });
    return { ok: false, reason: "no host has room" };
  }
  if (!(await store.updateSignup(id, { status: "creating", host_key: rooms[0].key, failure_reason: null }, ["paid"]))) return { ok: false, reason: "already started" };
  try {
    await ctx.createMini({ parent: rooms[0].key, key: r.tenant_key, name: r.school_name, type: r.school_type, motto: r.motto || null,
      by: `signup:${accountRef(id)}`, kind: "shared", setup: s.setup, starterHash: r.admin_hash });
    if (r.demo) await store.updateSignup(id, { expires_at: demoEnd(s.demo.days, now) });
    return { ok: true, host: rooms[0].key };
  } catch (e) {
    // e.g. the key was taken by Finance in the meantime: back to paid so Finance can sort it out
    await store.updateSignup(id, { status: "paid", host_key: null, failure_reason: `Paid, but the school could not be made: ${String(e.message || "").slice(0, 300)}` }, ["creating"]);
    return { ok: false, reason: e.message };
  }
}

/* STK callback, Safaricom's status answer or a Finance confirmation. Idempotent. */
async function completePayment(store, id, { receipt, amount, confirmedBy } = {}, ctx, now = Date.now()) {
  const r = await store.getSignup(id);
  if (!r) return { ok: false, reason: "sign-up not found" };
  if (["paid", "creating", "ready"].includes(r.status)) {
    if (receipt && !r.mpesa_receipt) { try { await store.updateSignup(r.id, { mpesa_receipt: String(receipt).slice(0, 40) }); } catch { /* receipt used elsewhere */ } }
    return { ok: true, already: true, id: r.id };
  }
  const paid = amount == null ? Number(r.amount) : Number(amount);
  if (paid + 0.001 < Math.ceil(Number(r.amount))) {
    await store.updateSignup(r.id, { status: "failed", failure_reason: `Paid KSh ${paid}, the fee is KSh ${r.amount}. Doravo Finance will contact you.` }, ["pending", "failed", "cancelled"]);
    return { ok: false, reason: "underpaid" };
  }
  try {
    const moved = await store.updateSignup(r.id, { status: "paid", mpesa_receipt: receipt ? String(receipt).slice(0, 40) : null, paid_amount: paid, paid_at: new Date(now),
      confirmed_by: confirmedBy || null, failure_reason: null }, ["pending", "failed", "cancelled"]);
    if (!moved) return { ok: true, already: true, id: r.id };
  } catch (e) {
    if (e.code === "DUP") return { ok: false, reason: "that M-Pesa receipt was used for another payment" };
    throw e;
  }
  const out = await provision(store, r.id, ctx, now);
  return { ok: true, id: r.id, provisioned: out.ok };
}

async function handleStkCallback(store, parsed, ctx) {
  if (!parsed || !parsed.checkoutRequestId) return { ok: false, reason: "not an STK callback" };
  const r = await store.signupByCheckout(parsed.checkoutRequestId);
  if (!r) return { ok: false, reason: "unknown checkout id" };
  if (parsed.state !== "success") {
    await store.updateSignup(r.id, { status: parsed.state === "cancelled" ? "cancelled" : "failed", failure_reason: String(parsed.resultDesc || "").slice(0, 300) }, ["pending"]);
    return { ok: true, state: parsed.state, id: r.id };
  }
  return completePayment(store, r.id, { receipt: parsed.receipt, amount: parsed.amount }, ctx);
}

async function askSafaricom(store, r, stkQuery, ctx) {
  try {
    const q = await stkQuery("market", r.checkout_request_id);
    if (!q) return null;
    if (q.state === "success") return completePayment(store, r.id, { amount: r.amount, confirmedBy: "mpesa-status" }, ctx);
    if (q.state === "failed" || q.state === "cancelled") await store.updateSignup(r.id, { status: q.state, failure_reason: String(q.resultDesc || "").slice(0, 300) }, ["pending"]);
    return q;
  } catch { return null; }
}

/* "creating" follows the registry: ready / failed */
async function followSchool(store, r, ctx, now = Date.now()) {
  if (r.status !== "creating") return r;
  const m = ctx.miniOf(r.tenant_key);
  if (m && m.status === "ready") { await store.updateSignup(r.id, { status: "ready", ready_at: new Date(now) }, ["creating"]); return store.getSignup(r.id); }
  if (m && m.status === "failed") {
    await store.updateSignup(r.id, { failure_reason: `The school is not ready yet (${String(m.message || "").slice(0, 200)}). Doravo Finance has been told.` });
    return store.getSignup(r.id);
  }
  return r;
}

const freeDemoText = { paid: "Getting your demo school ready", creating: "Making your demo school", ready: "Your demo school is ready" }; // update 60: nothing was paid
const stepText = { pending: "Waiting for your M-Pesa payment", paid: "Payment received. Getting your school ready", creating: "Payment received. Making your school", ready: "Your school is ready", failed: "Payment not completed", cancelled: "Payment cancelled" };

/* PUBLIC: the order page polls this */
async function orderStatus(store, token, ctx, deps = {}, now = Date.now()) {
  let r = await store.signupByToken(String(token || ""));
  if (!r) throw err(404, "Sign-up not found.");
  if (r.status === "pending" && !r.manual && r.checkout_request_id && deps.stkQuery && now - new Date(r.created_at).getTime() > 15000) {
    await askSafaricom(store, r, deps.stkQuery, ctx);
    r = await store.getSignup(r.id);
  }
  if (r.status === "pending" && !r.manual && now - new Date(r.created_at).getTime() > 10 * 60000) {
    await store.updateSignup(r.id, { status: "failed", failure_reason: "No answer from M-Pesa. If money left your phone, send the M-Pesa message to Doravo." }, ["pending"]);
    r = await store.getSignup(r.id);
  }
  if (r.status === "paid") { await provision(store, r.id, ctx, now); r = await store.getSignup(r.id); }
  r = await followSchool(store, r, ctx, now);
  const m = r.status === "creating" ? ctx.miniOf(r.tenant_key) : null;
  return {
    status: r.status, step: (r.demo && !(Number(r.amount) > 0) && freeDemoText[r.status]) || stepText[r.status] || r.status, schoolName: r.school_name, key: r.tenant_key, login: `admin@${r.tenant_key}`,
    amount: r.amount, manual: !!r.manual, accountRef: accountRef(r.id), receipt: r.mpesa_receipt || "", note: r.failure_reason || "",
    progress: m && m.progress ? m.progress.step : null,
    demo: !!r.demo, expiresAt: iso(r.expires_at), ended: !!r.ended_at,
  };
}

/* every minute on the server: lost callbacks, paid sign-ups waiting for a host, schools being made */
async function reconcile(store, ctx, stkQuery, now = Date.now()) {
  let paid = 0;
  if (stkQuery) {
    for (const r of await store.pendingPrompts(new Date(now - 20000), new Date(now - HOLD_MS))) {
      const q = await askSafaricom(store, r, stkQuery, ctx);
      if (q && q.ok && !q.already) paid += 1;
    }
  }
  let made = 0;
  for (const r of await store.listSignups({ status: "paid", limit: 50 })) if ((await provision(store, r.id, ctx, now)).ok) made += 1;
  for (const r of await store.listSignups({ status: "creating", limit: 50 })) await followSchool(store, r, ctx, now);
  const ended = await endDemos(store, ctx, now);
  return { paid, made, ended };
}

/* update 60: a demo school whose days are over is suspended (nothing is deleted; Finance can keep it) */
const endNote = (r, s) => `This demo school ended on ${new Date(r.expires_at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Nairobi" })}. To keep it, contact Doravo${s.supportPhone ? ` on ${s.supportPhone}` : ""}.`;
async function endDemos(store, ctx, now = Date.now()) {
  if (!store.demosDue || !ctx.setMiniStatus) return 0;
  const s = mergeSettings(await store.getSettings());
  let n = 0;
  for (const r of await store.demosDue(new Date(now))) {
    try {
      await ctx.setMiniStatus(r.tenant_key, "suspended", { note: endNote(r, s) });
    } catch (e) {
      if (!/not.*suspend|Only a ready/i.test(String(e.message))) continue; // try again next minute
    }
    await store.updateSignup(r.id, { ended_at: new Date(now) });
    n += 1;
  }
  return n;
}

/* update 60: Finance keeps a demo school (a regular school from now) or gives it more days */
async function demoAction(store, id, { action, days } = {}, ctx, now = Date.now()) {
  const r = await store.getSignup(id);
  if (!r) throw err(404, "Sign-up not found.");
  if (!r.demo) throw err(409, "This is not a demo school.");
  if (r.status !== "ready") throw err(409, "The demo school is not ready yet.");
  if (!["keep", "extend"].includes(action)) throw err(400, "Pick keep or extend.");
  const s = mergeSettings(await store.getSettings());
  if (r.ended_at && ctx.setMiniStatus) {
    try { await ctx.setMiniStatus(r.tenant_key, "active"); } catch (e) { if (!/not suspended/i.test(String(e.message))) throw e; }
  }
  if (action === "keep") {
    await store.updateSignup(id, { demo: false, expires_at: null, ended_at: null });
  } else {
    const add = Number.isInteger(Number(days)) && Number(days) >= 1 && Number(days) <= 60 ? Number(days) : s.demo.days;
    const from = Math.max(now, r.expires_at ? new Date(r.expires_at).getTime() : now);
    await store.updateSignup(id, { expires_at: new Date(from + add * DAY_MS), ended_at: null });
  }
  return signupView(await store.getSignup(id), ctx);
}

/* update 60: the school's own admin sees when its demo ends */
async function demoInfo(store, tenant) {
  const r = store.signupByTenant ? await store.signupByTenant(String(tenant || "").toLowerCase()) : null;
  if (!r || !r.demo || r.status !== "ready") return { demo: false };
  const s = mergeSettings(await store.getSettings());
  return { demo: true, endsAt: iso(r.expires_at), supportPhone: s.supportPhone };
}

/* ---------------- Finance desk ---------------- */
const signupView = (r, ctx) => ({
  id: r.id, ref: accountRef(r.id), schoolName: r.school_name, type: r.school_type, typeLabel: (P.isKnownType(r.school_type) ? P.getType(r.school_type).label : r.school_type),
  key: r.tenant_key, login: `admin@${r.tenant_key}`, contactName: r.contact_name, phone: r.phone, email: r.email || "", amount: r.amount, paidAmount: r.paid_amount,
  status: r.status, manual: !!r.manual, receipt: r.mpesa_receipt || "", host: r.host_key || "", note: r.failure_reason || "", confirmedBy: r.confirmed_by || "",
  at: iso(r.created_at), paidAt: iso(r.paid_at), readyAt: iso(r.ready_at), demo: !!r.demo, expiresAt: iso(r.expires_at), endedAt: iso(r.ended_at),
  school: ctx && ["creating", "ready"].includes(r.status) ? (() => { const m = ctx.miniOf(r.tenant_key); return m ? { status: m.status, message: m.message || "" } : null; })() : null,
});

async function deskOverview(store, ctx) {
  const s = mergeSettings(await store.getSettings());
  const list = await store.listSignups({ limit: 300 });
  const rooms = await hostRooms(store, s, ctx);
  const sum = (st) => list.filter((r) => st.includes(r.status));
  return {
    settings: { ...s, setup: s.setup },
    types: P.TYPE_KEYS.map((t) => ({ type: t, label: P.getType(t).label })),
    hosts: rooms, perHost: ctx.perHost(),
    candidates: (ctx.candidates ? ctx.candidates() : []).map((k) => ({ key: k, room: ctx.hostRoom(k) || 0 })),
    signups: list.map((r) => signupView(r, ctx)),
    counts: { demos: list.filter((r) => r.demo && r.status === "ready" && !r.ended_at).length, ready: sum(["ready"]).length, waiting: sum(["paid", "creating"]).length, pending: sum(["pending"]).length,
      revenue: sum(["paid", "creating", "ready"]).reduce((a, r) => a + Number(r.paid_amount || r.amount || 0), 0) },
    openRequests: (await store.listRequests({ status: "open", limit: 300 })).length,
  };
}

/* Finance types the M-Pesa receipt of a payment made by hand (or a lost callback) */
async function confirmSignup(store, id, receiptIn, by, ctx) {
  const receipt = String(receiptIn || "").trim().toUpperCase().replace(/\s+/g, "");
  if (!RECEIPT_RE.test(receipt)) throw err(400, "Type the M-Pesa code from the payment, e.g. TKA1B2C3D4.");
  const r = await store.getSignup(id);
  if (!r) throw err(404, "Sign-up not found.");
  if (["paid", "creating", "ready"].includes(r.status)) throw err(409, "This sign-up is already paid.");
  const out = await completePayment(store, id, { receipt, amount: r.amount, confirmedBy: by || "finance" }, ctx);
  if (!out.ok) throw err(409, `Could not confirm: ${out.reason}.`);
  return signupView(await store.getSignup(id), ctx);
}

/* Finance: try making the school again (after adding a host, or a key clash was sorted out) */
async function retrySignup(store, id, ctx) {
  const r = await store.getSignup(id);
  if (!r) throw err(404, "Sign-up not found.");
  if (r.status === "creating") {
    const m = ctx.miniOf(r.tenant_key);
    if (m && m.status === "failed" && ctx.retryMini) { await ctx.retryMini(r.tenant_key); return signupView(r, ctx); }
    throw err(409, "The school is being made. Wait a minute.");
  }
  if (r.status !== "paid") throw err(409, "Only a paid sign-up can be made again.");
  const out = await provision(store, id, ctx);
  if (!out.ok) throw err(409, `Could not make it yet: ${out.reason}.`);
  return signupView(await store.getSignup(id), ctx);
}

/* ---------------- feature requests ---------------- */
const MODULE_KEYS = ["lms", "exams", "attendance", "fees", "boarding", "council", "practicum", "website", "guides", "timetable", "live"];
const PORTALS = ["admin", "teacher", "student"];

async function requestFeature(store, { tenant, schoolName, user, body }) {
  const b = body || {};
  const module = MODULE_KEYS.includes(b.module) ? b.module : null;
  const portal = PORTALS.includes(b.portal) ? b.portal : null;
  const page = str(b.page, 120) || null;
  const flag = /^[a-z_]{2,40}$/.test(String(b.flag || "")) ? b.flag : null;
  const note = str(b.note, 1000);
  if (!module && !page && note.length < 5) throw err(400, "Say which feature you need.");
  const item = { module, flag, portal, page };
  const open = (await store.listRequests({ tenant, status: "open", limit: 100 })).find((r) => JSON.stringify(r.modules[0] || {}) === JSON.stringify(item));
  if (open) return { id: open.id, already: true, message: "You asked for this already. Doravo Finance will answer soon." };
  const id = await store.insertRequest({ tenant_key: tenant, school_name: str(schoolName, 160) || null, modules_json: JSON.stringify([item]), note: note || null, requested_by: str(user, 120) || null, status: "open" });
  return { id, message: "Request sent to Doravo. You will see the feature here once it is switched on." };
}

const requestView = (r) => ({ id: r.id, tenant: r.tenant_key, schoolName: r.school_name || r.tenant_key, item: r.modules[0] || {}, note: r.note || "", by: r.requested_by || "",
  status: r.status, financeNote: r.finance_note || "", decidedBy: r.decided_by || "", at: iso(r.created_at), updatedAt: iso(r.updated_at) });

/* decision: "approve" switches the module and the page on (deps.enable(tenant, item)), "done" just closes it, "decline" */
async function decideRequest(store, id, { decision, note, by }, deps = {}) {
  const r = await store.getRequest(id);
  if (!r) throw err(404, "Request not found.");
  if (r.status !== "open") throw err(409, "This request was answered already.");
  if (!["approve", "done", "decline"].includes(decision)) throw err(400, "Pick approve, done or decline.");
  let switched = null;
  if (decision === "approve") {
    if (!deps.enable) throw err(503, "Cannot switch features on from here right now.");
    switched = await deps.enable(r.tenant_key, r.modules[0] || {});
  }
  await store.updateRequest(id, { status: decision === "decline" ? "declined" : "done", finance_note: str(note, 600) || null, decided_by: str(by, 120) || null });
  return { request: requestView(await store.getRequest(id)), switched };
}

module.exports = {
  DEFAULTS, RECEIPT_RE, accountRef, mergeSettings, cleanSettings, plans, suggestKey, checkKey, keyProblem, startSignup, provision, completePayment,
  handleStkCallback, orderStatus, reconcile, endDemos, demoAction, demoInfo, DEMO_DEFAULTS, signupView, deskOverview, confirmSignup, retrySignup, requestFeature, requestView, decideRequest, MODULE_KEYS,
};
