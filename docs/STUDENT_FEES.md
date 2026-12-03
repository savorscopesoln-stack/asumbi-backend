# Student fees module

Students can see their balance, pay by M-Pesa, card or any Kenyan bank, download receipts and get notified. The fees office bills students, matches payments and imports bank statements. Overdue accounts can have chosen student features paused automatically, and the office can override that for any student.

Backend tests: `node --test --test-force-exit test/studentFees.test.js` passes 30/30. All SQL was parse-checked as T-SQL (53 statements). Screenshots of every screen are in `screenshots/`.

---

## 1. How money reaches the school

| Rail | Works with | How the payment is detected |
|---|---|---|
| **M-Pesa prompt (STK Push)** | The school's own paybill or till on Safaricom Daraja | Instantly, by Safaricom callback |
| **Lipa na M-Pesa, school paybill** | Same shortcode, student types the admission number as the account | Instantly, by C2B confirmation |
| **Lipa na M-Pesa, bank paybill** | **All 43 banks and microfinance banks** (e.g. Equity 247247, KCB 522522, Co-op 400200, Absa 303030, NCBA 880100…). The account is `<school account>#<admNo>` and the format is editable per bank | Live bank notification (below) **or** statement import |
| **Bank app, PesaLink, branch deposit** | Every bank | Live bank notification **or** statement import |
| **Card / bank checkout** | Pesapal (Visa, Mastercard, wallets) | Pesapal IPN, then double-checked against Pesapal |
| **Cash, cheque or slip at the office** | Bursar records it | Manual entry, with a duplicate-reference check |

**Live bank notifications** (Banks & M-Pesa tab → bank → "Live notifications"):
- Built-in adapters: Equity (Jenga), KCB (Buni) and Co-operative Bank.
- Every other bank uses the **generic** adapter. Paste the field names from the bank's IPN spec as JSON, for example `{"amount":"TransAmount","reference":"TransID","accountRef":"BillRefNumber"}`.
- Banks with no API still work through **statement import**. Upload the CSV or Excel statement from internet banking. Columns are detected automatically, lines are matched by account reference, then admission number in the narration, then phone. Already-imported references are skipped.

> Paybills marked `*` in the banks table come from public lists. The school should confirm them with its bank. All of them can be edited.

Unmatched payments are never lost. They wait under **Payments → To match** until someone assigns them to a student.

---

## 2. How it is wired into this system (already done)

**Backend**
- `services/studentFees/`, `middleware/feeLock.js`, `routes/studentFees.js`, `routes/studentFeesHooks.js`.
- `server.js`: `ensureStudentFeesSchema` at tenant start; the public payment hooks are mounted **above** the body parser (bank and Safaricom signatures need the raw body); `/api/student-fees`; the reminder scheduler; and `requireFeesCleared(...)` on practicum, meals, LMS, results (`/api/student/marks`, `/positions`, `/api/marks/report`), exams, leave, leave-outs and student council. Exams use `EXAM_IN_PROGRESS` so a paper already being sat is never cut off.
- **Transcripts:** students download transcripts through report sessions and emailed links rather than a normal login, so `checkFeesCleared()` (in `middleware/feeLock.js`) is called in `routes/reportAccess.js` (`/transcript-exams`, `/transcript`, `/transcript-view`) and `routes/auth.js` (`/transcript-link`, `/transcript-link/view`).
- `"Fees"` is an admin page key in `utils/pages.js` (grantable to a bursar's sub-admin role, and switchable per school by Doravo Finance).
- The older `/api/fees` route is untouched.

**Frontend**
- `pages/Fees.jsx` + `pages/fees/*` (admin, route `/fees`), `pages/Student/StudentFees.jsx` (route `/student/fees`), `components/fees/*`, `utils/studentFees.js`. Both screens are lazy-loaded chunks.
- `StudentLayout` wraps the page area in `FeeLockGate`; any 402 `FEES_LOCKED` response shows the "Pay fees" notice. Background prefetches are ignored by the gate.
- `/student-fees` is on the API cache's never-cache list (balances and payment status are always live).
- `"Fees"` added to `permissions.js` and the admin sidebar (Administration group).

**Tests:** `node --test --test-force-exit tests/studentFees.test.js tests/studentFees.transcriptLock.test.js` (34 tests). These use node:test and are not part of `npm test`.

---

## 3. Environment variables

Every variable can be set **per school** as `KEY_<TENANT>`, which takes precedence over `KEY`. For example, `MPESA_SHORTCODE_ASUMBI` overrides `MPESA_SHORTCODE` for the `asumbi` tenant.

| Purpose | Variables |
|---|---|
| Core | `FEES_WEBHOOK_SECRET` (signs callback URLs; required), `FEES_PUBLIC_API_URL` (public https URL of the API, used in callback URLs), `FEES_APP_URL` or `FRONTEND_URL` (card checkout return), `FEES_REMINDER_WORKER=false` to switch the reminder scheduler off on extra instances |
| M-Pesa Daraja | `MPESA_ENV` (`sandbox`/`production`), `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_SHORTCODE`, `MPESA_PASSKEY`, `MPESA_TYPE` (`paybill`/`till`), `MPESA_TILL` (till number when the store number differs) |
| Pesapal | `PESAPAL_ENV`, `PESAPAL_CONSUMER_KEY`, `PESAPAL_CONSUMER_SECRET`, `PESAPAL_IPN_ID` (optional; registered automatically if blank) |
| Equity Jenga | `JENGA_IPN_USERNAME`, `JENGA_IPN_PASSWORD` |
| KCB Buni | `KCB_IPN_PUBLIC_KEY` (PEM, for signature verification) |
| Co-op Bank | `COOP_IPN_USERNAME`, `COOP_IPN_PASSWORD` |
| Any other bank | `FEES_IPN_SECRET_<BANK>` (HMAC-SHA256 in the `X-Signature` header) **or** `FEES_IPN_USER_<BANK>` and `FEES_IPN_PASS_<BANK>` (basic auth) |
| SMS (optional) | `AT_USERNAME`, `AT_API_KEY`, `AT_SENDER_ID`, `AT_ENV` (Africa's Talking). Without these the SMS option is greyed out and notices go in-app only |

---

## 4. Onboarding a school

1. **Banks & M-Pesa tab.** Switch on each bank where the school holds a fees account. Enter the account number and branch, and check the paybill and account format. Students see exact "how to pay" instructions for every bank switched on.
2. **M-Pesa.** Once the Daraja keys are set, press **Register paybill URLs with Safaricom**, which registers the C2B URLs. The callback URLs shown on the tab can be copied for the Daraja portal.
3. **Live bank notifications.** Give the bank the URL shown under the bank (`/api/student-fees/hooks/<tenant>/bank-<key>/<token>`) plus the credentials from the env vars.
4. **Billing tab.** Add term fees for whole classes or single students. A negative amount is a bursary or discount.
5. **Locks & notices tab.** Choose which features pause, the threshold (an overdue amount, or a minimum % paid), grace days and the message. Reminders can be automatic or sent on demand.
6. **Balances → student → Feature access.** Choose *Keep open* (e.g. a payment plan, optionally until a date) or *Pause now*. A reason is always required and logged.

Locks lift on their own once a payment confirms. Access is re-evaluated live, with at most 30 s of caching, and the student gets a notification.

---

## 5. API (summary)

Everything is under `/api/student-fees`, and errors come back as `{ message }`.

- **Student:** `GET /me`, `GET /me/access`, `POST /me/pay/mpesa`, `POST /me/pay/card`, `GET /me/intents/:id`, `GET /me/payments/:id/receipt.pdf`
- **Admin:** `overview`, `classes`, `students[/:id[/override]]`, `charges`, `charges/batches[/:id/void]`, `charges/:id/void`, `payments[/:id/allocate|reverse|receipt.pdf]`, `settings`, `reminders`, `channels[/:key]`, `channels/mpesa/register-c2b`, `statement/preview`, `statement/commit`, `audit`
- **Hooks (no login, token in URL):** `/hooks/:tenant/stk|c2b-validate|c2b-confirm|pesapal|bank-<key>/:token`
- **Locked feature response:** HTTP 402 `{ code: "FEES_LOCKED", feature, message, balance, overdue }`

Safeguards:
- Duplicate references are rejected, so callbacks and imports are idempotent.
- M-Pesa amounts must be whole shillings, up to KES 250,000.
- Card payments start at KES 10.
- STK prompts are re-queried after 20 s and expire after 10 minutes.
- Every admin action is written to the **Activity** log.
