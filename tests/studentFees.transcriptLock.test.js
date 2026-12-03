/* Transcript lock for report-session / emailed-link flows (checkFeesCleared). Run with:
   node --test --test-force-exit tests/studentFees.transcriptLock.test.js */
const test = require("node:test");
const assert = require("node:assert/strict");
const locks = require("../services/studentFees/locks");
const { createFeesService, _directoryCache } = require("../services/studentFees/service");
const { createMemoryRepo } = require("./studentFees.memoryRepo");
const { checkFeesCleared } = require("../middleware/feeLock");

const STUDENTS = [{ id: 1, name: "Amina", admissionNo: "A/1", studentClass: "Year 1", phone: "0711000111" }];
const fresh = (tenant) => { _directoryCache.clear(); locks.invalidate(tenant); const repo = createMemoryRepo({ students: STUDENTS }); return { repo, svc: createFeesService({ repo, tenant }) }; };
const bill = (svc) => svc.addCharges({ classes: ["Year 1"], items: [{ description: "Tuition", amount: 30000 }], term: "T1", due_date: "2026-01-10" }, "bursar");

test("nothing is locked until the school switches transcripts on", async () => {
  const { repo, svc } = fresh("tl1"); await bill(svc);
  assert.equal(await checkFeesCleared({ repo, tenant: "tl1", studentId: 1, feature: "transcripts" }), null);
});

test("overdue student with transcripts locked gets the 402 body; paying lifts it", async () => {
  const { repo, svc } = fresh("tl2"); await bill(svc);
  await svc.saveLockSettings({ lock_enabled: true, lock_features: ["transcripts"], lock_mode: "amount", lock_threshold: 0, lock_grace_days: 0 }, "admin");
  const b = await checkFeesCleared({ repo, tenant: "tl2", studentId: 1, feature: "transcripts" });
  assert.equal(b.code, "FEES_LOCKED"); assert.equal(b.feature, "transcripts"); assert.equal(b.balance, 30000);
  await svc.recordPayment({ student_id: 1, amount: 30000, channel: "manual", provider: "manual", provider_ref: "CASH-T" });
  locks.invalidate("tl2");
  assert.equal(await checkFeesCleared({ repo, tenant: "tl2", studentId: 1, feature: "transcripts" }), null);
});

test("a different locked feature does not block transcripts", async () => {
  const { repo, svc } = fresh("tl3"); await bill(svc);
  await svc.saveLockSettings({ lock_enabled: true, lock_features: ["exams"], lock_mode: "amount", lock_threshold: 0 }, "admin");
  assert.equal(await checkFeesCleared({ repo, tenant: "tl3", studentId: 1, feature: "transcripts" }), null);
});

test("fails open: unreadable fees tables / bad input never block a student", async () => {
  const broken = { getSettings: async () => { throw new Error("db down"); } };
  const origErr = console.error; console.error = () => {};
  try {
    assert.equal(await checkFeesCleared({ repo: broken, tenant: "tl4", studentId: 1, feature: "transcripts" }), null);
  } finally { console.error = origErr; }
  assert.equal(await checkFeesCleared({ repo: createMemoryRepo({ students: STUDENTS }), tenant: "tl5", studentId: "x", feature: "transcripts" }), null);
  assert.equal(await checkFeesCleared({ repo: createMemoryRepo({ students: STUDENTS }), tenant: "tl5", studentId: 1, feature: "nope" }), null);
});
