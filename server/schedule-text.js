import cronstrue from 'cronstrue';

const days = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];

// A deliberately small grammar. Never silently guess a missing time or drop a qualifier.
export function expression(value) {
  const text = value.toLowerCase().trim().replace(/\s+/g, ' ');
  if (text === 'hourly') return '0 * * * *';
  const step = /^every (?:(\d+) )?(minute|hour)s?$/.exec(text);
  if (step) {
    const n = Number(step[1] || 1);
    const minutes = step[2] === 'minute';
    if (!n || (minutes ? 60 : 24) % n) throw new Error('Choose an interval that divides evenly into an hour or day.');
    const field = n === 1 ? '*' : n === (minutes ? 60 : 24) ? '0' : `*/${n}`;
    return minutes ? `${field} * * * *` : `0 ${field} * * *`;
  }
  const match = /^(?:every )?([a-z]+) at (\d{1,2})(?::(\d\d))? ?(am|pm)?$/.exec(text);
  if (!match) return value.trim();
  const [, day, hour, minute = '0', meridiem] = match;
  const h = Number(hour);
  if (Number(minute) > 59 || (meridiem ? h < 1 || h > 12 : h > 23)) throw new Error('Invalid time.');
  const weekday = days.indexOf(day.replace(/s$/, ''));
  const dow = weekday >= 0 ? weekday : new Map([['daily','*'], ['day','*'], ['weekdays','1-5'],
    ['weekday','1-5'], ['weekend','0,6'], ['weekends','0,6']]).get(day);
  if (dow == null) throw new Error('Use a day of the week, weekdays, weekends or daily.');
  const hours = meridiem ? h % 12 + (meridiem === 'pm' ? 12 : 0) : h;
  return `${Number(minute)} ${hours} * * ${dow}`;
}

export function describe(cron) {
  try {
    if (/\bH\b/i.test(cron)) return 'Hashed schedule';
    return cronstrue.toString(cron, { use24HourTimeFormat: true });
  } catch { return ''; }
}
