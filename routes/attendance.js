const express = require('express');
const mongoose = require('mongoose');
const ExcelJS = require('exceljs');
const Attendance = require('../models/Attendance');
const User = require('../models/User');
const { protect, adminOnly, allow } = require('../middleware/auth');
const { verifyPresence } = require('../utils/presence');
const { resolveRules } = require('../utils/rules');
const { isLate } = require('../utils/late');
const { dutyEnd, endClock, isFromYesterday } = require('../utils/duty');
const Shift = require('../models/Shift');
const {
  MAX_SESSIONS_PER_DAY, normalize, openSession, recompute, secondsToWait, listSessions, detailSessions, placeText, mapUrl, plain, hasAutoCheckout,
} = require('../utils/sessions');
const { labelLocation } = require('../utils/place');
const { checkDevice } = require('../utils/device');
const { getSettings } = require('../utils/settings');
const { userCfg } = require('../utils/offs');
const { offsForPeriod, offLabels } = require('../utils/offLoader');
const { offsJson } = require('../utils/autoOffs');
const { payrollCfg, workingDaysIn, isOffDay } = require('../utils/payroll');
const { isRealDate, datesBetween } = require('../utils/period');

const router = express.Router();
router.use(protect);

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// 24-hour "17:30" by default, or 12-hour "5:30 PM" when h12 is true (reports: ?timeFormat=12)
const timeStr = (d, h12 = false) => {
  if (!d) return '';
  if (!h12) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${d.getHours() % 12 || 12}:${pad(d.getMinutes())} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
};
const wants12h = (req) => String(req.query.timeFormat || '') === '12';
const hoursStr = (mins) => (mins ? (mins / 60).toFixed(2) : '');

// A shift that runs past midnight belongs to the day it STARTED: arriving at 00:30 for a 21:00 shift counts for yesterday.
function attendanceDate(now, rules) {
  if (rules.overnight) {
    if (isFromYesterday(now.getHours() * 60 + now.getMinutes(), rules.workStart, rules.dutyHours)) return dayKey(new Date(now.getTime() - 24 * 3600 * 1000));
  }
  return dayKey(now);
}

// The record with a check-in that has no check-out yet (today's, or yesterday's for a shift that ran past midnight).
// Only counts when it started within the last 16 hours, so a forgotten check-out from yesterday never blocks today.
const MAX_OPEN_HOURS = 16;
async function findOpenRecord(userId, now) {
  const dates = [dayKey(now), dayKey(new Date(now.getTime() - 24 * 3600 * 1000))];
  const recs = await Attendance.find({ user: userId, date: { $in: dates } });
  for (const rec of recs.sort((a, b) => (a.date < b.date ? 1 : -1))) {
    const open = openSession(normalize(rec));
    if (open && now - open.in < MAX_OPEN_HOURS * 3600 * 1000) return rec;
  }
  return null;
}

// What the front end needs to know about THIS person's rules (no secrets)
// The pay period that contains today and the one before it (from Settings -> Pay period starts on day).
// Reports, Working hours and My attendance start on these dates, so every screen uses the same period.
router.get('/pay-period', async (req, res) => {
  try {
    const { monthPeriod, currentKey } = require('../utils/period');
    const startDay = (await getSettings()).payrollStartDay;
    const today = dayKey();
    const key = currentKey(today, startDay);
    const [y, m] = key.split('-').map(Number);
    const prevKey = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    const cur = monthPeriod(key, startDay);
    const prev = monthPeriod(prevKey, startDay);
    res.json({
      startDay, today, custom: Number(startDay) > 1,
      current: { key, from: cur.from, to: cur.to },
      previous: { key: prevKey, from: prev.from, to: prev.to },
    });
  } catch (err) {
    res.status(500).json({ message: 'Could not load the pay period' });
  }
});

router.get('/rules', async (req, res) => {
  try {
    const rules = await resolveRules(req.user);
    res.json({
      locationRequired: !!rules.sites,
      workStart: rules.workStart,
      dutyHours: rules.dutyHours,
      dutyEnd: endClock(rules.workStart, rules.dutyHours), // worked out for the screen, not stored
      graceMinutes: rules.graceMinutes,
      shiftName: rules.shiftName,
      places: rules.sites ? rules.sites.map((s) => s.name) : [],
    });
  } catch (err) {
    res.status(500).json({ message: 'Could not load rules' });
  }
});

// Today's record for the logged-in user
router.get('/today', async (req, res) => {
  if (req.user.role !== 'staff') return res.json(null);
  // someone still on a night shift that began yesterday gets yesterday's record, so they can check out
  const open = await findOpenRecord(req.user._id, new Date());
  res.json(open || (await Attendance.findOne({ user: req.user._id, date: dayKey() })));
});

// Check in  (body: { note?, lat?, lng?, accuracy? })
router.post('/check-in', async (req, res) => {
  try {
    if (req.user.role !== 'staff') return res.status(403).json({ message: 'Only staff accounts check in or out' });
    const dev = await checkDevice(req.user, req.headers['x-device-id']);
    if (!dev.ok) return res.status(dev.status).json({ message: dev.message });

    const rules = await resolveRules(req.user);
    const presence = verifyPresence(req.body, rules.cfg, rules.sites);
    if (!presence.ok) return res.status(presence.status).json({ message: presence.message });

    const now = new Date();
    if (await findOpenRecord(req.user._id, now)) return res.status(409).json({ message: 'You are already checked in. Check out first.' });
    const date = attendanceDate(now, rules);
    // An admin may have pre-marked the day as leave; the first check-in overrides it. A full-day absence does not allow check-in
    const record = normalize((await Attendance.findOne({ user: req.user._id, date })) || new Attendance({ user: req.user._id, date }));
    if (!record.isNew && record.status === 'absent' && !record.halfDay && !record.shortFrom) {
      return res.status(403).json({ message: 'Admin has already marked your absence.' });
    }

    if (openSession(record)) return res.status(409).json({ message: 'You are already checked in. Check out first.' });
    if (record.sessions.length >= MAX_SESSIONS_PER_DAY) {
      return res.status(409).json({ message: `You can check in at most ${MAX_SESSIONS_PER_DAY} times a day.` });
    }
    const wait = secondsToWait(record, now);
    if (wait > 0) return res.status(429).json({ message: `You just checked out. Please wait ${wait} seconds before checking in again.` });

    // Late is decided by the first check-in of the day only
    const first = record.sessions.length === 0;
    record.sessions.push({ in: now, inLocation: await labelLocation(presence.location, rules.cfg), inMethod: presence.method });
    // a half-day leave / absence keeps its status when the person comes in for the other half
    const keepHalf = record.halfDay && ['leave', 'absent'].includes(record.status);
    if (first && !keepHalf) {
      record.status = isLate(now, rules) ? 'late' : 'present';
    }
    record.note = req.body.note || record.note || '';
    recompute(record);
    await record.save();
    res.status(201).json(record);
  } catch (err) {
    res.status(500).json({ message: 'Could not check in' });
  }
});

// Check out
router.post('/check-out', async (req, res) => {
  try {
    if (req.user.role !== 'staff') return res.status(403).json({ message: 'Only staff accounts check in or out' });
    const dev = await checkDevice(req.user, req.headers['x-device-id']);
    if (!dev.ok) return res.status(dev.status).json({ message: dev.message });

    const rules = await resolveRules(req.user);
    const presence = verifyPresence(req.body, rules.cfg, rules.sites);
    if (!presence.ok) return res.status(presence.status).json({ message: presence.message });

    const now = new Date();
    const found = (await findOpenRecord(req.user._id, now)) || (await Attendance.findOne({ user: req.user._id, date: dayKey(now) }));
    if (!found?.checkIn) return res.status(400).json({ message: 'You have not checked in today' });
    const record = normalize(found);

    const open = openSession(record);
    if (!open) return res.status(409).json({ message: 'You are not checked in right now. Check in first.' });
    const wait = secondsToWait(record, now);
    if (wait > 0) return res.status(429).json({ message: `You just checked in. Please wait ${wait} seconds before checking out.` });

    open.out = now;
    open.outLocation = await labelLocation(presence.location, rules.cfg);
    if (req.body.note) record.note = req.body.note;
    recompute(record);
    await record.save();
    res.json(record);
  } catch (err) {
    res.status(500).json({ message: 'Could not check out' });
  }
});

// My history (optional ?from=YYYY-MM-DD&to=YYYY-MM-DD)
router.get('/my', async (req, res) => {
  const { from, to } = req.query;
  const filter = { user: req.user._id };
  if (from || to) filter.date = { ...(from && { $gte: from }), ...(to && { $lte: to }) };
  const records = await Attendance.find(filter).sort({ date: -1 }).limit(366);
  res.json(records);
});

// ---- Admin ----

// All staff attendance (?date=, ?from=&to=, ?userId=, ?status=)
router.get('/', allow('attendance_view', 'attendance_edit'), async (req, res) => {
  const { date, from, to, userId, status } = req.query;
  const filter = {};
  if (date) filter.date = date;
  else if (from || to) filter.date = { ...(from && { $gte: from }), ...(to && { $lte: to }) };
  // only employees: records an admin account made earlier are not part of attendance
  const staffIds = (await User.find({ role: 'staff', active: true }).select('_id')).map((u) => u._id);
  filter.user = userId ? userId : { $in: staffIds };
  if (status) filter.status = status;

  const records = await Attendance.find(filter)
    .populate('user', 'name email department employeeId shift')
    .sort({ date: -1, checkIn: 1 })
    .limit(2000);

  // when each person's duty hours are over on that day, so the screen can show the duty check-out time
  const duties = new Map((await Shift.find().select('workStart hours')).map((s) => [String(s._id), s]));
  const { payHoursPerDay, workStart } = await getSettings();
  const dutyEndOf = (r) => {
    const duty = r.user && r.user.shift ? duties.get(String(r.user.shift)) : null;
    return dutyEnd(r.date, duty?.workStart || workStart, duty?.hours || payHoursPerDay);
  };
  res.json(records.map((r) => ({ ...r.toObject(), dutyEnd: dutyEndOf(r) })));
});

// Owner view (read-only; also open to admins): who is in, late, on leave or not in on one day.
// Deliberately minimal: names, status, times and hours only. No places, notes, emails or pay.
router.get('/owner', async (req, res) => {
  try {
    if (req.user.role !== 'owner' && req.user.role !== 'admin') return res.status(403).json({ message: 'Owner access required' });
    const date = req.query.date || dayKey();
    if (!isRealDate(date)) return res.status(400).json({ message: 'Date must be YYYY-MM-DD' });

    const staff = await User.find({ role: 'staff', active: true }).select('name department').sort({ name: 1 });
    const records = await Attendance.find({ date, user: { $in: staff.map((u) => u._id) } });
    const byUser = new Map(records.map((r) => [String(r.user), r]));

    const people = staff.map((u) => {
      const r = byUser.get(String(u._id));
      return {
        id: String(u._id),
        name: u.name,
        department: u.department || '',
        status: r ? r.status : 'not in',
        half: !!(r && r.halfDay && ['leave', 'absent'].includes(r.status)),
        sessions: r ? listSessions(r).map((s) => ({ in: s.in, out: s.out || null })) : [],
        workedMinutes: r?.workedMinutes || 0,
      };
    });
    const count = (s) => people.filter((p) => p.status === s).length;
    res.json({
      date,
      counts: { total: people.length, present: count('present'), late: count('late'), leave: count('leave'), absent: count('absent'), notIn: count('not in') },
      people,
    });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// ---- Reports ----

const STATUSES = ['present', 'late', 'leave', 'absent'];

class BadFilter extends Error {}

/**
 * Report filters (all optional, all combine):
 *   from, to        date range (YYYY-MM-DD)
 *   userId          one employee
 *   department      exact department name
 *   shift           shift id
 *   company         company name, or "__none__" = staff with no company set
 *   payType         monthly | daily | hourly (only for people allowed to see pay)
 *   salaryMode      cash | bank (how the salary balance is paid)
 *   status          comma list of present,late,leave,absent
 *   place           a saved location name, or "__none__" = check-ins that were not at any saved place
 *   checkout        "auto" = only days with an automatic (16-hour) check-out
 *   includeAbsent   "true" = also list working days with no record at all as absent (active staff, up to yesterday)
 */
const NO_COMPANY = '__none__';
const PAY_TYPES = { monthly: 'Monthly salary', daily: 'Per day', hourly: 'Per hour' };
// pay type is a salary field: only admins and accountants allowed payroll or the salary summary may filter by it
const seesPay = (u) => u?.role === 'admin' || (u?.permissions || []).some((p) => ['payroll_view', 'payroll_edit', 'salary_summary'].includes(p));

// The filters in words, for the Reports page and the top of the Excel file ("Company: TP Group", "Status: Late" ...)
async function describeReportFilters(q) {
  const out = [];
  if (q.userId) { const u = await User.findById(q.userId).select('name'); out.push(`Employee: ${u ? u.name : '?'}`); }
  if (q.company) out.push(`Company: ${q.company === NO_COMPANY ? 'No company set' : q.company}`);
  if (q.department) out.push(`Department: ${q.department}`);
  if (q.shift) { const sh = await Shift.findById(q.shift).select('name'); out.push(`Duty: ${sh ? sh.name : '?'}`); }
  if (q.payType) out.push(`Pay type: ${PAY_TYPES[q.payType]}`);
  if (q.salaryMode) out.push(`Balance paid by: ${q.salaryMode === 'cash' ? 'Cash' : 'Bank'}`);
  if (q.place) out.push(`Place: ${q.place === NO_COMPANY ? 'Not at a saved place' : q.place}`);
  const st = String(q.status || '').split(',').map((x) => x.trim()).filter((x) => STATUSES.includes(x));
  if (st.length) out.push(`Status: ${st.map((x) => (x === 'leave' ? 'On leave' : x[0].toUpperCase() + x.slice(1))).join(', ')}`);
  if (q.checkout === 'auto') out.push('Auto check-out only');
  if (String(q.includeAbsent) === 'true') out.push('Days with no record listed as absent');
  return out;
}

async function loadReportRows(query, viewer) {
  const now = new Date();
  const from = query.from || `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`;
  const to = query.to || dayKey(now);
  if (!isRealDate(from) || !isRealDate(to)) throw new BadFilter('From and to must be dates (YYYY-MM-DD)');
  if (from > to) throw new BadFilter('The From date must not be after the To date');
  const filter = { date: { $gte: from, $lte: to } };

  const isId = (v) => mongoose.isValidObjectId(String(v));
  if (query.userId && !isId(query.userId)) throw new BadFilter('Invalid staff member');
  if (query.shift && !isId(query.shift)) throw new BadFilter('Invalid duty');
  if (query.company && (typeof query.company !== 'string' || query.company.length > 60)) throw new BadFilter('Invalid company');
  if (query.payType && !PAY_TYPES[query.payType]) throw new BadFilter('Pay type must be monthly, daily or hourly');
  if (query.payType && !seesPay(viewer)) throw new BadFilter('You do not have permission to filter by pay type');
  if (query.salaryMode && !['cash', 'bank'].includes(query.salaryMode)) throw new BadFilter('Paid by must be cash or bank');

  // who: employee / company / department / shift / pay type / cash-or-bank narrow down the list of people
  let userIds = null;
  if (query.userId) userIds = [String(query.userId)];
  if (query.department || query.shift || query.company || query.payType || query.salaryMode) {
    const who = { role: 'staff' };
    if (query.department) who.department = String(query.department);
    if (query.shift) who.shift = query.shift;
    if (query.company === NO_COMPANY) who.company = { $in: ['', null] };
    else if (query.company) who.company = query.company;
    if (query.payType === 'monthly') who.payType = { $in: ['monthly', null] }; // staff set up before pay types existed are monthly
    else if (query.payType) who.payType = query.payType;
    if (query.salaryMode === 'cash') who.salaryMode = 'cash';
    else if (query.salaryMode === 'bank') who.salaryMode = { $ne: 'cash' }; // bank is the default
    const ids = (await User.find({ ...who, active: true }).select('_id')).map((u) => String(u._id));
    userIds = userIds ? userIds.filter((id) => ids.includes(id)) : ids;
  }
  if (!userIds) userIds = (await User.find({ role: 'staff', active: true }).select('_id')).map((u) => String(u._id)); // employees only
  filter.user = { $in: userIds };

  const statuses = String(query.status || '').split(',').map((x) => x.trim()).filter((x) => STATUSES.includes(x));
  if (statuses.length) filter.status = { $in: statuses };

  let records = await Attendance.find(filter).populate('user', 'name email department employeeId');

  // working days where someone has no record at all count as absent
  if (String(query.includeAbsent) === 'true' && (!statuses.length || statuses.includes('absent'))) {
    const cfg = payrollCfg(await getSettings());
    const staffFilter = { role: 'staff', active: true };
    if (userIds) staffFilter._id = { $in: userIds };
    const staff = await User.find(staffFilter);
    const today = dayKey(now);
    const days = workingDaysIn(from, to, cfg).filter((d) => d < today); // today may still be checked in
    // a day counts as "has a record" whatever its status, so look at all records, not just the filtered ones
    const base = { date: { $gte: from, $lte: to } };
    if (userIds) base.user = { $in: userIds };
    const existing = statuses.length ? await Attendance.find(base).select('user date') : records;
    const have = new Set(existing.map((r) => `${String(r.user?._id || r.user)}|${r.date}`));
    for (const u of staff) {
      for (const d of days) {
        if (u.joinDate && d < u.joinDate) continue;
        if (have.has(`${String(u._id)}|${d}`)) continue;
        records.push({ date: d, user: u, status: 'absent', sessions: [], workedMinutes: 0, note: 'No record (absent)' });
      }
    }
  }

  // monthly offs: label the off days and the unused (pending) days; an off day with no record is not an absence
  const offs = await offLabels(userIds, from, to);
  if (offs.size) {
    for (const r of records) {
      const label = offs.get(`${String(r.user?._id || r.user)}|${r.date}`);
      if (!label) continue;
      r.offLabel = label;
      if (r.note === 'No record (absent)' && label === 'Off') { r.status = 'off'; r.note = 'Monthly off'; }
    }
    if (statuses.length) records = records.filter((r) => statuses.includes(r.status));
  }

  if (query.checkout === 'auto') records = records.filter(hasAutoCheckout);

  if (query.place) {
    records = records.filter((r) => {
      const names = detailSessions(r).flatMap((x) => [x.inLocation?.siteName, x.out ? x.outLocation?.siteName : undefined]).filter(Boolean);
      return query.place === '__none__' ? !!r.checkIn && names.length === 0 : names.includes(String(query.place));
    });
  }

  records.sort((a, b) => a.date.localeCompare(b.date) || (a.user?.name || '').localeCompare(b.user?.name || ''));
  return { from, to, records, filters: await describeReportFilters(query) };
}

const csvCell = (v) => {
  let s = v === undefined || v === null ? '' : String(v);
  // stop spreadsheet formula injection from user-entered text
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// "08:00-12:00; 13:00-17:30" (a session still open shows "13:00-")
const sessionsText = (r, h12 = false) => listSessions(r).map((s) => `${timeStr(s.in, h12)}-${timeStr(s.out, h12)}${!s.out ? '' : s.outMethod === 'auto' ? ' (auto)' : s.outMethod === 'admin' ? ' (manual, admin)' : ' (manual)'}`).join('; ');

// Check in = first check-in of the day, Check out = last check-out, Hours = total over all sessions
// Where each session started/ended: "In: Head office (35 m) / Out: Head office (12 m); In: ..."
const placesText = (r) =>
  detailSessions(r)
    .map((s) => `In: ${placeText(s.inLocation, s.inMethod)}${s.out ? ` / Out: ${placeText(s.outLocation, s.inMethod)}` : ''}`)
    .join('; ');

const COLUMNS = ['Date', 'Employee ID', 'Name', 'Department', 'Check in', 'Check out', 'Hours', 'All sessions', 'Places', 'Status', 'Leave type', 'Method', 'Note'];
const toRow = (r, h12 = false) => [
  r.date,
  r.user?.employeeId || '',
  r.user?.name || '',
  r.user?.department || '',
  timeStr(r.checkIn, h12),
  timeStr(r.checkOut, h12),
  hoursStr(r.workedMinutes),
  sessionsText(r, h12),
  placesText(r),
  r.status + (hasAutoCheckout(r) ? ' (auto check-out)' : '') + (r.offLabel && r.status !== 'off' ? ` (${r.offLabel})` : '') + (r.halfDay && ['leave', 'absent'].includes(r.status) ? ' (half day)' : '') + (r.otStatus ? ` (OT ${r.otStatus})` : '') +
    (r.extraType === 'double' ? ' (double duty)' : r.extraType === 'hourly' ? ` (overtime ${r.extraHours} h)` : ''),
  r.status === 'leave' ? (r.leaveType === 'unpaid' ? 'Unpaid' : 'Paid') + (r.leaveType && r.leaveType !== 'unpaid' ? ` (${r.leaveType})` : '') : '',
  r.checkIn ? r.inMethod : '',
  r.note || '',
];

router.get('/export.csv', allow('reports'), async (req, res) => {
  try {
    const { from, to, records, filters } = await loadReportRows(req.query, req.user);
    const lines = [COLUMNS, ...records.map((r) => toRow(r, wants12h(req)))].map((row) => row.map(csvCell).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="attendance_${from}_to_${to}${filters.length ? '_filtered' : ''}.csv"`);
    // BOM so Excel opens UTF-8 (Arabic names etc.) correctly
    res.send('﻿' + lines.join('\r\n'));
  } catch (err) {
    if (err instanceof BadFilter) return res.status(400).json({ message: err.message });
    res.status(500).json({ message: 'Could not build report' });
  }
});

// The same rows as the downloads, as JSON, so the Reports page can preview what the filters match
router.get('/report', allow('reports'), async (req, res) => {
  try {
    const { from, to, records, filters } = await loadReportRows(req.query, req.user);
    const LIMIT = 500;
    const counts = { present: 0, late: 0, leave: 0, absent: 0 };
    let minutes = 0;
    for (const r of records) {
      if (counts[r.status] !== undefined) counts[r.status] += 1;
      minutes += r.workedMinutes || 0;
    }
    res.json({ from, to, filters, total: records.length, counts, hours: Number((minutes / 60).toFixed(2)), columns: COLUMNS, rows: records.slice(0, LIMIT).map((r) => toRow(r, wants12h(req))), limit: LIMIT });
  } catch (err) {
    if (err instanceof BadFilter) return res.status(400).json({ message: err.message });
    res.status(500).json({ message: 'Could not build report' });
  }
});

router.get('/export.xlsx', allow('reports'), async (req, res) => {
  try {
    const { from, to, records, filters } = await loadReportRows(req.query, req.user);
    const wb = new ExcelJS.Workbook();

    // with filters on, a yellow line above the table says what the file covers
    const filterLine = (ws, cols) => {
      if (!filters.length) return 0;
      ws.addRow([`${from} to ${to}  ·  Filtered: ${filters.join('  ·  ')}`]);
      ws.mergeCells(1, 1, 1, cols);
      const c = ws.getCell(1, 1);
      c.font = { bold: true, color: { argb: 'FF92400E' } };
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
      c.alignment = { vertical: 'middle', wrapText: true };
      ws.getRow(1).height = 30;
      return 1;
    };

    const sheet = wb.addWorksheet('Attendance');
    const top = filterLine(sheet, COLUMNS.length);
    sheet.addRow(COLUMNS);
    records.forEach((r) => sheet.addRow(toRow(r, wants12h(req))));
    sheet.getRow(top + 1).font = { bold: true };
    sheet.getRow(top + 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE9EEFF' } };
    sheet.views = [{ state: 'frozen', ySplit: top + 1 }];
    [12, 12, 22, 16, 10, 10, 8, 34, 48, 10, 14, 8, 30].forEach((w, i) => (sheet.getColumn(i + 1).width = w));

    // Per-employee summary
    const by = new Map();
    for (const r of records) {
      const key = String(r.user?._id);
      if (!by.has(key)) by.set(key, { user: r.user, present: 0, late: 0, leave: 0, absent: 0, auto: 0, minutes: 0 });
      const s = by.get(key);
      if (s[r.status] !== undefined) s[r.status] += 1;
      if (hasAutoCheckout(r)) s.auto += 1;
      s.minutes += r.workedMinutes || 0;
    }
    const sum = wb.addWorksheet('Summary');
    const sTop = filterLine(sum, 9);
    sum.addRow(['Employee ID', 'Name', 'Department', 'Present', 'Late', 'Leave', 'Absent', 'Total hours', 'Auto check-outs']);
    [...by.values()]
      .sort((a, b) => (a.user?.name || '').localeCompare(b.user?.name || ''))
      .forEach((s) =>
        sum.addRow([
          s.user?.employeeId || '',
          s.user?.name || '',
          s.user?.department || '',
          s.present,
          s.late,
          s.leave,
          s.absent,
          Number((s.minutes / 60).toFixed(2)),
          s.auto,
        ])
      );
    sum.getRow(sTop + 1).font = { bold: true };
    sum.getRow(sTop + 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE9EEFF' } };
    [12, 22, 16, 9, 9, 9, 9, 12, 16].forEach((w, i) => (sum.getColumn(i + 1).width = w));

    // One row per check-in/out session with exactly where it happened
    const loc = wb.addWorksheet('Check-in locations');
    loc.addRow([
      'Date', 'Employee ID', 'Name', 'Session', 'Check in', 'Check-in place', 'Distance (m)', 'Latitude', 'Longitude', 'GPS accuracy (m)', 'Map',
      'Check out', 'Check-out place', 'Distance (m)', 'Latitude', 'Longitude', 'GPS accuracy (m)', 'Map',
    ]);
    const cell = (v) => (v === undefined || v === null ? '' : v);
    const link = (l) => (mapUrl(l) ? { text: 'Open map', hyperlink: mapUrl(l) } : '');
    for (const r of records) {
      detailSessions(r).forEach((s, i) => {
        const a = s.inLocation;
        const b = s.out ? s.outLocation : undefined;
        loc.addRow([
          r.date, r.user?.employeeId || '', r.user?.name || '', i + 1,
          timeStr(s.in, wants12h(req)), placeText(a, s.inMethod), cell(a?.distanceM), cell(a?.lat), cell(a?.lng), cell(a?.accuracy), link(a),
          timeStr(s.out, wants12h(req)), s.out ? placeText(b, s.inMethod) : '', cell(b?.distanceM), cell(b?.lat), cell(b?.lng), cell(b?.accuracy), link(b),
        ]);
      });
    }
    loc.getRow(1).font = { bold: true };
    loc.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE9EEFF' } };
    loc.views = [{ state: 'frozen', ySplit: 1 }];
    [12, 12, 22, 8, 10, 30, 12, 11, 11, 15, 12, 10, 30, 12, 11, 11, 15, 12].forEach((w, i) => (loc.getColumn(i + 1).width = w));
    [11, 18].forEach((c) => loc.getColumn(c).eachCell((c2, n) => { if (n > 1 && c2.value && c2.value.hyperlink) c2.font = { color: { argb: 'FF1F3FB8' }, underline: true }; }));

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="attendance_${from}_to_${to}${filters.length ? '_filtered' : ''}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    if (!res.headersSent) {
      if (err instanceof BadFilter) return res.status(400).json({ message: err.message });
      res.status(500).json({ message: 'Could not build report' });
    }
  }
});

// Admin manually creates/corrects a record (e.g. mark leave, or fix a day's check-in/out times).
// To correct times send `sessions: [{ in, out }, ...]` (replaces all of the day's sessions).
// The older `checkIn` / `checkOut` fields still work: they change the first check-in / last check-out.
router.put('/manual', allow('attendance_edit'), async (req, res) => {
  try {
    const { userId, date, checkIn, checkOut, sessions, status, note, leaveType, halfDay } = req.body;
    if (!userId || !date) return res.status(400).json({ message: 'userId and date are required' });
    if (!isRealDate(date)) return res.status(400).json({ message: 'Choose a valid date (YYYY-MM-DD)' });
    if (!mongoose.isValidObjectId(userId) || !(await User.exists({ _id: userId, role: 'staff' }))) {
      return res.status(404).json({ message: 'Staff member not found' });
    }

    const record = normalize((await Attendance.findOne({ user: userId, date })) || new Attendance({ user: userId, date }));

    if (sessions !== undefined) {
      if (!Array.isArray(sessions) || sessions.length > MAX_SESSIONS_PER_DAY) {
        return res.status(400).json({ message: `Sessions must be a list of at most ${MAX_SESSIONS_PER_DAY}` });
      }
      const before = new Map(record.sessions.map((x) => [new Date(x.in).getTime(), x]));
      const built = [];
      for (const s of sessions) {
        const inAt = new Date(s?.in);
        const outAt = s?.out ? new Date(s.out) : undefined;
        if (Number.isNaN(inAt.getTime()) || (outAt && Number.isNaN(outAt.getTime()))) {
          return res.status(400).json({ message: 'Each session needs a valid check-in time (and a valid check-out time if given)' });
        }
        if (outAt && outAt < inAt) return res.status(400).json({ message: 'A check-out cannot be before its check-in' });
        // a session whose check-in time is unchanged keeps where it happened; anything typed in by the admin is marked as such
        const prev = before.get(inAt.getTime());
        const sameOut = prev && prev.out && outAt && new Date(prev.out).getTime() === outAt.getTime();
        built.push({
          in: inAt,
          out: outAt,
          inMethod: prev ? prev.inMethod : 'admin',
          inLocation: prev ? plain(prev.inLocation) : undefined,
          outLocation: sameOut ? plain(prev.outLocation) : undefined,
          // a check-out time typed in by an admin is marked as such; an unchanged one keeps how it was made
          outMethod: sameOut ? prev.outMethod : outAt ? 'admin' : undefined,
        });
      }
      built.sort((a, b) => a.in - b.in);
      for (let i = 0; i < built.length; i++) {
        const next = built[i + 1];
        if (next && (!built[i].out || built[i].out > next.in)) {
          return res.status(400).json({ message: 'Sessions cannot overlap, and only the last one can be left open' });
        }
      }
      record.sessions = built;
    } else if (checkIn !== undefined || checkOut !== undefined) {
      if (checkIn !== undefined) {
        if (!checkIn) record.sessions = [];
        else if (!record.sessions.length) record.sessions.push({ in: new Date(checkIn), inMethod: 'admin' });
        else record.sessions[0].in = new Date(checkIn);
      }
      if (checkOut !== undefined && record.sessions.length) {
        record.sessions[record.sessions.length - 1].out = checkOut ? new Date(checkOut) : undefined;
      }
    }

    // a mark the admin changes replaces the "under 1 hour" one
    if (status && status !== record.status) record.shortFrom = '';
    if (status) record.status = status;
    // a day the system filled in for an auto-attendance person: marking it leave / absent removes the automatic hours
    if (record.auto && sessions === undefined && checkIn === undefined && checkOut === undefined && ['leave', 'absent'].includes(record.status) && record.sessions.every((x) => x.inMethod === 'auto')) {
      record.sessions = [];
      record.auto = false;
    }
    if (leaveType && ['annual', 'sick', 'unpaid', 'other'].includes(leaveType)) record.leaveType = leaveType;
    if (halfDay !== undefined) {
      if (halfDay && !(await getSettings()).halfDayEnabled) return res.status(400).json({ message: 'Half days are switched off in Settings' });
      record.halfDay = !!halfDay;
    }
    // a half day only makes sense for leave or absence
    if (record.halfDay && !['leave', 'absent'].includes(record.status)) record.halfDay = false;
    if (note !== undefined) record.note = note;
    recompute(record);
    await record.save();
    res.json(record);
  } catch (err) {
    res.status(400).json({ message: 'Could not save record' });
  }
});

// ---- Working hours of every staff member for a period (who worked how many hours) ----
// the pay period that matches these dates exactly, otherwise a custom range
function periodFor(from, to, cfg) {
  const { monthPeriod, currentKey } = require('../utils/period');
  const p = monthPeriod(currentKey(to, cfg.payrollStartDay), cfg.payrollStartDay);
  return p.from === from && p.to === to ? p : { key: `${from}..${to}`, from, to, custom: true };
}


async function buildHours(query) {
  const from = String(query.from || '');
  const to = String(query.to || '');
  if (!isRealDate(from) || !isRealDate(to)) throw new BadFilter('From and to must be dates (YYYY-MM-DD)');
  if (from > to) throw new BadFilter('The From date must not be after the To date');
  if (datesBetween(from, to).length > 366) throw new BadFilter('Choose at most one year');

  const cfg = await getSettings();
  const workingDays = workingDaysIn(from, to, payrollCfg(cfg));
  const today = dayKey();

  const staff = await User.find({ role: 'staff', active: true }).populate('shift', 'hours').select('name employeeId department shift joinDate').sort({ name: 1 });
  const records = await Attendance.find({ date: { $gte: from, $lte: to }, user: { $in: staff.map((u) => u._id) } });
  const byUser = new Map();
  for (const r of records) {
    const k = String(r.user);
    if (!byUser.has(k)) byUser.set(k, []);
    byUser.get(k).push(r);
  }

  const rows = staff.map((u) => {
    const recs = (byUser.get(String(u._id)) || []).sort((a, b) => a.date.localeCompare(b.date));
    const days = [];
    let total = 0;
    let withHours = 0;
    let longest = 0;
    let late = 0;
    let open = 0;
    for (const r of recs) {
      normalize(r);
      const sess = listSessions(r);
      if (!sess.length) continue; // a leave / absence mark without any check-in
      const minutes = r.workedMinutes || 0;
      const last = sess[sess.length - 1];
      const isOpen = !last.out;
      days.push({
        date: r.date, minutes, in: sess[0].in, out: isOpen ? null : last.out, sessions: sess.length,
        status: r.status, open: isOpen, auto: sess.some((x) => x.outMethod === 'auto'),
      });
      total += minutes;
      if (minutes > 0) withHours += 1;
      if (minutes > longest) longest = minutes;
      if (r.status === 'late') late += 1;
      if (isOpen) open += 1;
    }
    // hours they should have worked: working days so far x their duty hours (only when they have a duty)
    const perDay = u.shift ? Math.round(u.shift.hours * 60) : null;
    const due = workingDays.filter((d) => d <= today && (!u.joinDate || d >= u.joinDate)).length;
    const expected = perDay === null ? null : perDay * due;
    return {
      userId: String(u._id), name: u.name, employeeId: u.employeeId || '', department: u.department || '',
      daysPresent: days.length, totalMinutes: total, avgMinutes: withHours ? Math.round(total / withHours) : 0,
      longestMinutes: longest, lateDays: late, openDays: open,
      expectedMinutes: expected, diffMinutes: expected === null ? null : total - expected,
      days,
    };
  });

  const totalMinutes = rows.reduce((t, r) => t + r.totalMinutes, 0);
  return {
    from, to, workingDays: workingDays.length, rows,
    totals: { staff: rows.length, totalMinutes, avgMinutesPerStaff: rows.length ? Math.round(totalMinutes / rows.length) : 0, openDays: rows.reduce((t, r) => t + r.openDays, 0) },
  };
}

router.get('/hours', allow('reports', 'attendance_view', 'attendance_edit'), async (req, res) => {
  try {
    res.json(await buildHours(req.query));
  } catch (err) {
    if (err instanceof BadFilter) return res.status(400).json({ message: err.message });
    res.status(500).json({ message: 'Could not work out the hours' });
  }
});

router.get('/hours.xlsx', allow('reports', 'attendance_view', 'attendance_edit'), async (req, res) => {
  try {
    const d = await buildHours(req.query);
    const h = (m) => Math.round((m / 60) * 100) / 100;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Hours per person', { views: [{ state: 'frozen', ySplit: 3 }] });
    ws.mergeCells('A1:K1');
    ws.getCell('A1').value = `Working hours  ·  ${d.from} to ${d.to}  ·  ${d.workingDays} working days`;
    ws.getCell('A1').font = { bold: true, size: 14 };
    const heads = ['Employee ID', 'Name', 'Department', 'Days present', 'Total hours', 'Average hours / day', 'Longest day (h)', 'Expected hours', 'Over / under (h)', 'Late days', 'Days without check-out'];
    ws.getRow(3).values = heads;
    ws.getRow(3).eachCell((c) => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F2937' } }; c.alignment = { wrapText: true, vertical: 'middle' }; });
    [13, 24, 16, 12, 12, 14, 14, 14, 14, 10, 14].forEach((w, i) => (ws.getColumn(i + 1).width = w));
    d.rows.forEach((r) => ws.addRow([r.employeeId, r.name, r.department, r.daysPresent, h(r.totalMinutes), h(r.avgMinutes), h(r.longestMinutes), r.expectedMinutes === null ? '' : h(r.expectedMinutes), r.diffMinutes === null ? '' : h(r.diffMinutes), r.lateDays, r.openDays]));
    const last = d.rows.length + 3;
    const tot = ws.addRow(['', 'TOTAL', '', { formula: `SUM(D4:D${last})`, result: d.rows.reduce((t, r) => t + r.daysPresent, 0) }, { formula: `SUM(E4:E${last})`, result: h(d.totals.totalMinutes) }, '', '', '', '', { formula: `SUM(J4:J${last})`, result: d.rows.reduce((t, r) => t + r.lateDays, 0) }, { formula: `SUM(K4:K${last})`, result: d.totals.openDays }]);
    tot.font = { bold: true };
    for (let i = 4; i <= last + 1; i++) [5, 6, 7, 8, 9].forEach((c) => (ws.getRow(i).getCell(c).numFmt = '0.00'));

    const dd = wb.addWorksheet('Day by day', { views: [{ state: 'frozen', ySplit: 1 }] });
    dd.addRow(['Date', 'Employee ID', 'Name', 'Check in', 'Check out', 'Hours', 'Status', 'Note']);
    dd.getRow(1).eachCell((c) => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F2937' } }; });
    [12, 13, 24, 11, 11, 9, 10, 30].forEach((w, i) => (dd.getColumn(i + 1).width = w));
    const h12 = String(req.query.timeFormat || '') === '12';
    d.rows.forEach((r) => r.days.forEach((x) => dd.addRow([
      x.date, r.employeeId, r.name, timeStr(x.in ? new Date(x.in) : null, h12), x.out ? timeStr(new Date(x.out), h12) : '', h(x.minutes), x.status,
      x.open ? 'No check-out yet' : x.auto ? 'Check-out closed automatically' : '',
    ])));
    for (let i = 2; i <= dd.rowCount; i++) dd.getRow(i).getCell(6).numFmt = '0.00';
    dd.autoFilter = { from: 'A1', to: 'H1' };

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="working_hours_${d.from}_to_${d.to}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    if (err instanceof BadFilter) return res.status(400).json({ message: err.message });
    res.status(500).json({ message: 'Could not build the hours file' });
  }
});

// Admin decides about attendance on a weekend / holiday:
//   accepted = paid as overtime at a % of the day's pay (default 100), rejected = not paid, pending = decide later.
router.post('/ot', allow('attendance_edit'), async (req, res) => {
  try {
    const { userId, date, decision } = req.body || {};
    if (!userId || !isRealDate(date)) return res.status(400).json({ message: 'userId and a valid date are required' });
    if (!['accepted', 'rejected', 'pending'].includes(decision)) return res.status(400).json({ message: 'Decision must be accepted, rejected or pending' });
    const cfg = payrollCfg(await getSettings());
    if (!isOffDay(date, userCfg(cfg, await User.findById(userId)))) return res.status(400).json({ message: 'That day is a normal working day, there is nothing to accept as OT' });
    const record = await Attendance.findOne({ user: userId, date });
    if (!record || !(record.checkIn || (record.sessions && record.sessions.length))) return res.status(404).json({ message: 'There is no attendance on that day' });
    if (['leave', 'absent'].includes(record.status)) return res.status(400).json({ message: 'That day is marked as leave / absence' });
    record.otStatus = decision === 'pending' ? '' : decision;
    // accepted at this % of the day's pay (default 100)
    let percent = 100;
    if (decision === 'accepted' && req.body.percent !== undefined && req.body.percent !== '') {
      percent = Number(req.body.percent);
      if (!Number.isFinite(percent) || percent < 1 || percent > 100) return res.status(400).json({ message: 'Percentage must be between 1 and 100' });
      percent = Math.round(percent * 100) / 100;
    }
    record.otPercent = percent;
    await record.save();
    res.json({ otStatus: record.otStatus, otPercent: record.otPercent });
  } catch (err) {
    res.status(400).json({ message: 'Could not save the decision' });
  }
});

// Extra pay on a normal working day: hourly overtime, double duty (2 days' salary), or '' to remove it
// Approve (or take back) the automatic check-outs of a period, for one person or everyone
router.post('/auto-approve', allow('attendance_edit'), async (req, res) => {
  try {
    const { from, to, userId, approved } = req.body || {};
    if (!isRealDate(from) || !isRealDate(to)) return res.status(400).json({ message: 'from and to dates are required' });
    await Attendance.updateMany(
      { date: { $gte: from, $lte: to }, 'sessions.outMethod': 'auto', ...(userId ? { user: userId } : {}) },
      { autoApproved: !!approved }
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ message: 'Could not save the approval' });
  }
});

// a chosen day off for staff with a number of offs per month
router.post('/off-day', allow('attendance_edit'), async (req, res) => {
  try {
    const { userId, date, on, from, to } = req.body || {};
    if (![date, from, to].every(isRealDate)) return res.status(400).json({ message: 'Valid dates are required' });
    const person = await User.findById(userId);
    if (!person || person.offType !== 'monthly') return res.status(400).json({ message: 'This person does not have monthly offs' });
    const dates = new Set(person.offDates || []);
    if (on) dates.add(date);
    else dates.delete(date);
    if (on && [...dates].filter((d) => d >= from && d <= to).length > person.monthlyOffs) {
      return res.status(400).json({ message: `Only ${person.monthlyOffs} day(s) off in this pay period` });
    }
    await User.updateOne({ _id: userId }, { offDates: [...dates].sort() });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ message: 'Could not save the day off' });
  }
});

// Automatic monthly offs of one person for the dates on screen: used, left and pending days
router.get('/offs', allow('attendance_view', 'attendance_edit', 'payroll_view'), async (req, res) => {
  try {
    const { userId, from, to } = req.query;
    if (!mongoose.isValidObjectId(String(userId)) || !isRealDate(String(from)) || !isRealDate(String(to))) {
      return res.status(400).json({ message: 'userId, from and to are required' });
    }
    const cfg = await getSettings();
    const person = await User.findById(userId);
    res.json(person ? offsJson(await offsForPeriod(person, periodFor(String(from), String(to), cfg), cfg)) : null);
  } catch (err) {
    res.status(400).json({ message: 'Could not work out the offs' });
  }
});

// The admin decides about an unused off the person worked: 'ot', 'carry', 'none', or '' = pending again
router.post('/off-decision', allow('attendance_edit'), async (req, res) => {
  try {
    const { userId, date, decision } = req.body || {};
    if (!mongoose.isValidObjectId(String(userId)) || !isRealDate(date)) return res.status(400).json({ message: 'userId and a valid date are required' });
    if (!['', 'ot', 'carry', 'none'].includes(decision)) return res.status(400).json({ message: 'Choose OT, carry forward or no pay' });
    const cfg = await getSettings();
    const person = await User.findById(userId);
    const { monthPeriod, currentKey } = require('../utils/period');
    const offs = person && await offsForPeriod(person, monthPeriod(currentKey(date, cfg.payrollStartDay), cfg.payrollStartDay), cfg);
    const pending = offs?.pending.get(date);
    if (!pending) return res.status(400).json({ message: 'That day is not a pending off (they are picked after the pay period ends)' });
    const record = await Attendance.findOne({ user: userId, date });
    record.offDecision = decision;
    record.offUnits = pending.units;
    record.otStatus = ''; // an older "Accept as OT" on this day is replaced by this decision
    await record.save();
    res.json({ offDecision: record.offDecision });
  } catch (err) {
    res.status(400).json({ message: 'Could not save the decision' });
  }
});

// remove a leave / absence mark
router.post('/manual/clear', allow('attendance_edit'), async (req, res) => {
  try {
    const { userId, date } = req.body;
    if (!userId || !isRealDate(date)) return res.status(400).json({ message: 'userId and a valid date are required' });
    const found = await Attendance.findOne({ user: userId, date });
    if (!found) return res.status(404).json({ message: 'Nothing to clear: there is no record for that day' });
    const record = normalize(found);
    if (!['leave', 'absent'].includes(record.status)) return res.status(400).json({ message: 'No leave or absence is marked on that day' });

    if (!record.sessions.length) {
      await record.deleteOne();
      return res.json({ cleared: true, removed: true });
    }
    const person = await User.findById(userId);
    const rules = await resolveRules(person);
    record.status = isLate(record.sessions[0].in, rules) ? 'late' : 'present';
    record.halfDay = false;
    recompute(record);
    await record.save();
    res.json({ cleared: true, removed: false, status: record.status });
  } catch (err) {
    res.status(400).json({ message: 'Could not clear the mark' });
  }
});

router.post('/extra', allow('attendance_edit'), async (req, res) => {
  try {
    const { userId, date, type } = req.body || {};
    if (!userId || !isRealDate(date)) return res.status(400).json({ message: 'userId and a valid date are required' });
    if (!['', 'hourly', 'double'].includes(type)) return res.status(400).json({ message: 'Type must be hourly, double or empty' });
    if (type && isOffDay(date, userCfg(payrollCfg(await getSettings()), await User.findById(userId)))) return res.status(400).json({ message: 'This is a weekend / holiday: use Accept as OT' });
    const record = await Attendance.findOne({ user: userId, date });
    if (!record || !(record.checkIn || (record.sessions && record.sessions.length))) return res.status(404).json({ message: 'There is no attendance on that day' });
    if (type && ['leave', 'absent'].includes(record.status)) return res.status(400).json({ message: 'That day is marked as leave / absence' });
    if (type === 'double' && (await User.findById(userId))?.payType === 'hourly') {
      return res.status(400).json({ message: 'This person is paid by the hour: use hourly overtime (the OT pay rate is set in Settings)' });
    }
    // an admin may mark double duty on any worked day, even with a single check-in
    let hours = 0;
    if (type === 'hourly') {
      hours = Number(req.body.hours);
      if (!(hours > 0 && hours <= 16)) return res.status(400).json({ message: 'Hours must be more than 0 and at most 16' });
    }
    record.extraType = type || 'none'; // removed by the admin: not applied automatically again
    record.extraHours = Math.round(hours * 100) / 100;
    await record.save();
    res.json({ extraType: record.extraType, extraHours: record.extraHours });
  } catch (err) {
    res.status(400).json({ message: 'Could not save the extra pay' });
  }
});

module.exports = router;
