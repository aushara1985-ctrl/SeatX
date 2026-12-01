import test from 'node:test';
import assert from 'node:assert';
import { createHmac } from 'crypto';
import { maxActiveEvents, checkIntervalSeconds, isProActive } from './plans';
import { verifyStripeSignature, priceFor, parseCheckoutPlan, applyStripeEvent } from './billing';
import { nameMatchScore, normalizeName } from './request-matcher';
import { hashToken, emailForToken, exportAccountData } from './account-actions';

test('plans: free = 1 event slow, pro/trial = many fast', () => {
  assert.equal(maxActiveEvents(false), 1);
  assert.ok(maxActiveEvents(true) > 1);
  assert.equal(checkIntervalSeconds('free'), 90);
  assert.equal(checkIntervalSeconds(undefined), 90);
  assert.equal(checkIntervalSeconds('pro'), 15);
  assert.equal(checkIntervalSeconds('lifetime'), 10);
  const future = new Date(Date.now() + 86400000).toISOString();
  assert.equal(isProActive({ plan: 'trial', pro_until: future }), true);
  assert.equal(isProActive({ plan: 'free', pro_until: future }), false);
  assert.equal(isProActive({ plan: 'pro', pro_until: new Date(Date.now() - 1000).toISOString() }), false);
});

test('stripe signature: valid, tampered, stale, missing', () => {
  const secret = 'whsec_test'; const body = '{"id":"evt_1"}'; const t = 1_800_000_000;
  const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  const h = `t=${t},v1=${v1}`;
  assert.equal(verifyStripeSignature(body, h, secret, t + 10), true);
  assert.equal(verifyStripeSignature(body + 'x', h, secret, t + 10), false);
  assert.equal(verifyStripeSignature(body, h, secret, t + 4000), false);
  assert.equal(verifyStripeSignature(body, undefined, secret, t), false);
  assert.equal(verifyStripeSignature(body, h, 'wrong', t + 10), false);
});

test('prices match the pricing page', () => {
  assert.equal(priceFor('pro_yearly', true).amount, 9000);
  assert.equal(priceFor('pro_monthly', true).amount, 900);
  assert.equal(priceFor('pro_monthly', false).amount, 1900);
  assert.equal(priceFor('lifetime', true).amount, 19900);
  assert.equal(priceFor('lifetime', true).mode, 'payment');
  assert.equal(parseCheckoutPlan('pro'), 'pro_monthly');
  assert.equal(parseCheckoutPlan('entry'), null);
});

function fakeDb() {
  const seen = new Set<string>(); const calls: string[] = [];
  return { calls, query: async (sql: string, p: any[] = []) => {
    sql = sql.replace(/\s+/g, ' '); calls.push(sql + ' | ' + JSON.stringify(p));
    if (/INSERT INTO processed_stripe_events/.test(sql)) { if (seen.has(p[0])) return { rows: [] }; seen.add(p[0]); return { rows: [{ id: p[0] }] }; }
    return { rows: [], rowCount: 1 };
  } };
}
test('stripe event: checkout activates once, duplicate ignored', async () => {
  const db = fakeDb();
  const ev = { id: 'evt_a', type: 'checkout.session.completed', data: { object: { metadata: { email: 'A@x.com', plan: 'pro_yearly' }, customer: 'cus_1', subscription: 'sub_1', payment_status: 'paid' } } };
  assert.equal(await applyStripeEvent(ev, db as any), 'activated');
  assert.ok(db.calls.some((c) => /UPDATE accounts SET plan/.test(c) && c.includes('"pro"') && c.includes('"366"') && c.includes('a@x.com')));
  assert.equal(await applyStripeEvent(ev, db as any), 'duplicate');
  assert.equal(await applyStripeEvent({ id: 'evt_b', type: 'checkout.session.completed', data: { object: { metadata: { email: 'a@x.com', plan: 'nope' } } } }, db as any), 'ignored');
});

test('name matching: Arabic + English, honest on non-matches', () => {
  assert.ok(nameMatchScore('النصر الهلال', 'النصر × الهلال') >= 0.6);
  assert.ok(nameMatchScore('Nassr vs Hilal', 'Al Nassr vs Al Hilal') >= 0.6);
  assert.equal(nameMatchScore('حفل موسم الرياض', 'النصر × الهلال'), 0);
  assert.equal(nameMatchScore('', 'x'), 0);
  assert.deepEqual(normalizeName('الأهلي'), normalizeName('الاهلي'));
});

test('account link tokens: only well-formed, unexpired tokens resolve; export has no secrets', async () => {
  const db = { query: async (sql: string, p: any[] = []) => /FROM account_tokens/.test(sql) ? { rows: p[0] === hashToken('a'.repeat(48)) ? [{ email: 'a@x.com' }] : [] } : { rows: [] } };
  assert.equal(await emailForToken('a'.repeat(48), db as any), 'a@x.com');
  assert.equal(await emailForToken('b'.repeat(48), db as any), null);
  assert.equal(await emailForToken("' OR 1=1 --", db as any), null);
  const out: any = await exportAccountData('a@x.com', { query: async () => ({ rows: [] }) } as any);
  assert.equal(out.email, 'a@x.com');
  assert.equal(JSON.stringify(out).includes('signup_ip_hash'), false);
});
