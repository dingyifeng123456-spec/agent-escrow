import assert from 'node:assert/strict';
import test from 'node:test';

import { loadFrontend } from './support.mjs';

const F = loadFrontend();

// BigInt() coerced whatever a saved-search bound arrived
// as: "0x10" read as 16, true as 1, ["10"] as 10, "" as an
// open bound, and a hundred-digit bound no u256 field ever
// held was served by normSavedSearches as a standing
// search whose amount filter silently dropped on apply.
test('saved-search bounds are u256 wei amounts, not coercions', () => {
  const base = { name: 'x', query: 'q' };
  for (const bad of [
    '0x10', '0b101', '', ' 10 ', '+10', '010', '1e3',
    true, ['10'], {}, 10.5, -1, -1n,
    '9'.repeat(100),
    ((1n << 256n)).toString(),
    1n << 256n,
  ]) {
    assert.equal(
      F.validateSavedSearch({ ...base, min_amount_wei: bad }).error,
      'range',
      JSON.stringify(String(bad)),
    );
  }
  const cap = ((1n << 256n) - 1n).toString();
  for (const [given, want] of [
    [undefined, '0'], [null, '0'], [0, '0'], [10, '10'],
    [10n, '10'], ['0', '0'], ['10', '10'], [cap, cap],
  ]) {
    const checked = F.validateSavedSearch({
      ...base, min_amount_wei: given,
    });
    assert.equal(checked.search.min_amount_wei, want, String(given));
  }
  // A payload row past the u256 cap is not a standing search.
  assert.deepEqual(F.normSavedSearches([{
    name: 'x', query: 'q', tag: '', state: '', sort: 'newest',
    min_amount_wei: '9'.repeat(100), max_amount_wei: '0',
    created_at: 1, updated_at: 2,
  }]), []);
});

// The backend exporter disarms the full-width pipe/percent
// and the Unicode minus as formula openers, and strips a
// soft hyphen / Mongolian vowel separator before judging;
// the web exporter waved all five through as live cells.
test('statement CSV disarms every backend formula opener', () => {
  for (const cell of [
    '\uff5ccalc', '\uff05calc', '\u22122+2',
    '\u00ad=2+2', '\u180e=2+2', '\u00a0\uff5cx',
  ]) {
    assert.equal(F.statementCsvCell(cell), `'${cell}`,
      JSON.stringify(cell));
  }
  // Plain text and pure numbers stay bare.
  assert.equal(F.statementCsvCell('logo design'), 'logo design');
  assert.equal(F.statementCsvCell('-2.5'), '-2.5');
  assert.equal(F.statementCsvCell('2026-12-14'), '2026-12-14');
});

// Past 9999-12-31 toISOString spells a signed six-digit
// year ("+010000-01-01..."), which no CSV date column or
// iCalendar DATE-TIME accepts; the epoch column still
// states the value, so the twin goes blank / the event
// drops instead of writing an unreadable date.
test('CSV and calendar dates stop at the four-digit year', () => {
  const past = 253402300800; // 10000-01-01T00:00:00Z
  const csv = F.statementCsv({ rows: [{
    deal_id: 1, created_at: past, closed_at: past - 1,
  }] });
  assert.ok(csv.includes(`${past},,`), csv);
  assert.ok(csv.includes('9999-12-31T23:59:59.000Z'), csv);
  assert.ok(!csv.includes('+010000'), csv);

  const audit = F.auditLogCsv({ entries: [{ ts: past }] });
  assert.ok(!audit.includes('+010000'), audit);

  const row = (deadline) => ({
    deal_id: 1, milestone_index: 0, kind: 'delivery_due',
    deadline, deal_title: 'A', action: 'submit_delivery',
    role: 'seller', amount_wei: '5',
  });
  const ics = F.remindersIcs(
    { now: 1700000000, reminders: [row(past), row(past - 1)] },
    1700000000,
  );
  assert.ok(!ics.includes('+010000'), ics);
  assert.equal(ics.match(/BEGIN:VEVENT/g).length, 1);
  assert.ok(ics.includes('DTSTART:99991231T235959Z'), ics);
  // A malformed schedule clock stamps the epoch fallback,
  // never a six-digit-year DTSTAMP.
  const stamped = F.remindersIcs(
    { now: past, reminders: [row(1700100000)] }, past,
  );
  assert.ok(stamped.includes('DTSTAMP:19700101T000000Z'), stamped);
});
