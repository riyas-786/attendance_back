const express = require('express');
const mongoose = require('mongoose');
const User = require('../models/User');
const Shift = require('../models/Shift');
const Location = require('../models/Location');
const { setSalary, salaryFor, thisPayMonth, sameSalary } = require('../utils/salary');

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const { protect, adminOnly, anyPermission, PERMISSIONS } = require('../middleware/auth');

const router = express.Router();
router.use(protect);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Normalises the optional salary fields; returns { error } for bad input
function salaryFields(body) {
  const out = {};
  if (body.monthlyMethod !== undefined) {
    if (!['', 'fixed', 'days'].includes(body.monthlyMethod)) return { error: 'Monthly pay method must be fixed or days' };
    out.monthlyMethod = body.monthlyMethod;
  }
  if (body.payType !== undefined) {
    if (!['monthly', 'daily', 'hourly'].includes(body.payType)) return { error: 'Pay type must be monthly, daily or hourly' };
    out.payType = body.payType;
  }
  if (body.baseSalary !== undefined && body.baseSalary !== '') {
    const n = Number(body.baseSalary);
    if (!Number.isFinite(n) || n < 0) return { error: 'Salary or rate must be a number of 0 or more' };
    out.baseSalary = n;
  }
  if (['', 'weekly', 'monthly'].includes(body.offType)) {
    out.offType = body.offType;
    out.weeklyOffs = [];
    out.weeklyOff = Math.min(6, Math.max(0, Math.trunc(Number(body.weeklyOff) || 0)));
    out.monthlyOffs = Math.min(15, Math.max(0, Math.trunc(Number(body.monthlyOffs) || 0)));
  }
  if (body.company !== undefined) {
    const c = String(body.company || '').trim();
    if (c.length > 60) return { error: 'Company name can be at most 60 characters' };
    out.company = c;
  }
  if (body.salaryMode !== undefined) {
    if (!['bank', 'cash'].includes(body.salaryMode)) return { error: 'Salary must be paid by bank or cash' };
    out.salaryMode = body.salaryMode;
  }
  if (body.joinDate !== undefined) {
    if (body.joinDate && !DATE_RE.test(body.joinDate)) return { error: 'Join date must be YYYY-MM-DD' };
    out.joinDate = body.joinDate || '';
  }
  return { out };
}

// Validates the optional duty-time / location assignment fields.
async function assignmentFields(body) {
  const out = {};
  if (body.shift !== undefined) {
    if (body.shift === null || body.shift === '') out.shift = null;
    else {
      if (!mongoose.isValidObjectId(body.shift) || !(await Shift.exists({ _id: body.shift }))) return { error: 'Selected shift does not exist' };
      out.shift = body.shift;
    }
  }
  if (body.locations !== undefined) {
    if (!Array.isArray(body.locations) || body.locations.some((id) => !mongoose.isValidObjectId(id))) return { error: 'Invalid locations' };
    const ids = [...new Set(body.locations.map(String))];
    if (ids.length && (await Location.countDocuments({ _id: { $in: ids } })) !== ids.length) return { error: 'One of the selected locations does not exist' };
    out.locations = ids;
  }
  if (body.anyLocation !== undefined) {
    if (typeof body.anyLocation !== 'boolean') return { error: 'anyLocation must be true or false' };
    out.anyLocation = body.anyLocation;
  }
  return { out };
}

// Pay details are hidden from an accountant who was not allowed to see payroll
const PAY_FIELDS = ['baseSalary', 'payType', 'monthlyMethod', 'salaryHistory'];

// WhatsApp number: digits with the country code (a leading + and spaces are ignored), or empty
function phoneField(body) {
  if (body.phone === undefined) return { out: {} };
  const digits = String(body.phone || '').replace(/[\s()+-]/g, '');
  if (digits === '') return { out: { phone: '' } };
  if (!/^\d{7,15}$/.test(digits)) return { error: 'Phone must be the WhatsApp number with the country code, for example 919876543210' };
  return { out: { phone: digits } };
}

// Accountant permissions: a list of keys from PERMISSIONS
function permissionsField(body) {
  if (body.permissions === undefined) return { out: {} };
  if (!Array.isArray(body.permissions) || body.permissions.some((p) => !PERMISSIONS.includes(p))) return { error: 'Unknown permission' };
  const set = new Set(body.permissions);
  // editing needs viewing
  if (set.has('attendance_edit')) set.add('attendance_view');
  if (set.has('payroll_edit')) set.add('payroll_view');
  return { out: { permissions: [...set] } };
}

router.get('/', anyPermission, async (req, res) => {
  const users = await User.find().select('+deviceId').sort({ name: 1 });
  const seesPay = req.user.role === 'admin' || (req.user.permissions || []).some((p) => ['payroll_view', 'payroll_edit', 'salary_summary'].includes(p));
  const month = await thisPayMonth();
  // never send the device id itself, only whether one is registered
  res.json(users.map((u) => {
    const o = { ...u.toObject(), ...salaryFor(u, month) };
    o.hasDevice = !!o.deviceId;
    delete o.deviceId;
    if (!seesPay) PAY_FIELDS.forEach((f) => delete o[f]);
    return o;
  }));
});

router.post('/', adminOnly, async (req, res) => {
  try {
    const { name, email, password, role, department, employeeId } = req.body;
    const sal = salaryFields(req.body);
    if (sal.error) return res.status(400).json({ message: sal.error });
    const asg = await assignmentFields(req.body);
    if (asg.error) return res.status(400).json({ message: asg.error });

    const perm = permissionsField(req.body);
    if (perm.error) return res.status(400).json({ message: perm.error });
    const ph = phoneField(req.body);
    if (ph.error) return res.status(400).json({ message: ph.error });
    const user = await User.create({ name, email, password, role, department, employeeId, ...sal.out, ...asg.out, ...perm.out, ...ph.out, ...(typeof req.body.autoAttendance === 'boolean' ? { autoAttendance: req.body.autoAttendance } : {}) });
    res.status(201).json({ id: user._id, name: user.name, email: user.email, role: user.role });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: 'Email or employee ID already exists' });
    res.status(400).json({ message: err.message });
  }
});

router.put('/:id', adminOnly, async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'Staff member not found' });

    const sal = salaryFields(req.body);
    if (sal.error) return res.status(400).json({ message: sal.error });
    const asg = await assignmentFields(req.body);
    if (asg.error) return res.status(400).json({ message: asg.error });

    if (String(req.user._id) === req.params.id && ((req.body.role !== undefined && req.body.role !== user.role) || req.body.active === false)) {
      return res.status(400).json({ message: 'You cannot change your own role or deactivate yourself' });
    }
    ['name', 'email', 'role', 'department', 'employeeId', 'active'].forEach((f) => {
      if (req.body[f] !== undefined) user[f] = req.body[f];
    });
    const perm = permissionsField(req.body);
    if (perm.error) return res.status(400).json({ message: perm.error });
    const ph = phoneField(req.body);
    if (ph.error) return res.status(400).json({ message: ph.error });
    // a changed salary applies from a pay month (default: this one); earlier months keep the old one
    const { baseSalary, payType, monthlyMethod, ...other } = sal.out;
    const pay = Object.fromEntries(Object.entries({ baseSalary, payType, monthlyMethod }).filter(([, v]) => v !== undefined));
    const now = await thisPayMonth();
    const current = salaryFor(user, now);
    const next = { ...current, ...pay };
    Object.assign(user, other, asg.out, perm.out, ph.out);
    if (!sameSalary(next, current)) {
      const from = req.body.salaryFrom || now;
      if (!MONTH_RE.test(from)) return res.status(400).json({ message: 'Choose the month the new salary applies from' });
      setSalary(user, from, next);
    }
    if (user.salaryHistory.length) Object.assign(user, salaryFor(user, now));
    if (typeof req.body.deviceLock === 'boolean') user.deviceLock = req.body.deviceLock;
    if (typeof req.body.autoAttendance === 'boolean') user.autoAttendance = req.body.autoAttendance;
    if (req.body.password) user.password = req.body.password;
    await user.save();
    res.json({ id: user._id, name: user.name, email: user.email, role: user.role, active: user.active });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: 'Email or employee ID already exists' });
    res.status(400).json({ message: err.message });
  }
});

// Salary history: record what applied from a pay month (from '' = all earlier months), or remove an entry
async function changeHistory(req, res, change) {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'Staff member not found' });
    const error = change(user);
    if (error) return res.status(400).json({ message: error });
    if (user.salaryHistory.length) Object.assign(user, salaryFor(user, await thisPayMonth()));
    await user.save();
    res.json({ salaryHistory: user.salaryHistory, baseSalary: user.baseSalary });
  } catch (err) {
    res.status(400).json({ message: 'Could not save the salary history' });
  }
}

router.post('/:id/salary', adminOnly, (req, res) => changeHistory(req, res, (user) => {
  const from = String(req.body.from || '');
  const amount = Number(req.body.baseSalary);
  if (from && !MONTH_RE.test(from)) return 'Month must be YYYY-MM';
  if (req.body.baseSalary === '' || req.body.baseSalary === null || !Number.isFinite(amount) || amount < 0) return 'Enter the salary amount';
  // an "earlier months" salary alone would replace the salary of every month
  if (!from && !(user.salaryHistory || []).some((h) => h.from)) return 'First save the new salary with the month it started, then the old salary for earlier months';
  // pay type and method: those that applied then
  setSalary(user, from, { ...salaryFor(user, from), baseSalary: amount });
}));

router.delete('/:id/salary/:from', adminOnly, (req, res) => changeHistory(req, res, (user) => {
  const left = user.salaryHistory.filter((h) => h.from !== req.params.from);
  if (left.length === user.salaryHistory.length) return 'There is no salary entry for that month';
  // the last entry left is simply the person's salary
  if (left.length === 1 && left[0].from === '') {
    Object.assign(user, salaryFor({ salaryHistory: left }, ''));
    user.salaryHistory = [];
  } else user.salaryHistory = left;
}));

// Forget the registered phone/browser: the next sign-in registers a new one
router.post('/:id/reset-device', adminOnly, async (req, res) => {
  try {
    const r = await User.updateOne({ _id: req.params.id }, { $unset: { deviceId: 1 } });
    if (!r.matchedCount) return res.status(404).json({ message: 'Staff member not found' });
    res.json({ message: 'Device reset. The next sign-in will register a new phone or browser.' });
  } catch (err) {
    res.status(400).json({ message: 'Could not reset the device' });
  }
});

// Deactivate instead of deleting so attendance history is preserved
router.delete('/:id', adminOnly, async (req, res) => {
  if (String(req.user._id) === req.params.id) {
    return res.status(400).json({ message: 'You cannot deactivate your own account' });
  }
  const user = await User.findByIdAndUpdate(req.params.id, { active: false }, { new: true });
  if (!user) return res.status(404).json({ message: 'Staff member not found' });
  res.json({ message: 'Staff member deactivated' });
});

module.exports = router;
