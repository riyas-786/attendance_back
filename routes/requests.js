// Attendance requests: staff ask the admin to add a day / time / overtime they could not record themselves.
// Staff:  POST /api/requests, GET /api/requests/my, PUT /api/requests/:id/cancel
// Admin (or accountant with "Attendance: mark leave / absence ..."):
//         GET /api/requests?status=pending, PUT /api/requests/:id/review
const express = require('express');
const mongoose = require('mongoose');
const AttendanceRequest = require('../models/AttendanceRequest');
const { KINDS } = require('../models/AttendanceRequest');
const Attendance = require('../models/Attendance');
const Adjustment = require('../models/Adjustment');
const User = require('../models/User');
const { protect, allow } = require('../middleware/auth');
const { resolveRules } = require('../utils/rules');
const { isLate } = require('../utils/late');
const { salaryFor } = require('../utils/salary');
const { normalize, recompute, plain, MAX_SESSIONS_PER_DAY } = require('../utils/sessions');
const { getSettings } = require('../utils/settings');
const { payrollCfg, isOffDay, workingDaysIn } = require('../utils/payroll');
const { isRealDate, currentKey, monthPeriod } = require('../utils/period');

const router = express.Router();
router.use(protect);

const MAX_DAYS_BACK = 93; // how far back a request may go
const MAX_PENDING = 30; // per person
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const KIND_NAME = {
  present: 'Forgot to check in',
  checkout: 'Forgot to check out',
  overtime: 'Overtime / extra hours',
  offday: 'Worked on a weekend / holiday',
  other: 'Something else',
};

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (key, n) => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const hhmm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
// "YYYY-MM-DD" + "HH:MM" in the company time zone (the server runs in it, see server.js)
const at = (date, time) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  return new Date(y, m - 1, d, h, mi, 0, 0);
};
// a time at or before `after` is on the next day (night work that ends after midnight)
const endAt = (date, time, after) => {
  let t = at(date, time);
  if (after && t <= after) t = new Date(t.getTime() + 24 * 3600 * 1000);
  return t;
};
const minutesBetween = (start, end) => {
  const a = Number(start.slice(0, 2)) * 60 + Number(start.slice(3, 5));
  let b = Number(end.slice(0, 2)) * 60 + Number(end.slice(3, 5));
  if (b <= a) b += 24 * 60;
  return b - a;
};
const seesPay = (u) => u?.role === 'admin' || (u?.permissions || []).some((p) => ['payroll_view', 'payroll_edit', 'salary_summary'].includes(p));
const canPayEdit = (u) => u?.role === 'admin' || (u?.permissions || []).includes('payroll_edit');

// ---------------- staff ----------------

router.post('/', async (req, res) => {
  try {
    if (req.user.role !== 'staff') return res.status(403).json({ message: 'Only staff can send attendance requests' });
    const b = req.body || {};
    const kind = String(b.kind || '');
    const date = String(b.date || '');
    const start = String(b.start || '').trim();
    const end = String(b.end || '').trim();
    const reason = String(b.reason || '').trim();
    let hours = b.hours === '' || b.hours === null || b.hours === undefined ? 0 : Number(b.hours);

    if (!KINDS.includes(kind) || kind === 'overtime') return res.status(400).json({ message: 'Choose what the request is for' });
    if (!isRealDate(date)) return res.status(400).json({ message: 'Choose the date' });
    const today = dayKey();
    if (date > today) return res.status(400).json({ message: 'The date cannot be in the future' });
    if (date < addDays(today, -MAX_DAYS_BACK)) return res.status(400).json({ message: `Requests can go back at most ${MAX_DAYS_BACK} days. Speak to the admin for older days.` });
    if (req.user.joinDate && date < req.user.joinDate) return res.status(400).json({ message: 'That day is before your join date' });
    if ((start && !TIME_RE.test(start)) || (end && !TIME_RE.test(end))) return res.status(400).json({ message: 'Times must be like 09:00' });
    if (reason.length < 3) return res.status(400).json({ message: 'Write a short reason (what happened, what you worked on)' });
    if (!Number.isFinite(hours) || hours < 0 || hours > 24) return res.status(400).json({ message: 'Hours must be between 0 and 24' });

    if ((kind === 'present' || kind === 'offday') && !(start && end)) return res.status(400).json({ message: 'Give the time you started and the time you finished' });
    if (kind === 'checkout' && !end) return res.status(400).json({ message: 'Give the time you left' });
    if (kind === 'overtime') {
      if (start && end) hours = r2(minutesBetween(start, end) / 60);
      if (!(hours > 0)) return res.status(400).json({ message: 'Give the extra hours, or the start and end time of the extra work' });
    }
    if (start && end && start === end) return res.status(400).json({ message: 'The start and end time are the same' });

    const dupe = await AttendanceRequest.findOne({ user: req.user._id, date, kind, status: 'pending' });
    if (dupe) return res.status(409).json({ message: 'You already have a waiting request of this kind for that day. Cancel it first to send a new one.' });
    if ((await AttendanceRequest.countDocuments({ user: req.user._id, status: 'pending' })) >= MAX_PENDING) {
      return res.status(429).json({ message: 'You have too many waiting requests. Wait for the admin to decide on them.' });
    }

    const doc = await AttendanceRequest.create({
      user: req.user._id, date, kind,
      start: kind === 'checkout' ? '' : start, end, hours: kind === 'overtime' ? r2(hours) : 0, reason: reason.slice(0, 500),
    });
    res.status(201).json(doc);
  } catch (err) {
    res.status(400).json({ message: 'Could not send the request' });
  }
});

router.get('/my', async (req, res) => {
  const list = await AttendanceRequest.find({ user: req.user._id }).populate('reviewedBy', 'name').sort({ createdAt: -1 }).limit(200);
  res.json(list);
});

router.put('/:id/cancel', async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Request not found' });
  const doc = await AttendanceRequest.findOneAndUpdate(
    { _id: req.params.id, user: req.user._id, status: 'pending' },
    { status: 'cancelled' },
    { new: true }
  );
  if (!doc) return res.status(400).json({ message: 'Only your own waiting requests can be cancelled' });
  res.json(doc);
});

// ---------------- admin ----------------

// One hour of this person's normal pay on that date (for a suggested overtime amount)
function hourRate(u, date, s, cfg) {
  // the salary that applied on that date
  u = { payType: u.payType, ...salaryFor(u, currentKey(date, s.payrollStartDay || 1)) };
  const base = u.baseSalary;
  if (!base) return 0;
  if (u.payType === 'hourly') return base;
  if (u.payType === 'daily') return base / cfg.hoursPerDay;
  const p = monthPeriod(currentKey(date, s.payrollStartDay || 1), s.payrollStartDay || 1);
  const wd = workingDaysIn(p.from, p.to, cfg).length || 1;
  return base / wd / cfg.hoursPerDay;
}

router.get('/', allow('attendance_edit'), async (req, res) => {
  try {
    const status = String(req.query.status || '');
    const filter = ['pending', 'approved', 'rejected', 'cancelled'].includes(status) ? { status } : {};
    // people who have been deactivated are not listed
    filter.user = { $nin: (await User.find({ active: false }).select('_id')).map((u) => u._id) };
    const list = await AttendanceRequest.find(filter)
      .populate('user', 'name department employeeId payType baseSalary salaryHistory joinDate')
      .populate('reviewedBy', 'name')
      .sort({ date: -1, createdAt: -1 })
      .limit(500);

    const s = await getSettings();
    const cfg = payrollCfg(s);
    const pay = seesPay(req.user);
    // what is on record for each person / day right now, so the admin can compare
    const keys = list.filter((r) => r.user).map((r) => ({ user: r.user._id, date: r.date }));
    const recs = keys.length ? await Attendance.find({ $or: keys }) : [];
    const byKey = new Map(recs.map((r) => [`${r.user}|${r.date}`, normalize(r)]));

    res.json(list.map((r) => {
      const o = r.toObject();
      const rec = byKey.get(`${r.user?._id}|${r.date}`);
      o.offDay = isOffDay(r.date, cfg);
      o.current = rec
        ? {
            status: rec.status, halfDay: !!rec.halfDay, auto: !!rec.auto, otStatus: rec.otStatus || '',
            sessions: rec.sessions.map((x) => ({ in: hhmm(new Date(x.in)), out: x.out ? hhmm(new Date(x.out)) : '', outMethod: x.outMethod || '', inMethod: x.inMethod || '' })),
            hours: r2((rec.workedMinutes || 0) / 60),
          }
        : null;
      if (o.user) {
        if (pay && r.status === 'pending') {
          const rate = hourRate(r.user, r.date, s, cfg);
          const h = r.hours || (r.start && r.end ? minutesBetween(r.start, r.end) / 60 : 0);
          o.suggest = { hourRate: r2(rate), otMultiplier: cfg.otMultiplier, amount: r2(rate * h * cfg.otMultiplier), currency: cfg.currency };
        }
        delete o.user.salaryHistory;
        delete o.user.baseSalary; // never sent in the list; only the suggestion above
        if (!pay) delete o.user.payType;
      }
      return o;
    }));
  } catch (err) {
    res.status(500).json({ message: 'Could not load the requests' });
  }
});

// Add (or close) the day's time on the attendance record. Returns a short summary, or throws a message.
async function applyAttendance(reqDoc, person, { start, end, status, offday, percent }) {
  const cfg = payrollCfg(await getSettings());
  const date = reqDoc.date;
  if (offday && !isOffDay(date, cfg)) throw new Error('That day is a normal working day, not a weekend or holiday. Apply it as attendance (or as an earning for overtime).');

  const found = await Attendance.findOne({ user: person._id, date });
  const record = normalize(found || new Attendance({ user: person._id, date }));
  let summary;

  if (!start) {
    // close the last check-in at the time they left (a forgotten or automatic check-out)
    if (!end) throw new Error('Give the check-out time');
    const last = record.sessions[record.sessions.length - 1];
    if (!last) throw new Error('There is no check-in on that day to close. Give a check-in time as well.');
    const outAt = endAt(date, end, new Date(last.in));
    if (outAt - new Date(last.in) > 24 * 3600 * 1000) throw new Error('That check-out would be more than 24 hours after the check-in');
    last.out = outAt;
    last.outMethod = 'admin';
    summary = `Check-out set to ${end}`;
  } else {
    const inAt = at(date, start);
    const outAt = end ? endAt(date, end, inAt) : undefined;
    // a day the system filled in (auto attendance) or one with no time at all: the requested time replaces it
    const onlyAuto = record.sessions.length && record.sessions.every((x) => x.inMethod === 'auto');
    if (onlyAuto || !record.sessions.length) record.sessions = [];
    const same = record.sessions.find((x) => new Date(x.in).getTime() === inAt.getTime());
    if (same) {
      if (outAt) { same.out = outAt; same.outMethod = 'admin'; }
    } else {
      if (record.sessions.length >= MAX_SESSIONS_PER_DAY) throw new Error('That day already has the most check-ins allowed');
      // work on a plain list (as the manual correction does) and put it back sorted
      const list = record.sessions.map((x) => plain(x));
      list.push({ in: inAt, out: outAt, inMethod: 'admin', outMethod: outAt ? 'admin' : undefined });
      list.sort((a, b) => new Date(a.in) - new Date(b.in));
      for (let i = 0; i < list.length - 1; i++) {
        const a = list[i];
        const b = list[i + 1];
        if (!a.out || new Date(a.out) > new Date(b.in)) {
          throw new Error(`This time overlaps a check-in already on record (${hhmm(new Date(a.in))}–${a.out ? hhmm(new Date(a.out)) : 'still open'}). Correct that day on the Payroll page instead.`);
        }
      }
      record.sessions = list;
    }
    summary = `${start}${end ? '–' + end : ''} added`;
  }

  // leave / absence on that day turns into a worked day
  if (['leave', 'absent'].includes(record.status) || !found || status) {
    const rules = await resolveRules(person);
    record.status = status === 'present' || status === 'late' ? status : isLate(new Date(record.sessions[0].in), rules) ? 'late' : 'present';
    record.halfDay = false;
  }
  record.auto = false;
  if (offday) {
    record.otStatus = 'accepted';
    record.otPercent = percent;
  }
  const line = `From request: ${reqDoc.reason}`.slice(0, 200);
  record.note = record.note ? `${record.note} · ${line}`.slice(0, 500) : line;
  recompute(record);
  await record.save();
  return `${summary} · ${record.status}${offday ? ` · paid as weekend / holiday OT at ${percent}%` : ''}`;
}

// body: { decision: 'approved' | 'rejected', note?, action?: 'attendance' | 'offday' | 'earning' | 'none',
//         start?, end?, status?: 'present' | 'late' | '' (attendance / offday), percent? (offday),
//         label?, amount? (earning) }
router.put('/:id/review', allow('attendance_edit'), async (req, res) => {
  const b = req.body || {};
  const decision = b.decision;
  const note = String(b.note || '').trim().slice(0, 300);
  if (!['approved', 'rejected'].includes(decision)) return res.status(400).json({ message: 'Decision must be approved or rejected' });
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Request not found' });

  const doc = await AttendanceRequest.findById(req.params.id);
  if (!doc) return res.status(404).json({ message: 'Request not found' });
  if (doc.status !== 'pending') return res.status(400).json({ message: `This request is already ${doc.status}` });

  if (decision === 'rejected') {
    const done = await AttendanceRequest.findOneAndUpdate(
      { _id: doc._id, status: 'pending' },
      { status: 'rejected', reviewedBy: req.user._id, reviewedAt: new Date(), reviewNote: note },
      { new: true }
    );
    return done ? res.json(done) : res.status(409).json({ message: 'Someone else already decided on this request' });
  }

  // check everything before touching any record
  const action = String(b.action || '');
  if (!['attendance', 'offday', 'earning', 'none'].includes(action)) return res.status(400).json({ message: 'Choose how to apply the request' });
  const start = String(b.start || '').trim();
  const end = String(b.end || '').trim();
  if ((start && !TIME_RE.test(start)) || (end && !TIME_RE.test(end))) return res.status(400).json({ message: 'Times must be like 09:00' });
  if ((action === 'attendance' || action === 'offday') && !start && !end) return res.status(400).json({ message: 'Give the check-in and / or check-out time to add' });
  if (action === 'offday' && !start) return res.status(400).json({ message: 'Give the check-in time for the weekend / holiday work' });
  let percent = 100;
  if (action === 'offday' && b.percent !== undefined && b.percent !== '') {
    percent = Number(b.percent);
    if (!Number.isFinite(percent) || percent < 1 || percent > 100) return res.status(400).json({ message: 'Percentage must be between 1 and 100' });
    percent = r2(percent);
  }
  const label = String(b.label || '').trim().slice(0, 60);
  const amount = r2(b.amount);
  if (action === 'earning') {
    if (!canPayEdit(req.user)) return res.status(403).json({ message: 'Adding an amount to salary needs the "Payroll: add or remove extra earnings" permission' });
    if (!label) return res.status(400).json({ message: 'Give the item name, e.g. Overtime or Over duty' });
    if (!(amount > 0) || amount > 100000000) return res.status(400).json({ message: 'Amount must be more than 0' });
  }
  const person = await User.findById(doc.user);
  if (!person) return res.status(404).json({ message: 'Staff member not found' });

  // claim it so two admins (or a double click) cannot apply it twice
  const claimed = await AttendanceRequest.findOneAndUpdate(
    { _id: doc._id, status: 'pending' },
    { status: 'approved', reviewedBy: req.user._id, reviewedAt: new Date(), reviewNote: note },
    { new: true }
  );
  if (!claimed) return res.status(409).json({ message: 'Someone else already decided on this request' });

  try {
    let summary = 'Approved';
    let adjustment;
    if (action === 'attendance' || action === 'offday') {
      summary = await applyAttendance(claimed, person, { start, end, status: ['present', 'late'].includes(b.status) ? b.status : '', offday: action === 'offday', percent });
    } else if (action === 'earning') {
      const cfg = payrollCfg(await getSettings());
      const narration = `${KIND_NAME[claimed.kind]} (request): ${claimed.reason}`.slice(0, 300);
      const adj = await Adjustment.create({
        user: person._id, date: claimed.date, month: claimed.date.slice(0, 7), type: 'earning', label,
        amount, note: narration, createdBy: req.user._id,
      });
      adjustment = adj._id;
      summary = `${label} ${amount} ${cfg.currency} added to salary`;
    }
    claimed.applied = { action, summary, adjustment };
    await claimed.save();
    res.json(claimed);
  } catch (err) {
    // nothing was applied: put the request back so it can be decided again
    await AttendanceRequest.updateOne({ _id: claimed._id }, { status: 'pending', $unset: { reviewedBy: 1, reviewedAt: 1 }, reviewNote: '' });
    res.status(400).json({ message: err.message || 'Could not apply the request' });
  }
});

module.exports = router;
