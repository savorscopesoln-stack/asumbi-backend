/* =========================================================================
   GATE: EARLY RETURN (update 91) — routes/gate.js asks before recording a re-entry.
   A leave the school made for a suspension carries return_not_before (the day the student may come back);
   an expulsion carries 2099-12-31. Coming back earlier needs the gate to confirm (the principal agreed).
========================================================================= */
const C = require("./common");

/* Pure: null when the student may come back now, else { message, return_on }. */
function earlyReturn(leave, now = Date.now()) {
  if (!leave) return null;
  const rnb = C.dayStr(leave.return_not_before);
  if (!rnb) return null;
  const today = C.todayKe(now);
  if (today >= rnb) return null;
  const name = leave.student_name || "This student";
  if (leave.origin === "expulsion" || rnb >= "2099-01-01") {
    return { return_on: null, message: `${name} was expelled and sent home. Let them in only if the principal has agreed.` };
  }
  return { return_on: rnb, message: `${name} is suspended and may only come back on ${C.fmtDay(rnb)}. Let them in early only if the principal has agreed.` };
}

module.exports = { earlyReturn };
