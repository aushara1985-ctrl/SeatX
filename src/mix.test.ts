import test from 'node:test';
import assert from 'node:assert';
import { parseAlertPrefs, matchesPrefs, prefsReminderAr } from './alert-prefs';
import { matchChannels, buildReturnPost, RateGate } from './telegram';
import { summarizeReturns } from './returns';

test('alert prefs: old clients (no fields) stay valid and match everything', () => {
  const r = parseAlertPrefs(undefined, undefined);
  assert.ok(r.ok);
  if (r.ok) {
    assert.deepStrictEqual(r.prefs, { seatCategory: null, maxPrice: null });
    assert.strictEqual(matchesPrefs(r.prefs, null), true);
    assert.strictEqual(prefsReminderAr(r.prefs), '');
  }
});

test('alert prefs: valid category + cap, "any" means no filter', () => {
  const r = parseAlertPrefs('cat1', '1,200');
  assert.ok(r.ok && r.prefs.seatCategory === 'cat1' && r.prefs.maxPrice === 1200);
  const any = parseAlertPrefs('any', '');
  assert.ok(any.ok && any.prefs.seatCategory === null && any.prefs.maxPrice === null);
});

test('alert prefs: rejects bad input', () => {
  assert.strictEqual(parseAlertPrefs('cat9', null).ok, false);
  assert.strictEqual(parseAlertPrefs({}, null).ok, false);
  assert.strictEqual(parseAlertPrefs(null, '-5').ok, false);
  assert.strictEqual(parseAlertPrefs(null, '12.5').ok, false);
  assert.strictEqual(parseAlertPrefs(null, '999999').ok, false);
  assert.strictEqual(parseAlertPrefs(null, 'abc').ok, false);
});

test('matchesPrefs: unknown detection data never drops an alert; known data filters', () => {
  const p = { seatCategory: 'vip' as const, maxPrice: 500 };
  assert.strictEqual(matchesPrefs(p, null), true);
  assert.strictEqual(matchesPrefs(p, {}), true);
  assert.strictEqual(matchesPrefs(p, { categories: [] }), true);
  assert.strictEqual(matchesPrefs(p, { categories: ['cat1'] }), false);
  assert.strictEqual(matchesPrefs(p, { categories: ['vip'], minPrice: 400 }), true);
  assert.strictEqual(matchesPrefs(p, { categories: ['vip'], minPrice: 900 }), false);
  assert.ok(prefsReminderAr(p).includes('VIP') && prefsReminderAr(p).includes('500'));
});

test('telegram: channel matching by club / season', () => {
  assert.deepStrictEqual(matchChannels('النصر × الهلال', ''), ['hilal', 'nassr']);
  assert.deepStrictEqual(matchChannels('Al Ittihad vs Al Ahli', 'https://webook.com/x'), ['ittihad', 'ahli']);
  assert.deepStrictEqual(matchChannels('حفل في موسم الرياض', ''), ['riyadh_season']);
  assert.deepStrictEqual(matchChannels('Boulevard World', 'https://saudievents.sa'), []);
  assert.deepStrictEqual(matchChannels('القادسية ضد الفتح', ''), ['qadsiah']);
});

test('telegram: post text has official link and no buy promise', () => {
  const t = buildReturnPost('الهلال × النصر', 'https://webook.com/e/1');
  assert.ok(t.includes('https://webook.com/e/1'));
  assert.ok(!/احجز الآن|نضمن|تخطي/.test(t));
});

test('telegram: rate gate spaces sends and caps per channel', () => {
  const g = new RateGate(1500, 3);
  assert.strictEqual(g.check('hilal', 0), 0);
  g.mark('hilal', 0);
  assert.strictEqual(g.check('nassr', 500), 1000);
  g.mark('hilal', 2000); g.mark('hilal', 4000);
  assert.strictEqual(g.check('hilal', 5000), -1);
  assert.strictEqual(g.check('hilal', 61_000), 0);
});

test('returns insight: hidden below 5 real events, shown at 5+', () => {
  const few = [1, 2, 3, 4].map(i => ({ event_id: i, detected_at: '2026-11-30T17:10:00Z' }));
  assert.strictEqual(summarizeReturns(few).ready, false);
  assert.strictEqual(summarizeReturns(few).eventsWithReturns, 4);
  const enough = [...few, { event_id: 5, detected_at: '2026-11-30T17:40:00Z' }, { event_id: 5, detected_at: '2026-11-30T03:00:00Z' }];
  const s = summarizeReturns(enough);
  assert.strictEqual(s.ready, true);
  assert.strictEqual(s.peakHourFrom !== undefined, true);
  // 17:xx UTC = 20:xx Riyadh → window must cover 20
  const from = s.peakHourFrom as number;
  assert.ok([18, 19, 20].includes(from));
});
