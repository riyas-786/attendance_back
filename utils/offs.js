// Each person's own days off. offType '' = company setting, 'weekly' = one fixed weekday,
// 'monthly' = a number of dates per pay period, chosen by the admin (offDates).
function userCfg(cfg, u) {
  if (u?.offType === 'weekly') {
    const days = u.weeklyOffs?.length ? [...u.weeklyOffs] : [u.weeklyOff];
    return { ...cfg, weekend: days, weekendDays: days };
  }
  if (u?.offType !== 'monthly') return cfg;
  // monthly-salary staff: offs are picked from attendance (utils/autoOffs.js), so only company holidays are days off
  if (isAutoOff(u)) return { ...cfg, weekend: [], weekendDays: [] };
  const all = [...(cfg.holidays || []), ...(u.offDates || [])];
  return { ...cfg, weekend: [], weekendDays: [], holidays: cfg.holidays instanceof Set ? new Set(all) : all };
}

const isAutoOff = (u) => u?.offType === 'monthly' && !['daily', 'hourly'].includes(u.payType);

module.exports = { userCfg, isAutoOff };
