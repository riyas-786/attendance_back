const { toMin, isFromYesterday } = require('./duty');

// Is a check-in at `now` late for this person's duty time? `rules` comes from resolveRules().
function isLate(now, rules) {
  if (rules.overnight) {
    // e.g. 19:00 for 15 hours: arriving after midnight (before the duty ends) is late for the shift that started yesterday
    const mins = now.getHours() * 60 + now.getMinutes();
    if (isFromYesterday(mins, rules.workStart, rules.dutyHours)) return true;
    const start = toMin(rules.workStart);
    return mins > start + rules.graceMinutes;
  }
  const [h, m] = rules.workStart.split(':').map(Number);
  const limit = new Date(now);
  limit.setHours(h, m + rules.graceMinutes, 0, 0);
  return now > limit;
}

module.exports = { isLate };
