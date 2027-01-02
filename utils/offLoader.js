// Database side of the automatic offs: what was carried forward, and one person's offs for any dates.
const Attendance = require('../models/Attendance');
const User = require('../models/User');
const { getSettings } = require('./settings');
const { resolvePeriod, monthPeriod, currentKey } = require('./period');
const { computeAutoOffs, isWorked } = require('./autoOffs');
const { isAutoOff } = require('./offs');
const { salaryFor, salaryMonthOf } = require('./salary');

const pad = (n) => String(n).padStart(2, '0');
const todayKey = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const shiftKey = (key, by) => {
  const [y, m] = key.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
};

// userId -> offs carried into this pay period from the one before (custom date ranges carry nothing)
async function loadCarried(userIds, period, startDay) {
  const out = new Map();
  if (period.custom || !userIds.length) return out;
  const prev = monthPeriod(shiftKey(period.key, -1), startDay);
  const recs = await Attendance.find({ user: { $in: userIds }, date: { $gte: prev.from, $lte: prev.to }, offDecision: 'carry' });
  for (const r of recs) {
    if (!isWorked(r)) continue;
    const id = String(r.user);
    out.set(id, (out.get(id) || 0) + (Number(r.offUnits) || 0));
  }
  return out;
}

// One person's automatic offs for a period; null when they do not apply
async function offsForPeriod(person, period, cfg) {
  // pay type as it was in that pay month (automatic offs are for monthly staff)
  const user = { ...(person.toObject ? person.toObject() : person), ...salaryFor(person, salaryMonthOf(period, cfg.payrollStartDay)) };
  if (!isAutoOff(user)) return null;
  const records = await Attendance.find({ user: user._id, date: { $gte: period.from, $lte: period.to } });
  const carried = await loadCarried([user._id], period, cfg.payrollStartDay);
  return computeAutoOffs({
    user, period, holidays: cfg.holidays, today: todayKey(),
    recs: new Map(records.map((r) => [r.date, r])), carried: carried.get(String(user._id)) || 0,
  });
}

// "userId|date" -> label, for every pay period touching from..to (used by the attendance report)
async function offLabels(userIds, from, to) {
  const out = new Map();
  const users = await User.find({ _id: { $in: userIds }, offType: 'monthly' });
  if (!users.length) return out;
  const cfg = await getSettings();
  const last = currentKey(to, cfg.payrollStartDay);
  for (let key = currentKey(from, cfg.payrollStartDay), n = 0; key <= last && n < 24; key = shiftKey(key, 1), n++) {
    const period = resolvePeriod({ month: key }, cfg.payrollStartDay, todayKey());
    for (const u of users) {
      const a = await offsForPeriod(u, period, cfg);
      if (!a) continue;
      for (const [date, units] of a.offs) out.set(`${u._id}|${date}`, units < 1 ? '½ off' : 'Off');
      for (const [date, p] of a.pending) {
        const what = { ot: 'paid as OT', carry: 'carried forward', none: 'no pay', '': 'PENDING' }[p.decision];
        out.set(`${u._id}|${date}`, `${p.units < 1 ? '½ ' : ''}unused off: ${what}`);
      }
    }
  }
  return out;
}

module.exports = { loadCarried, offsForPeriod, offLabels };
