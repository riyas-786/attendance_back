// Closes check-ins that staff forgot to close.
// Runs every few minutes (see server.js). A check-in that is still open after the cut-off time is closed
// at the end of that person's shift, or after "N hours" when they have no shift end, and marked "auto"
// so the admin can see it and correct it (Overview -> Set check-out).

const Attendance = require('../models/Attendance');
const User = require('../models/User');
const { getSettings } = require('./settings');
const { resolveRules } = require('./rules');
const { isNight } = require('./duty');
const Shift = require('../models/Shift');
const { normalize, openSession, recompute } = require('./sessions');

const HOUR = 3600 * 1000;
const keyOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; // server time = company time zone

// the moment HH:MM on a calendar day (plus whole days), in the company time zone
function at(dateKey, hhmm, plusDays = 0) {
  const [y, m, d] = dateKey.split('-').map(Number);
  return new Date(y, m - 1, d + plusDays, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3, 5)), 0, 0);
}

/**
 * The 12-hour rule, by the duty actually worked (morning or night, whatever the assigned shift).
 * An open check-in is closed 12 hours after that duty's scheduled start, or 1 hour before the other
 * duty starts if that is sooner (never before this duty has ended). The time recorded is the scheduled end.
 * Returns the Date to record, or null when it is not due yet.
 */
function closeTimeFor(dateKey, inAt, rules, cfg, now = new Date(), shifts = []) {
  const night = isNight(inAt.getHours());
  const isKind = (t, wantNight) => isNight(Number(t.slice(0, 2))) === wantNight;
  const all = [rules, ...shifts, { workStart: cfg.workStart || '09:00' }];
  const duty = all.find((x) => x.workStart && isKind(x.workStart, night));
  const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const length = duty && duty.workEnd
    ? ((toMin(duty.workEnd) - toMin(duty.workStart) + 1440) % 1440 || 1440) * 60000
    : (Number(cfg.payHoursPerDay) || 8) * HOUR;

  // a night check-in after midnight belongs to the duty that started the evening before
  const start = duty ? at(keyOf(inAt), duty.workStart, night && inAt.getHours() < 4 ? -1 : 0) : inAt;
  let end = new Date(start.getTime() + length);
  if (end <= inAt) end = new Date(inAt.getTime() + length); // came in after the duty had ended

  let due = start.getTime() + 12 * HOUR;
  if (due <= inAt.getTime()) due = inAt.getTime() + 12 * HOUR;
  for (const other of all.filter((x) => x.workStart && isKind(x.workStart, !night))) {
    let next = at(keyOf(start), other.workStart);
    if (next <= start) next = at(keyOf(start), other.workStart, 1);
    due = Math.min(due, next.getTime() - HOUR);
  }
  due = Math.max(due, end.getTime());

  if (now.getTime() < due) return null;
  return end;
}

// Close every forgotten check-in of the last 35 days that is due. Returns how many were closed.
async function sweep(now = new Date()) {
  const cfg = await getSettings();
  if (!cfg.autoCheckoutEnabled) return 0;

  const fromKey = keyOf(new Date(now.getTime() - 35 * 24 * HOUR));
  const records = await Attendance.find({
    date: { $gte: fromKey },
    $or: [
      { sessions: { $elemMatch: { out: null } } },
      { sessions: { $size: 0 }, checkIn: { $ne: null }, checkOut: null }, // records saved before several sessions existed
    ],
  });

  const shifts = await Shift.find();
  let closed = 0;
  const rulesCache = new Map();
  for (const rec of records) {
    normalize(rec);
    const open = openSession(rec);
    if (!open) continue;
    let rules = rulesCache.get(String(rec.user));
    if (!rules) {
      const user = await User.findById(rec.user);
      if (!user) continue;
      rules = await resolveRules(user);
      rulesCache.set(String(rec.user), rules);
    }
    const closeAt = closeTimeFor(rec.date, new Date(open.in), rules, cfg, now, shifts);
    if (!closeAt) continue;
    open.out = closeAt;
    open.outMethod = 'auto';
    rec.autoApproved = false;
    recompute(rec);
    await rec.save();
    closed += 1;
  }
  return closed;
}

module.exports = { sweep, closeTimeFor };
