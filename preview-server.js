/* Optional local preview of the real Doravo TeacherDocs UI and API (no SQL or M-Pesa).
   Run after applying the overlay and building the frontend:
     DORAVO_ROOT=/path/to/doravo node backend/preview-server.js
   The in-memory store resets when this process stops. Demo account: 0700000000 / Cambridge123!
*/
const path = require('node:path');
const { createRequire } = require('node:module');
const root = path.resolve(process.env.DORAVO_ROOT || process.cwd());
const fromBackend = createRequire(path.join(root, 'backend', 'package.json'));
const express = fromBackend('express');
const ST = fromBackend('./utils/docShop/store');
const S = fromBackend('./utils/docShop/service');
const createRouter = fromBackend('./routes/docShop');
const app = express();
const store = ST.memoryStore();
const port = Number(process.env.PORT || 5173);
const dist = path.join(root, 'frontend', 'dist');

(async () => {
  await store.saveSettings({ enabled: true, prices: { scheme: 0, record: 0, lesson_plan: 0 }, previewRows: 40, recordNeedsPaidScheme: false, recordMinLessons: 0, lessonPlanMinBuy: 1 });
  await S.signup(store, { name: 'Cambridge Demo Teacher', phone: '0700000000', password: 'Cambridge123!', schoolName: 'Demo School', schoolType: 'cambridge', terms: true });
  app.use('/api/doc-shop', createRouter({ store, wallet: null, callbackUrl: () => '', mpesa: { stkPush: async () => { throw new Error('M-Pesa is disabled in this local preview.'); }, stkQuery: async () => ({}) } }));
  app.use('/api', (_req, res) => res.status(404).json({ message: 'This preview runs TeacherDocs only.' }));
  app.get('/', (_req, res) => res.redirect('/schemes'));
  app.use(express.static(dist, { index: false }));
  app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  app.listen(port, '0.0.0.0', () => console.log(`Cambridge TeacherDocs preview: http://0.0.0.0:${port}/schemes (demo 0700000000 / Cambridge123!; in-memory, no M-Pesa)`));
})().catch((e) => { console.error(e); process.exitCode = 1; });
