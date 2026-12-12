/* =========================================================================
   SCORE ROUNDING (update 77) — one rule for every score, percentage, total,
   average and mean the system shows: the NEAREST whole number, halves up
   (66.67 -> 67, 66.5 -> 67, 66.4 -> 66). Before update 77 they were rounded
   DOWN (66.99 -> 66). The tiny 1e-9 keeps 66.5 computed as 66.49999999 at 67.
   Frontend twin: frontend/src/utils/format.js (round2 / fmt2).
========================================================================= */
const whole = (n) => (n == null || Number.isNaN(Number(n)) ? null : Math.round(Number(n) + 1e-9));
/** For numbers known to be present (PDF cells, totals). */
const wholeNum = (n) => Math.round(Number(n) + 1e-9);

module.exports = { whole, wholeNum };
