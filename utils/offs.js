// Each person's own days off. offType '' = company setting, 'weekly' = one fixed weekday,
// 'monthly' = a number of dates per pay period, chosen by the admin (offDates).
function userCfg(cfg, u) {
  if (u?.offType === 'weekly') {
    const days = u.weeklyOffs?.length ? [...u.weeklyOffs] : [u.weeklyOff];
    return { ...cfg, weekend: days, weekendDays: days };
  }
  if (u?.offType !== 'monthly') return cfg;
  const all = [...(cfg.holidays || []), ...(u.offDates || [])];
  return { ...cfg, weekend: [], weekendDays: [], holidays: cfg.holidays instanceof Set ? new Set(all) : all };
}

module.exports = { userCfg };
