'use strict';

// Retry-After (RFC 9110 section 10.2.3) is delta-seconds or an
// HTTP-date, and an HTTP-date is exactly three spellings
// (section 5.6.7): IMF-fixdate, the obsolete RFC 850 form and
// asctime. Date.parse accepts far more -- "12/31/2026",
// "Dec 31 2026", "2026/12/31" -- and reads the zone-less ones
// in this process's local timezone, so a receiver (or RPC
// endpoint) answering with a garbage or merely informal date
// parked the retry for the full cap on a reading that depends
// on where the server happens to sit. Only the three wire
// spellings are honoured, as GMT, with a real calendar date
// behind them (no 31 Feb rolling into March) and the weekday
// the date actually falls on; anything else is no
// Retry-After at all, and the ordinary backoff decides.

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAYS_LONG = [
  'Sunday', 'Monday', 'Tuesday', 'Wednesday',
  'Thursday', 'Friday', 'Saturday',
];
const MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

const IMF_FIXDATE =
  /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE =
  /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE =
  /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

// Epoch milliseconds for one broken-down GMT date, or null
// when the fields name no real instant. Built field by field
// and read back, so an overflowing field (31 Feb, hour 25)
// is refused instead of rolling into a neighbouring date
// the sender never wrote. A leap second (:60) is the one
// overflow HTTP-date allows; it names the second after :59.
function epochMs({ weekday, day, month, year, hour, minute, second }) {
  if (hour > 23 || minute > 59 || second > 60) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, Math.min(second, 59), 0);
  if (date.getUTCFullYear() !== year
      || date.getUTCMonth() !== month
      || date.getUTCDate() !== day
      || date.getUTCDay() !== weekday) {
    return null;
  }
  return date.getTime() + (second === 60 ? 1000 : 0);
}

// One HTTP-date as epoch milliseconds, or null. The RFC 850
// two-digit year is read the way RFC 9110 section 5.6.7
// requires: a year that would land more than 50 years in the
// future is the most recent past year with those digits.
function parseHttpDateMs(value, nowMs = Date.now()) {
  if (typeof value !== 'string' || !Number.isFinite(nowMs)) return null;
  const text = value.trim();
  let match = text.match(IMF_FIXDATE);
  if (match) {
    return epochMs({
      weekday: WEEKDAYS.indexOf(match[1]),
      day: Number(match[2]),
      month: MONTHS.indexOf(match[3]),
      year: Number(match[4]),
      hour: Number(match[5]),
      minute: Number(match[6]),
      second: Number(match[7]),
    });
  }
  match = text.match(RFC850_DATE);
  if (match) {
    const twoDigit = Number(match[4]);
    let year = 2000 + twoDigit;
    if (year > new Date(nowMs).getUTCFullYear() + 50) year -= 100;
    return epochMs({
      weekday: WEEKDAYS_LONG.indexOf(match[1]),
      day: Number(match[2]),
      month: MONTHS.indexOf(match[3]),
      year,
      hour: Number(match[5]),
      minute: Number(match[6]),
      second: Number(match[7]),
    });
  }
  match = text.match(ASCTIME_DATE);
  if (match) {
    return epochMs({
      weekday: WEEKDAYS.indexOf(match[1]),
      day: Number(match[3]),
      month: MONTHS.indexOf(match[2]),
      year: Number(match[7]),
      hour: Number(match[4]),
      minute: Number(match[5]),
      second: Number(match[6]),
    });
  }
  return null;
}

// A Retry-After value as a wait in milliseconds, capped, or
// null when it names no wait: absent, zero, a date already
// past, or anything that is neither delta-seconds nor an
// HTTP-date. A non-finite or negative cap (or clock) must
// not turn the wait into NaN, which downstream becomes a
// timer that fires immediately or a next_attempt_at nobody
// can schedule from.
function parseRetryAfterMs(value, nowMs = Date.now(), capMs = 3600000) {
  if (value === null || value === undefined || value === '') return null;
  if (!Number.isFinite(capMs) || capMs < 0
      || !Number.isFinite(nowMs)) return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return seconds > 0 ? Math.min(seconds * 1000, capMs) : null;
  }
  const when = parseHttpDateMs(text, nowMs);
  if (when === null) return null;
  const delay = when - nowMs;
  return delay > 0 ? Math.min(delay, capMs) : null;
}

module.exports = { parseHttpDateMs, parseRetryAfterMs };
