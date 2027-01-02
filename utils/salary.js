// Salary by pay month. user.salaryHistory = [{ from: 'YYYY-MM' | '', baseSalary, payType, monthlyMethod }]
// sorted by `from`; '' = "all earlier months". An entry applies from its pay month until the next one.
// user.baseSalary / payType / monthlyMethod always hold what applies in the CURRENT pay month.
const User = require('../models/User');
const { getSettings } = require('./settings');
const { currentKey } = require('./period');

const values = (x) => ({ baseSalary: Number(x.baseSalary) || 0, payType: x.payType || 'monthly', monthlyMethod: x.monthlyMethod || '' });
const same = (a, b) => JSON.stringify(values(a)) === JSON.stringify(values(b));

// what applies in pay month `key`
function salaryFor(user, key) {
  let found = null;
  for (const h of user.salaryHistory || []) if (h.from <= key) found = h;
  return values(found || user);
}

// the pay month whose salary a period uses (a custom date range: the month it ends in)
const salaryMonthOf = (period, startDay) => (period.custom ? currentKey(period.to, Number(startDay) || 1) : period.key);

// add or replace the salary that applies from pay month `from`
function setSalary(user, from, next) {
  let list = (user.salaryHistory || []).map((h) => ({ from: h.from, ...values(h) }));
  // first change ever: keep what was paid until now for the earlier months
  if (!list.length && Number(user.baseSalary) > 0) list = [{ from: '', ...values(user) }];
  if (!list.length && from) list = [{ from: '', ...values(next) }];
  list = [...list.filter((h) => h.from !== from), { from, ...values(next) }];
  user.salaryHistory = list.sort((a, b) => a.from.localeCompare(b.from));
}

const thisPayMonth = async (now = new Date()) => {
  const pad = (n) => String(n).padStart(2, '0');
  const { payrollStartDay } = await getSettings();
  return currentKey(`${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`, payrollStartDay);
};

// when a future increment's month arrives, copy it onto the person (run regularly by server.js)
async function syncSalaries() {
  const key = await thisPayMonth();
  let changed = 0;
  for (const u of await User.find({ 'salaryHistory.0': { $exists: true } })) {
    const now = salaryFor(u, key);
    if (same(now, u)) continue;
    await User.updateOne({ _id: u._id }, { $set: now });
    changed += 1;
  }
  return changed;
}

module.exports = { salaryFor, salaryMonthOf, setSalary, thisPayMonth, syncSalaries, sameSalary: same };
