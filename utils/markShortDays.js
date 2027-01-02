// Days already saved in the current pay period with under 1 hour of work become absent (older periods are left as paid)
const Attendance = require('../models/Attendance');
const { getSettings } = require('./settings');
const { monthPeriod, currentKey } = require('./period');
const { normalize, recompute } = require('./sessions');

async function markShortDays(now = new Date()) {
  const { payrollStartDay } = await getSettings();
  const pad = (n) => String(n).padStart(2, '0');
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const { from } = monthPeriod(currentKey(today, payrollStartDay), payrollStartDay);
  const records = await Attendance.find({ date: { $gte: from }, status: { $in: ['present', 'late'] } });
  let changed = 0;
  for (const record of records) {
    normalize(record);
    recompute(record);
    if (!record.shortFrom) continue;
    await record.save();
    changed += 1;
  }
  return changed;
}

module.exports = { markShortDays };
