// A duty is a start time plus a number of hours. Its end is always worked out, never stored.
const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const hhmm = (min) => `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

// when the duty that starts on `dateKey` is over (company time zone)
function dutyEnd(dateKey, workStart, hours) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const start = new Date(y, m - 1, d, Number(workStart.slice(0, 2)), Number(workStart.slice(3, 5)));
  return new Date(start.getTime() + hours * 3600 * 1000);
}

// does the duty run past midnight, and at what time of day does it end?
const isOvernight = (workStart, hours) => toMin(workStart) + hours * 60 > 1440;
const endClock = (workStart, hours) => hhmm((toMin(workStart) + Math.round(hours * 60)) % 1440);

// Is a check-in at `mins` (minutes after midnight) still part of the duty that started yesterday?
// Yes while that duty is running, unless it is within 2 hours of today's start (then the person is early for today).
const isFromYesterday = (mins, workStart, hours) =>
  isOvernight(workStart, hours) && mins < toMin(endClock(workStart, hours)) && mins < toMin(workStart) - 120;

module.exports = { dutyEnd, isOvernight, endClock, toMin, isFromYesterday };
