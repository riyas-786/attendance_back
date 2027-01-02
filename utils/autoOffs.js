// Monthly offs picked automatically (monthly-salary staff whose days-off set is "N offs per month").
//
//  - The first N days a person is absent in a pay period count as their offs: not deducted.
//    Dates the admin picked by hand are used first. Approved leave does not use offs; a half-day absence uses ½.
//  - When the period has ended, each unused off becomes a PENDING day: the last full days the person worked.
//    The admin decides: 'ot' (paid as overtime), 'carry' (added to the next period's offs) or 'none' (not paid).
//    Until then it is not paid.
//  - A person who joins in the middle of a period gets offs in proportion (rounded to ½).
//
// Pure calculation, no database access.
const { isAutoOff } = require('./offs');
const { datesBetween } = require('./period');

const half = (n) => Math.round(n * 2) / 2;
const isWorked = (r) => !!(r && r.checkIn && (r.status === 'present' || r.status === 'late'));

// absence units of one day: 0, 0.5 or 1
function absenceUnits(r, date, today, picked) {
  if (r?.status === 'leave') return 0;
  if (r?.status === 'absent') return r.halfDay ? 0.5 : 1;
  if (r?.checkIn) return 0;
  // no check-in: today and future days are not judged, except a day the admin picked in advance
  return date < today || picked ? 1 : 0;
}

/**
 * user    { offType, payType, monthlyOffs, offDates, joinDate }
 * period  { from, to, custom }
 * holidays  Set or array of company holidays (they are not offs and do not use one)
 * recs    Map date -> attendance record of this person
 * carried offs carried over from the previous period
 * returns null when automatic offs do not apply to this person
 */
function computeAutoOffs({ user, period, holidays, recs, today, carried = 0 }) {
  if (!isAutoOff(user)) return null;
  const hol = holidays instanceof Set ? holidays : new Set(holidays || []);
  const all = datesBetween(period.from, period.to);
  const days = all.filter((d) => !hol.has(d));
  const employed = days.filter((d) => !(user.joinDate && d < user.joinDate));
  let monthly = Math.max(0, Number(user.monthlyOffs) || 0);
  // custom dates that are not about a month long: offs in proportion
  if (period.custom && (all.length < 28 || all.length > 31)) monthly = half((monthly * all.length) / 30);
  const base = !employed.length ? 0 : employed.length === days.length ? monthly : half((monthly * employed.length) / days.length);
  const allowance = base + (employed.length ? carried : 0);

  const picked = new Set(user.offDates || []);
  const order = [...employed.filter((d) => picked.has(d)), ...employed.filter((d) => !picked.has(d))];
  const offs = new Map();
  let used = 0;
  for (const date of order) {
    if (used >= allowance) break;
    const units = Math.min(absenceUnits(recs.get(date), date, today, picked.has(date)), allowance - used);
    if (units > 0) { offs.set(date, units); used += units; }
  }

  const ended = today > period.to;
  const pending = new Map();
  if (ended) {
    let left = allowance - used;
    const decisionOf = (r) => r.offDecision || (r.otStatus === 'accepted' ? 'ot' : '');
    const worked = employed
      .filter((d) => isWorked(recs.get(d)) && !recs.get(d).halfDay)
      .map((date) => ({ date, decision: decisionOf(recs.get(date)) }))
      // days already decided stay picked; then the latest days first
      .sort((a, b) => !!b.decision - !!a.decision || b.date.localeCompare(a.date));
    for (const w of worked) {
      if (left <= 0) break;
      const units = Math.min(1, left);
      pending.set(w.date, { units, decision: w.decision });
      left -= units;
    }
  }
  return { base, carried: allowance - base, allowance, used, left: allowance - used, ended, offs, pending };
}

// plain-object form for the API
function offsJson(a) {
  if (!a) return null;
  const sorted = (m) => [...m].sort((x, y) => x[0].localeCompare(y[0]));
  return {
    allowance: a.allowance, carried: a.carried, used: a.used, left: a.left, ended: a.ended,
    offs: sorted(a.offs).map(([date, units]) => ({ date, units })),
    pending: sorted(a.pending).map(([date, p]) => ({ date, ...p })),
  };
}

module.exports = { computeAutoOffs, offsJson, isWorked };
