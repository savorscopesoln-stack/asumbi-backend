/* Finance -> Page access (frontend/src/config/componentAccess.js): every component is listed under the
   module that licenses it, every portal menu page has a switch, and every dependency names real components.
   The frontend file is ESM, so it is read as text here (the two repositories ship separately). */
const { suite, test, assert } = require("./helpers/tinytest");
suite("componentAccess.test.js");
const fs = require("fs");
const path = require("path");
const R = require("../utils/moduleRegistry");
const { PAGE_KEYS } = require("../utils/pages");

const FE = path.join(__dirname, "../../frontend/src");
const exists = fs.existsSync(path.join(FE, "config/componentAccess.js"));
const src = exists ? fs.readFileSync(path.join(FE, "config/componentAccess.js"), "utf8") : "";

// { module, items:[[portal,key]] } parsed from COMPONENT_GROUPS
function groups() {
  const body = src.slice(src.indexOf("export const COMPONENT_GROUPS"), src.indexOf("].map((g)"));
  return body.split(/\{ module: /).slice(1).map((chunk) => ({
    module: chunk.match(/^"([^"]+)"/)[1],
    items: [...chunk.matchAll(/\["(admin|student|teacher)", "([^"]+)", "[^"]+"\]/g)].map((m) => [m[1], m[2]]),
  }));
}
const menuRoutes = (file) => [...fs.readFileSync(path.join(FE, file), "utf8").matchAll(/path:\s*"(\/(?:student|teacher)[^"]*)"/g)].map((m) => m[1]);

test("component map: module of every component matches the module registry", () => {
  if (!exists) return;
  const where = new Map();
  for (const g of groups()) for (const [p, k] of g.items) {
    assert.ok(!where.has(`${p}:${k}`), `listed twice: ${p}:${k}`);
    where.set(`${p}:${k}`, g.module);
  }
  for (const [mk, def] of Object.entries(R.MODULE_DEFS)) {
    for (const [portal, keys] of Object.entries(def.pages || {})) for (const k of keys) {
      assert.equal(where.get(`${portal}:${k}`), mk, `${portal}:${k} belongs to ${mk}`);
    }
  }
  for (const [id] of where) if (id.startsWith("admin:")) assert.ok(PAGE_KEYS.includes(id.slice(6)), `unknown admin page ${id}`);
});

test("component map: every admin page and every student/teacher menu page has a switch", () => {
  if (!exists) return;
  const ids = new Set(groups().flatMap((g) => g.items.map(([p, k]) => `${p}:${k}`)));
  for (const k of PAGE_KEYS) assert.ok(ids.has(`admin:${k}`), `admin page ${k} missing`);
  for (const r of menuRoutes("pages/Student/StudentLayout.jsx")) assert.ok(ids.has(`student:${r}`), `student ${r} missing`);
  for (const r of menuRoutes("pages/teacher/TeacherLayout.jsx")) assert.ok(ids.has(`teacher:${r}`), `teacher ${r} missing`);
});

test("component map: dependencies only name listed components and never depend on themselves", () => {
  if (!exists) return;
  const ids = new Set(groups().flatMap((g) => g.items.map(([p, k]) => `${p}:${k}`)));
  const body = src.slice(src.indexOf("export const COMPONENT_DEPENDENCIES"), src.indexOf("export const MODULE_DEPENDENCIES"));
  const refs = [...body.matchAll(/ref\("(admin|student|teacher)", "([^"]+)"\)/g)].map((m) => `${m[1]}:${m[2]}`);
  assert.ok(refs.length > 40);
  for (const r of refs) assert.ok(ids.has(r), `dependency names unknown component ${r}`);
  for (const entry of body.split("{ id: ").slice(1)) {
    const [self, ...rest] = [...entry.matchAll(/ref\("(admin|student|teacher)", "([^"]+)"\)/g)].map((m) => `${m[1]}:${m[2]}`);
    assert.ok(!rest.includes(self), `${self} depends on itself`);
  }
  const modBody = src.slice(src.indexOf("export const MODULE_DEPENDENCIES"));
  for (const m of modBody.matchAll(/^  ([a-z]+): "/gm)) assert.ok(R.MODULE_DEFS[m[1]], `unknown module ${m[1]}`);
});
