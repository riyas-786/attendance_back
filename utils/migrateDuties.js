// Duties saved by older versions have an end time. Turn it into a number of hours and delete the end time.
const Shift = require('../models/Shift');
const Settings = require('../models/Settings');
const { getSettings } = require('./settings');
const { toMin } = require('./duty');

async function migrateDuties() {
  const { payHoursPerDay } = await getSettings();
  const old = await Shift.collection.find({ $or: [{ workEnd: { $exists: true } }, { hours: { $exists: false } }] }).toArray();
  for (const s of old) {
    const minutes = s.workEnd ? (toMin(s.workEnd) - toMin(s.workStart) + 1440) % 1440 : 0;
    const hours = minutes ? Math.round((minutes / 60) * 100) / 100 : payHoursPerDay;
    await Shift.collection.updateOne({ _id: s._id }, { $set: { hours: Math.max(0.5, hours) }, $unset: { workEnd: '' } });
  }
  // settings that are no longer used
  await Settings.collection.updateMany({}, { $unset: { autoCheckoutTime: '', autoCheckoutHours: '' } });
  return old.length;
}

module.exports = { migrateDuties };
