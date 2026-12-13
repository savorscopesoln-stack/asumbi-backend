/* update 98 — ID card designs: security features (switchable, on by default, also for schools whose settings were
   saved before), the optional background picture (validated, stored once, served by its own route and never inside
   the settings reply), the school stamp and logo from School settings. */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
suite("u98IdCardDesign.test.js");

const I = require("../services/idcards/idcards");
const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

// a tiny real JPEG-looking payload
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Array.from({ length: 200 }, (_, i) => (i * 7) % 251), 0xff, 0xd9]);
const JPG_URL = `data:image/jpeg;base64,${JPG.toString("base64")}`;

/* A pool that keeps the idcard_settings row and answers SchoolSettings. */
function settingsPool(school = {}) {
  const st = { json: null, saves: 0 };
  const pool = {
    st,
    request() {
      const inputs = {};
      const q = {
        input(k, _t, v) { inputs[k] = v === undefined ? _t : v; return q; },
        async query(s) {
          if (/UPDATE idcard_settings/.test(s)) { st.json = inputs.j; st.saves += 1; return { recordset: [], rowsAffected: [1] }; }
          if (/FROM idcard_settings/.test(s)) return { recordset: st.json ? [{ settings_json: st.json, updated_at: new Date(), updated_by_name: "Office" }] : [] };
          if (/FROM SchoolSettings/.test(s)) return { recordset: [{ schoolName: "Eregi Mixed", ...school }] };
          return { recordset: [] };
        },
      };
      return q;
    },
  };
  return pool;
}

test("update 98 settings: every security feature is on by default — also for settings saved before update 98", () => {
  const d = I.shapeSettings(null);
  assert.deepStrictEqual(I.SECURITY_KEYS, ["secGuilloche", "secMicrotext", "secHologram", "secGhost", "secWatermark", "secStamp"]);
  for (const k of I.SECURITY_KEYS) assert.strictEqual(d[k], true, k);
  const old = I.shapeSettings(JSON.stringify({ studentTemplate: "classic-navy-waves", showGender: false })); // an update 95 row
  for (const k of I.SECURITY_KEYS) assert.strictEqual(old[k], true, `old row: ${k}`);
  assert.deepStrictEqual([old.backgroundImage, old.backgroundStrength, old.backgroundSides, old.backgroundFor], ["", 30, "front", "all"]);
  assert.strictEqual(I.validateSettings({ secMicrotext: false }).value.secMicrotext, false);
  assert.strictEqual(I.validateSettings({ secHologram: "no" }).ok, false, "true or false only");
  assert.strictEqual(I.shapeSettings(JSON.stringify({ secGhost: "x" })).secGhost, true, "lenient read drops junk");
});

test("update 98 settings: the background picture, how strong it shows, which sides and whose cards", () => {
  assert.strictEqual(I.validateSettings({ backgroundImage: JPG_URL }).value.backgroundImage, JPG_URL);
  assert.strictEqual(I.validateSettings({ backgroundImage: "data:image/png;base64,iVBORw0KGgo=" }).ok, true);
  assert.strictEqual(I.validateSettings({ backgroundImage: "data:image/svg+xml;base64,PHN2Zz4=" }).ok, false, "no SVG (scripts)");
  assert.strictEqual(I.validateSettings({ backgroundImage: "https://evil.example/x.jpg" }).ok, false, "no outside address");
  assert.strictEqual(I.validateSettings({ backgroundImage: `data:image/jpeg;base64,${"A".repeat(I.BACKGROUND_MAX)}` }).ok, false, "too big");
  assert.strictEqual(I.validateSettings({ backgroundImage: "" }, { ...I.DEFAULT_SETTINGS, backgroundImage: JPG_URL }).value.backgroundImage, "", "removed");
  assert.strictEqual(I.validateSettings({ backgroundStrength: 45 }).value.backgroundStrength, 45);
  assert.strictEqual(I.validateSettings({ backgroundStrength: "35" }).value.backgroundStrength, 35);
  for (const bad of [5, 61, "lots", null]) assert.strictEqual(I.validateSettings({ backgroundStrength: bad }).ok, false, String(bad));
  assert.strictEqual(I.validateSettings({ backgroundSides: "both" }).value.backgroundSides, "both");
  assert.strictEqual(I.validateSettings({ backgroundSides: "back" }).ok, false);
  assert.strictEqual(I.validateSettings({ backgroundFor: "staff" }).value.backgroundFor, "staff");
  assert.strictEqual(I.validateSettings({ backgroundFor: "parents" }).ok, false);
});

test("update 98: the settings reply never carries the picture; a version that changes with it; saving keeps or removes it", async () => {
  const pub = I.publicSettings({ ...I.DEFAULT_SETTINGS, backgroundImage: JPG_URL });
  assert.strictEqual("backgroundImage" in pub, false);
  assert.strictEqual(pub.hasBackground, true);
  assert.match(pub.backgroundVersion, /^[0-9a-f]{12}$/);
  assert.notStrictEqual(I.publicSettings({ backgroundImage: "data:image/png;base64,iVBORw0KGgo=" }).backgroundVersion, pub.backgroundVersion);
  assert.deepStrictEqual([I.publicSettings(I.DEFAULT_SETTINGS).hasBackground, I.publicSettings(I.DEFAULT_SETTINGS).backgroundVersion], [false, ""]);

  const pool = settingsPool();
  let r = await I.saveSettings(pool, { backgroundImage: JPG_URL, backgroundStrength: 40, secGhost: false }, "Office");
  assert.strictEqual(r.status, 200);
  assert.strictEqual("backgroundImage" in r.body.settings, false, "the save reply is small too");
  assert.deepStrictEqual([r.body.settings.hasBackground, r.body.settings.backgroundStrength, r.body.settings.secGhost], [true, 40, false]);
  assert.strictEqual(JSON.parse(pool.st.json).backgroundImage, JPG_URL, "stored once");
  // the settings page sends everything except the picture when it did not change: the picture stays
  r = await I.saveSettings(pool, { ...r.body.settings, returnText: "Return to Eregi Mixed." }, "Office");
  assert.strictEqual(r.status, 200);
  assert.strictEqual(JSON.parse(pool.st.json).backgroundImage, JPG_URL, "kept when not sent");
  assert.strictEqual("hasBackground" in JSON.parse(pool.st.json), false, "reply-only keys are never stored");
  const got = await I.backgroundImage(pool);
  assert.strictEqual(got.mime, "image/jpeg");
  assert.ok(got.buf.equals(JPG));
  r = await I.saveSettings(pool, { backgroundImage: "" }, "Office");
  assert.strictEqual(r.body.settings.hasBackground, false);
  assert.strictEqual(await I.backgroundImage(pool), null);
  assert.strictEqual((await I.saveSettings(pool, { backgroundImage: "data:text/html;base64,PGI+" }, "Office")).status, 400);
});

test("update 98 routes: /background sends the picture whole, /stamp the School settings stamp, /summary stays small", async () => {
  const http = require("http");
  const express = require("express");
  const dir = path.join(__dirname, "..", "uploads", "zz-u98-test");
  fs.mkdirSync(dir, { recursive: true });
  const stampBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 120 }, (_, i) => i)]);
  fs.writeFileSync(path.join(dir, "stamp.png"), stampBytes);
  const pool = settingsPool({ stampUrl: "/uploads/zz-u98-test/stamp.png", logoUrl: null });
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use((req, _res, next) => { req.pool = pool; req.user = { id: 1, role: "admin", source: "Users" }; next(); });
  app.use("/api/id-cards", require("../routes/idCards")({ actorName: async () => "Office" }));
  const server = http.createServer(app);
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const base = `http://127.0.0.1:${server.address().port}/api/id-cards`;
  try {
    assert.strictEqual((await fetch(`${base}/background`)).status, 404, "none yet");
    const put = await fetch(`${base}/settings`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ backgroundImage: JPG_URL, backgroundSides: "both" }) });
    assert.strictEqual(put.status, 200);
    const bg = await fetch(`${base}/background?v=abc`);
    assert.strictEqual(bg.status, 200);
    assert.strictEqual(bg.headers.get("content-type"), "image/jpeg");
    assert.ok(Buffer.from(await bg.arrayBuffer()).equals(JPG), "every byte arrives");
    const st = await fetch(`${base}/stamp`);
    assert.strictEqual(st.status, 200);
    assert.strictEqual(st.headers.get("content-type"), "image/png");
    assert.ok(Buffer.from(await st.arrayBuffer()).equals(stampBytes));
    const sum = await fetch(`${base}/summary`);
    const body = await sum.text();
    assert.strictEqual(body.includes(JPG.toString("base64").slice(0, 40)), false, "the picture is not in the summary");
    const j = JSON.parse(body);
    assert.deepStrictEqual([j.settings.hasBackground, j.settings.backgroundSides, j.school.hasStamp], [true, "both", true]);
    assert.strictEqual(sum.headers.get("cache-control"), "no-store");
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("update 98: the card logo is the School settings logo; the card page reloads it when it changes", () => {
  const route = read("routes/idCards.js");
  assert.ok(route.includes("sch.logoUrl ? S().diskPathOf(sch.logoUrl) : null"));
  assert.ok(read("services/idcards/idcards.js").includes("hasLogo: !!s.logoUrl, logoUrl: s.logoUrl || null"));
  const page = fs.readFileSync(path.join(__dirname, "..", "..", "frontend", "src", "pages", "idcards", "IdCards.jsx"), "utf8");
  assert.ok(page.includes("/id-cards/logo?v="), "a new logo in School settings shows without reloading the page");
  assert.ok(page.includes("/id-cards/background?v=") && page.includes("/id-cards/stamp?v="));
});
