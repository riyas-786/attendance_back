// Closes check-ins that staff forgot to close: 16 hours after the check-in, whatever the duty.
// Runs every few minutes (see server.js). The time recorded is check-in + 16 hours, marked "auto",
// so the admin can correct it and approve it.

const Attendance = require('../models/Attendance');
const { getSettings } = require('./settings');
const { normalize, openSession, recompute } = require('./sessions');

const HOUR = 3600 * 1000;
const AUTO_CHECKOUT_HOURS = 16;
const keyOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; // server time = company time zone

// The check-out to record, or null when 16 hours have not passed yet
function closeTimeFor(inAt, now = new Date()) {
  const end = new Date(inAt.getTime() + AUTO_CHECKOUT_HOURS * HOUR);
  return now < end ? null : end;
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

  let closed = 0;
  for (const rec of records) {
    normalize(rec);
    const open = openSession(rec);
    if (!open) continue;
    const closeAt = closeTimeFor(new Date(open.in), now);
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

module.exports = { sweep, closeTimeFor, AUTO_CHECKOUT_HOURS };
