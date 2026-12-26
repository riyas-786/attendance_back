// Which duty a check-in belongs to: from 4 PM (until 4 AM) is night duty, otherwise morning duty
const isNight = (hour) => hour >= 16 || hour < 4;
const dutyName = (date) => (isNight(new Date(date).getHours()) ? 'Night' : 'Morning');

module.exports = { isNight, dutyName };
