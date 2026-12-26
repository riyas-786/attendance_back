// Extra duty is applied automatically on working days. The first duty of the day is the normal one;
// time worked later in the OTHER duty (night after morning, or morning after night) is extra:
// under 1 hour: ignored; 1 hour or more: overtime hours; 8 hours or more: double duty.
// extraType: '' | 'double' | 'hourly' | 'none' (admin removed it). extraAuto: the hourly value was set here.
const { userCfg } = require('./offs');
const { dutyName } = require('./duty');
const { payrollCfg, isOffDay } = require('./payroll');

function applyAutoDouble(record, user, rules) {
  if (record.extraType === 'none' || (['hourly', 'double'].includes(record.extraType) && !record.extraAuto)) return record; // admin's decision stays
  const sessions = record.sessions || [];
  let minutes = 0;
  if (sessions.length) {
    const first = dutyName(sessions[0].in);
    for (const s of sessions) {
      // a forgotten check-out closed by the system has a guessed time: never paid as extra
      if (s.out && s.outMethod !== 'auto' && dutyName(s.in) !== first) minutes += (new Date(s.out) - new Date(s.in)) / 60000;
    }
  }
  const eligible = user.payType !== 'hourly' // paid by the hour: every hour is already paid
    && !isOffDay(record.date, userCfg(payrollCfg(rules.cfg), user)) // weekends / holidays stay "Accept as OT"
    && ['present', 'late'].includes(record.status);
  const type = !eligible || minutes < 60 ? '' : minutes >= 480 ? 'double' : 'hourly';
  record.extraType = type;
  record.extraHours = type === 'hourly' ? Math.round((minutes / 60) * 100) / 100 : 0;
  record.extraAuto = type !== '';
  return record;
}

module.exports = { applyAutoDouble };
