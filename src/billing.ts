// Billing: Stripe Checkout (hosted page), webhook, cancel. Everything is env-gated:
// with no STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET the pricing buttons keep the
// waitlist behaviour and /api/checkout answers 503 (never a fake success).
// Prices come from the pricing page: Pro $90/yr or $9/mo (founders; $19 after the cap),
// Lifetime $199 one-time (first LIFETIME_CAP). Card data never touches our server.
import type { Express, Request, Response } from 'express';
import express from 'express';
import { createHmac, timingSafeEqual } from 'crypto';
import { pool } from './db';

export type CheckoutPlan = 'pro_yearly' | 'pro_monthly' | 'lifetime';

const FOUNDER_PRO_CAP = parseInt(process.env.FOUNDER_PRO_CAP || '1000', 10);
const LIFETIME_CAP = parseInt(process.env.LIFETIME_CAP || '100', 10);
const SITE = () => (process.env.PUBLIC_BASE_URL || 'https://www.seatx.space').replace(/\/$/, '');

export function billingEnabled(): boolean {
  return !!(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET);
}

export interface PriceSpec { amount: number; mode: 'subscription' | 'payment'; interval?: 'year' | 'month'; name: string; days: number; }

// amount in cents. Monthly = founder price ($9) while the account is inside the founder cap, then $19.
export function priceFor(plan: CheckoutPlan, founderEligible: boolean): PriceSpec {
  if (plan === 'pro_yearly') return { amount: 9000, mode: 'subscription', interval: 'year', name: 'SeatX Pro (yearly)', days: 366 };
  if (plan === 'pro_monthly') return { amount: founderEligible ? 900 : 1900, mode: 'subscription', interval: 'month', name: 'SeatX Pro (monthly)', days: 31 };
  return { amount: 19900, mode: 'payment', name: 'SeatX Lifetime access', days: 36500 };
}

export function parseCheckoutPlan(v: unknown): CheckoutPlan | null {
  const s = String(v || '');
  if (s === 'pro_yearly' || s === 'pro_monthly' || s === 'lifetime') return s;
  if (s === 'pro') return 'pro_monthly';
  return null;
}

// Stripe-Signature: t=timestamp,v1=hmac_sha256(secret, `${t}.${rawBody}`)
export function verifyStripeSignature(raw: Buffer | string, header: string | undefined, secret: string, nowSec = Math.floor(Date.now() / 1000), tolerance = 300): boolean {
  if (!header || !secret) return false;
  const parts: Record<string, string[]> = {};
  for (const kv of header.split(',')) {
    const i = kv.indexOf('=');
    if (i > 0) (parts[kv.slice(0, i).trim()] ||= []).push(kv.slice(i + 1).trim());
  }
  const t = parseInt((parts.t || [])[0] || '', 10);
  if (!Number.isFinite(t) || Math.abs(nowSec - t) > tolerance) return false;
  const expected = createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex');
  return (parts.v1 || []).some((sig) => {
    const a = Buffer.from(sig, 'utf8'); const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  });
}

async function stripe(path: string, params: URLSearchParams | null, method = 'POST'): Promise<any> {
  const r = await fetch('https://api.stripe.com/v1' + path, {
    method,
    headers: { Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params ? params.toString() : undefined,
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('stripe_' + r.status + ':' + (j?.error?.message || ''));
  return j;
}

export async function cancelStripeSubscription(subId: string): Promise<void> {
  await stripe('/subscriptions/' + encodeURIComponent(subId), new URLSearchParams({ cancel_at_period_end: 'true' }));
}

// Apply a verified Stripe event to the accounts table. Idempotent on event id.
export async function applyStripeEvent(ev: any, db: { query: (sql: string, p?: any[]) => Promise<{ rows: any[]; rowCount?: number | null }> } = pool as any): Promise<string> {
  if (!ev || !ev.id || !ev.type) return 'ignored';
  const seen = await db.query('INSERT INTO processed_stripe_events (id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id', [ev.id]);
  if (!seen.rows[0]) return 'duplicate';
  const obj = ev.data?.object || {};
  if (ev.type === 'checkout.session.completed') {
    const email = String(obj.metadata?.email || obj.client_reference_id || obj.customer_details?.email || '').toLowerCase();
    const plan = parseCheckoutPlan(obj.metadata?.plan);
    if (!email || !plan || obj.payment_status === 'unpaid') return 'ignored';
    const spec = priceFor(plan, true);
    const dbPlan = plan === 'lifetime' ? 'lifetime' : 'pro';
    await db.query(
      `UPDATE accounts SET plan=$1, pro_until=NOW() + ($2 || ' days')::interval, plan_period=$3,
              stripe_customer_id=$4, stripe_subscription_id=$5, cancel_at_period_end=false WHERE LOWER(email)=$6`,
      [dbPlan, String(spec.days), plan, obj.customer || null, obj.subscription || null, email]);
    return 'activated';
  }
  if (ev.type === 'invoice.paid' || ev.type === 'invoice.payment_succeeded') {
    const sub = obj.subscription; const end = obj.lines?.data?.[0]?.period?.end;
    if (sub && end) {
      await db.query(`UPDATE accounts SET plan='pro', pro_until=to_timestamp($1) WHERE stripe_subscription_id=$2`, [end, sub]);
      return 'renewed';
    }
    return 'ignored';
  }
  if (ev.type === 'customer.subscription.updated') {
    await db.query(`UPDATE accounts SET cancel_at_period_end=$1 WHERE stripe_subscription_id=$2`, [!!obj.cancel_at_period_end, obj.id]);
    return 'updated';
  }
  if (ev.type === 'customer.subscription.deleted') {
    // Access stays until pro_until (the paid period already ran); only the plan label drops.
    await db.query(`UPDATE accounts SET cancel_at_period_end=false, stripe_subscription_id=NULL WHERE stripe_subscription_id=$1`, [obj.id]);
    await db.query(`UPDATE accounts SET plan='free' WHERE plan='pro' AND pro_until < NOW() AND stripe_subscription_id IS NULL`);
    return 'ended';
  }
  return 'ignored';
}

// Webhook must see the raw body, so this is registered BEFORE express.json().
export function registerBillingWebhook(app: Express): void {
  app.post('/api/stripe-webhook', express.raw({ type: '*/*', limit: '512kb' }), async (req: Request, res: Response) => {
    const secret = process.env.STRIPE_WEBHOOK_SECRET || '';
    if (!secret) return res.status(503).json({ error: 'billing_not_configured' });
    const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    if (!verifyStripeSignature(raw, req.get('stripe-signature') || undefined, secret)) {
      return res.status(400).json({ error: 'bad_signature' });
    }
    try {
      const result = await applyStripeEvent(JSON.parse(raw.toString('utf8')));
      res.json({ received: true, result });
    } catch (e: any) {
      console.error('[billing] webhook error:', e?.message);
      res.status(500).json({ error: 'server_error' });
    }
  });
}

export function registerBilling(app: Express, deps: { isValidEmail: (e: any) => boolean; rateLimit: (k: string, n: number, ms: number) => boolean; getIP: (r: Request) => string }): void {
  app.get('/api/billing-config', (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    res.json({ enabled: billingEnabled() });
  });

  app.post('/api/checkout', async (req: Request, res: Response) => {
    try {
      if (!deps.rateLimit('co:' + deps.getIP(req), 8, 60_000)) return res.status(429).json({ error: 'rate_limit' });
      if (!billingEnabled()) return res.status(503).json({ error: 'checkout_not_open' });
      const { email, plan: rawPlan } = req.body || {};
      if (!deps.isValidEmail(email)) return res.status(400).json({ error: 'invalid_email' });
      const plan = parseCheckoutPlan(rawPlan);
      if (!plan) return res.status(400).json({ error: 'invalid_plan' });
      const mail = String(email).toLowerCase();
      // Make sure an account exists (checkout can be the first thing a visitor does).
      const acc = (await pool.query('SELECT * FROM accounts WHERE LOWER(email)=$1', [mail])).rows[0];
      const founderEligible = acc?.founder_number ? acc.founder_number <= FOUNDER_PRO_CAP : true;
      if (plan === 'lifetime') {
        const c = await pool.query(`SELECT COUNT(*)::int AS n FROM accounts WHERE plan='lifetime'`);
        if ((c.rows[0]?.n || 0) >= LIFETIME_CAP) return res.status(409).json({ error: 'lifetime_sold_out' });
      }
      const spec = priceFor(plan, founderEligible);
      const p = new URLSearchParams();
      p.set('mode', spec.mode);
      p.set('customer_email', mail);
      p.set('client_reference_id', mail);
      p.set('success_url', SITE() + '/?paid=1');
      p.set('cancel_url', SITE() + '/?paid=0');
      p.set('metadata[email]', mail);
      p.set('metadata[plan]', plan);
      p.set('line_items[0][quantity]', '1');
      p.set('line_items[0][price_data][currency]', 'usd');
      p.set('line_items[0][price_data][unit_amount]', String(spec.amount));
      p.set('line_items[0][price_data][product_data][name]', spec.name);
      if (spec.mode === 'subscription') p.set('line_items[0][price_data][recurring][interval]', spec.interval!);
      const s = await stripe('/checkout/sessions', p);
      res.json({ success: true, url: s.url });
    } catch (e: any) {
      console.error('[billing] checkout error:', e?.message);
      res.status(502).json({ error: 'checkout_failed' });
    }
  });
}
