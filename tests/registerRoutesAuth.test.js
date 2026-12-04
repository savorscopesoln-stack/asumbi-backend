/* routes/register.js — /student and /teacher used to be open to anyone on the internet: a POST
   with a photo created an account and returned its username + password. They now carry the same
   rule as the /registration screen (protect + requirePage("Registration")). */
const { suite, test, assert } = require("./helpers/tinytest");
suite("registerRoutesAuth.test.js");

const router = require("../routes/register");
const { protect } = require("../middleware/authMiddleware");

function stackFor(path) {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods.post);
  assert.ok(layer, `POST ${path} exists`);
  return layer.route.stack.map((s) => s.handle);
}
function res() {
  const r = { statusCode: 200 };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.setHeader = () => {};
  return r;
}

for (const path of ["/student", "/teacher"]) {
  test(`POST ${path}: protect runs first, then a page check, then the handler`, () => {
    const hs = stackFor(path);
    assert.strictEqual(hs[0], protect, "protect is the first handler");
    assert.ok(hs.length >= 3, "page check sits between protect and the handler");
  });

  test(`POST ${path}: no token is refused before the upload/handler runs`, async () => {
    const hs = stackFor(path);
    const r = res(); let reached = false;
    await hs[0]({ headers: {}, originalUrl: "/api/register" + path, method: "POST" }, r, () => { reached = true; });
    assert.strictEqual(reached, false); assert.strictEqual(r.statusCode, 401);
  });

  test(`POST ${path}: page check — teacher/student refused, admin and permitted sub-admin allowed`, async () => {
    const page = stackFor(path)[1];
    const run = async (user) => { const r = res(); let ok = false; await page({ user }, r, () => { ok = true; }); return ok ? 200 : r.statusCode; };
    assert.strictEqual(await run({ role: "teacher", permissions: [] }), 403);
    assert.strictEqual(await run({ role: "student", permissions: [] }), 403);
    assert.strictEqual(await run({ role: "sub_admin", permissions: [] }), 403);
    assert.strictEqual(await run({ role: "admin", permissions: [] }), 200);
    assert.strictEqual(await run({ role: "sub_admin", permissions: ["Registration"] }), 200);
    assert.strictEqual(await run({ role: "module_admin", permissions: ["Registration"] }), 200);
  });
}
