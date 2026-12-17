/* Teacher Docs schedule in week/lesson positions. One period = one slot. */
const R = require('./rules');
const pos = (w, l, p) => (w - 1) * p + l;
function makeSchedule({ weeks, perWeek, startWeek, startLesson = 1, endWeek = weeks, endLesson = perWeek, breaks = [], doubleLessons = [], weekOneMonday = '', lessonDays = [] }) {
  const W = Number(weeks), P = Number(perWeek), sw = Number(startWeek), sl = Number(startLesson), ew = Number(endWeek), el = Number(endLesson);
  if (![W,P,sw,sl,ew,el].every(Number.isInteger) || W < 1 || W > 20 || P < 1 || P > 15 || sw < 1 || ew > W || sw > ew || sl < 1 || sl > P || el < 1 || el > P || pos(sw, sl, P) > pos(ew, el, P)) throw R.err(400, 'Choose a valid first and last lesson in the term.');
  const first = pos(sw, sl, P), last = pos(ew, el, P), blocked = new Map(), events = new Map();
  if (!Array.isArray(breaks) || breaks.length > 20) throw R.err(400, 'Add no more than 20 breaks.');
  const validDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0,10) === s;
  const needDates = breaks.some(b => b && ['date','both'].includes(b.basis));
  let monday = 0, days = [];
  if (needDates) {
    if (!validDate(weekOneMonday) || new Date(weekOneMonday).getUTCDay() !== 1) throw R.err(400, 'Choose the Monday of week 1 for date-based breaks.');
    if (!Array.isArray(lessonDays) || lessonDays.length !== P) throw R.err(400, 'Choose a weekday for every weekly lesson.');
    days = lessonDays.map(x => x === '' || x == null ? NaN : Number(x));
    if (days.some((x,i) => !Number.isInteger(x) || x < 0 || x > 6 || (i && x < days[i-1]))) throw R.err(400, 'Choose weekdays in lesson order, Monday to Sunday.');
    monday = Date.parse(weekOneMonday);
  }
  const dateAt = k => new Date(monday + ((Math.floor((k-1)/P)*7) + days[(k-1)%P])*86400000).toISOString().slice(0,10);
  for (const b of breaks) {
    if (!b || typeof b !== 'object') throw R.err(400, 'Enter a valid break.');
    const basis = b.basis || 'legacy';
    if (!['legacy','lesson','date','both'].includes(basis)) throw R.err(400, 'Choose how to mark the break.');
    const start = basis === 'lesson' ? '' : R.str(b.startDate,10), end = basis === 'lesson' ? '' : R.str(b.endDate,10);
    if ((start || end || basis === 'date' || basis === 'both') && (!validDate(start) || !validDate(end) || start > end)) throw R.err(400, 'Enter valid break start and end dates in order.');
    let byPosition = [], byDate = [], week = Number(b.week), fromLesson, toWeek, toLesson;
    if (basis !== 'date') {
      fromLesson = b.mode === 'range' || basis === 'both' || basis === 'lesson' ? Number(b.fromLesson) : 1;
      toWeek = b.mode === 'range' || basis === 'both' || basis === 'lesson' ? Number(b.toWeek) : week;
      toLesson = b.mode === 'range' || basis === 'both' || basis === 'lesson' ? Number(b.toLesson) : P;
      if (![week,fromLesson,toWeek,toLesson].every(Number.isInteger) || week < 1 || toWeek > W || fromLesson < 1 || fromLesson > P || toLesson < 1 || toLesson > P) throw R.err(400, 'Choose valid break week and lesson numbers.');
      const a = pos(week,fromLesson,P), z = pos(toWeek,toLesson,P);
      if (a > z || a < first || z > last) throw R.err(400, 'Each break must fit between the first and last lessons.');
      for (let k = a; k <= z; k++) byPosition.push(k);
    }
    if (basis === 'date' || basis === 'both') {
      const termEnd = new Date(monday + (W * 7 - 1)*86400000).toISOString().slice(0,10);
      if (start < weekOneMonday || end > termEnd) throw R.err(400, 'Break dates must be within the term weeks.');
      for (let k=first;k<=last;k++) if (dateAt(k)>=start && dateAt(k)<=end) byDate.push(k);
      if (basis === 'both' && (byDate.length !== byPosition.length || byDate.some((x,i)=>x!==byPosition[i]))) throw R.err(400, 'The dates and lesson positions interrupt different lessons. Adjust them to match.');
    }
    const positions = basis === 'date' ? byDate : byPosition;
    const label = R.str(b.label,60) || 'Break';
    const range = basis !== 'date' && (b.mode === 'range' || basis === 'both' || basis === 'lesson') ? ` (week ${week} lesson ${fromLesson} to week ${toWeek} lesson ${toLesson})` : '';
    const text = label + range + (start ? ` (${start} to ${end})` : '');
    for (const k of positions) { if (blocked.has(k)) throw R.err(400, 'Breaks cannot overlap.'); blocked.set(k, true); }
    let anchor = positions[0];
    if (anchor == null) { anchor = last + 1; for (let k=first;k<=last;k++) if (dateAt(k) >= start) { anchor = k; break; } }
    const eventWeek = positions.length ? Math.floor((anchor-1)/P)+1 : Math.max(1, Math.min(W, Math.floor((Date.parse(start)-monday)/(7*86400000))+1));
    if (!events.has(anchor)) events.set(anchor, []);
    events.get(anchor).push({ week: eventWeek, break: text });
  }
  if (!Array.isArray(doubleLessons) || doubleLessons.length > 15) throw R.err(400, 'Choose valid double lesson pairs.');
  const pairs = new Set();
  for (const x of doubleLessons) {
    const n = Number(x);
    if (!Number.isInteger(n) || n < 1 || n >= P || pairs.has(n) || pairs.has(n-1) || pairs.has(n+1)) throw R.err(400, 'Double lessons must be valid, non-overlapping consecutive pairs.');
    pairs.add(n);
  }
  const slots = [];
  for (let k=first; k<=last+1; k++) {
    if (events.has(k)) slots.push(...events.get(k));
    if (k > last || blocked.has(k)) continue;
    slots.push({week:Math.floor((k-1)/P)+1, lesson:(k-1)%P+1});
  }
  return {slots, capacity: slots.filter(s => !s.break).length, pairs};
}
function mergePairs(rows, pairs) {
  const out=[];
  const textKeys = ['strand','subStrand','resources','assessment','references','trainer','differentiation','atl'];
  const listKeys = ['slo','exp','kiq','competencies','values','pcis','links'];
  const mergeText = (a,b) => [...new Set([a,b].filter(Boolean))].join(' / ');
  for (let i=0; i<rows.length; i++) {
    const a=rows[i], b=rows[i+1];
    if (!a.break && b && !b.break && Number(a.week)===Number(b.week) && pairs.has(Number(a.lesson)) && Number(b.lesson)===Number(a.lesson)+1) {
      const taught = r => !!(String(r.strand || '').trim() || (String(r.subStrand || '').trim() && !/^revision\s*\/\s*catch-up$/i.test(r.subStrand)) || (Array.isArray(r.slo) && r.slo.length));
      const row = {...a, lesson: `${a.lesson}–${b.lesson}`, periods: 2, teachingPeriods: Number(taught(a)) + Number(taught(b))};
      for (const k of textKeys) row[k]=mergeText(a[k],b[k]);
      for (const k of listKeys) row[k]=[...new Set([...(Array.isArray(a[k]) ? a[k] : []), ...(Array.isArray(b[k]) ? b[k] : [])])];
      row.lessonMarker=mergeText(a.lessonMarker,b.lessonMarker);
      if (a.subNo !== b.subNo || a.part !== b.part) { row.subNo = mergeText(a.subNo,b.subNo); row.part = ''; }
      out.push(row); i++;
    } else out.push(a);
  }
  return out;
}
module.exports = { makeSchedule, mergePairs };
