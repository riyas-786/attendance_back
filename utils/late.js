// Is a check-in at `now` late for this person's duty time? `rules` comes from resolveRules().
function isLate(now, rules) {
  if (rules.overnight) {
    // e.g. 21:00 to 07:00: arriving after midnight (before the shift ends) is late for the shift that started yesterday
    const mins = now.getHours() * 60 + now.getMinutes();
    const end = Number(rules.workEnd.slice(0, 2)) * 60 + Number(rules.workEnd.slice(3, 5));
    if (mins < end) return true;
    const start = Number(rules.workStart.slice(0, 2)) * 60 + Number(rules.workStart.slice(3, 5));
    return mins > start + rules.graceMinutes;
  }
  const [h, m] = rules.workStart.split(':').map(Number);
  const limit = new Date(now);
  limit.setHours(h, m + rules.graceMinutes, 0, 0);
  return now > limit;
}

module.exports = { isLate };
