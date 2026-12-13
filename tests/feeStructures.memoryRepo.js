/**
 * In-memory stand-in for services/feeStructures/repo.js — same method names and return shapes.
 *   students: [{ id, name, admissionNo, studentClass, phone, email, status,
 *               residence, guardian1_phone, guardian2_phone, guardian3_phone, guardian1_email }]
 */
function createMemoryStructRepo({ students = [] } = {}) {
  const db = { rows: [], audit: [], students: students.map((s) => ({ status: "active", ...s })) };
  let seq = 0;
  const clone = (x) => (x ? JSON.parse(JSON.stringify(x)) : x);
  const find = (id) => db.rows.find((r) => r.id === Number(id));
  const stamp = () => new Date().toISOString();

  return {
    _db: db,
    async list() { return clone(db.rows); },
    async get(id) { return clone(find(id)) || null; },
    async getByShareCode(code) { return clone(db.rows.find((r) => r.share_code === code)) || null; },
    async insert(s, by) {
      const row = { id: ++seq, status: "draft", share_code: null, billed: {}, published_at: null, last_sent_at: null, created_by: by || null, created_at: stamp(), updated_by: null, updated_at: null, ...clone(s) };
      db.rows.push(row);
      return row.id;
    },
    async update(id, s, by) { Object.assign(find(id), clone(s), { updated_by: by || null, updated_at: stamp() }); },
    async remove(id) { db.rows = db.rows.filter((r) => r.id !== Number(id)); },
    async setStatus(id, status, by) {
      const r = find(id);
      Object.assign(r, { status, updated_by: by || null, updated_at: stamp() });
      if (status === "published") r.published_at = stamp();
    },
    async setShareCode(id, code) {
      if (db.rows.some((r) => r.share_code === code && r.id !== Number(id))) throw new Error("duplicate share code");
      find(id).share_code = code;
    },
    async setBilled(id, billed) { find(id).billed = clone(billed); },
    async markSent(id) { find(id).last_sent_at = stamp(); },
    async audience({ classes = [] }) {
      return clone(db.students.filter((s) => s.status !== "graduated" && classes.includes(s.studentClass)));
    },
    async studentProfile(studentId) {
      const s = db.students.find((x) => x.id === Number(studentId));
      return s ? { id: s.id, studentClass: s.studentClass, residence: s.residence || null } : null;
    },
    async audit(actor, action, detail) { db.audit.push({ actor, action, detail: clone(detail) }); },
  };
}

module.exports = { createMemoryStructRepo };
