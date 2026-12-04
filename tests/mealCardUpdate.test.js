/* PUT /api/meals/update/:id. Bug: the Meals admin "Edit" form sends { meals_per_day, meals_remaining, status } but the
   route read only number_of_days and computed remaining = per_day x days -> NaN -> every edit failed. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("mealCardUpdate.test.js");
const router = require("../routes/mealRoutes");
const admin = { id: 3, role: "admin", permissions: [] };
function run(method, url, body, { affected = 1 } = {}) {
  return new Promise((resolve) => {
    const calls = [];
    const p = { request() { const inputs = {}; const r = { input(n, _t, v) { inputs[n] = v; return r; }, async query(q) { calls.push({ q, inputs }); return { recordset: [], rowsAffected: [affected] }; } }; return r; } };
    const req = { method, url, originalUrl: url, path: url, query: {}, body, params: {}, headers: {}, user: admin, pool: p };
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ status: this.statusCode, body: b, calls }); return this; } };
    router.handle(req, res, () => resolve({ status: 404, calls }));
  });
}
test("edit form payload (meals_per_day + meals_remaining) is saved as sent; days/status kept when not sent", async () => {
  const r = await run("PUT", "/update/7", { meals_per_day: 3, meals_remaining: 41, status: "active" });
  assert.strictEqual(r.status, 200);
  const u = r.calls.find((c) => /UPDATE meal_cards/.test(c.q));
  assert.deepStrictEqual([u.inputs.id, u.inputs.meals_per_day, u.inputs.meals_remaining, u.inputs.number_of_days, u.inputs.status], [7, 3, 41, null, "active"]);
  assert.ok(/number_of_days = COALESCE\(@number_of_days, number_of_days\)/.test(u.q));
});
test("old payload (per day x days) still computes the balance", async () => {
  const r = await run("PUT", "/update/7", { meals_per_day: 3, number_of_days: 10 });
  const u = r.calls.find((c) => /UPDATE meal_cards/.test(c.q));
  assert.deepStrictEqual([r.status, u.inputs.meals_remaining, u.inputs.number_of_days, u.inputs.status], [200, 30, 10, null]);
});
test("bad input is a 400 with nothing written; unknown card is a 404", async () => {
  for (const b of [{ meals_per_day: 3 }, { meals_per_day: 0, meals_remaining: 5 }, { meals_per_day: 3, meals_remaining: -1 }, { meals_per_day: 3, meals_remaining: 2.5 }, { meals_per_day: "x", meals_remaining: 4 }]) {
    const r = await run("PUT", "/update/7", b); assert.strictEqual(r.status, 400, JSON.stringify(b)); assert.strictEqual(r.calls.length, 0);
  }
  assert.strictEqual((await run("PUT", "/update/abc", { meals_per_day: 3, meals_remaining: 4 })).status, 400);
  assert.strictEqual((await run("PUT", "/update/9", { meals_per_day: 3, meals_remaining: 4 }, { affected: 0 })).status, 404);
});
