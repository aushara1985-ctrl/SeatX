// Self-serve account control: export my data, cancel my paid plan, delete my account.
// There are no passwords on SeatX, so every action is gated by a one-time link sent to the
// account's own email (30 min, stored hashed). The request endpoint always answers the same
// thing, so it cannot be used to find out which emails have accounts.
import type { Express, Request, Response } from 'express';
import express from 'express';
import { createHash, randomBytes } from 'crypto';
import { pool } from './db';
import { sendMail } from './lifecycle';
import { pushToEmail } from './request-matcher';
import { cancelStripeSubscription, billingEnabled } from './billing';

const SITE = () => (process.env.PUBLIC_BASE_URL || 'https://www.seatx.space').replace(/\/$/, '');
const TOKEN_MINUTES = 30;
export const hashToken = (t: string) => createHash('sha256').update('seatx-acct:' + t).digest('hex');
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

type Db = { query: (sql: string, p?: any[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

export async function issueToken(email: string, db: Db = pool as any): Promise<string> {
  const token = randomBytes(24).toString('hex');
  await db.query(`DELETE FROM account_tokens WHERE expires_at < NOW()`);
  await db.query(`INSERT INTO account_tokens (token_hash, email, expires_at) VALUES ($1,$2, NOW() + ($3 || ' minutes')::interval)`,
    [hashToken(token), email, String(TOKEN_MINUTES)]);
  return token;
}

export async function emailForToken(token: unknown, db: Db = pool as any): Promise<string | null> {
  const t = String(token || '');
  if (!/^[a-f0-9]{48}$/.test(t)) return null;
  const r = await db.query(`SELECT email FROM account_tokens WHERE token_hash=$1 AND expires_at > NOW()`, [hashToken(t)]);
  return r.rows[0]?.email || null;
}

export async function exportAccountData(email: string, db: Db = pool as any): Promise<Record<string, unknown>> {
  const q = async (sql: string) => (await db.query(sql, [email]).catch(() => ({ rows: [] as any[] }))).rows;
  const acc = (await q(`SELECT email, plan, pro_until, plan_period, cancel_at_period_end, founder_number, referral_code, referral_days_earned, created_at FROM accounts WHERE email=$1`))[0] || null;
  return {
    exported_at: new Date().toISOString(),
    email,
    account: acc,
    watched_events: await q(`SELECT e.title, e.event_url, s.monitoring_status, s.seat_category, s.max_price, s.created_at
                               FROM subscriptions s LEFT JOIN events e ON e.id=s.event_id WHERE s.email=$1 ORDER BY s.created_at`),
    queue_requests: await q(`SELECT event_name, source, queue_position, queue_url, created_at FROM queue_watch WHERE email=$1`),
    event_requests: await q(`SELECT * FROM event_requests WHERE email=$1`),
    waitlist: await q(`SELECT plan, created_at FROM waitlist WHERE email=$1`),
    push_devices: (await q(`SELECT 1 FROM push_subscriptions WHERE email=$1`)).length,
    invited_friends: (await q(`SELECT e.status, e.created_at FROM referral_events e JOIN accounts a ON a.referral_code=e.referrer_code WHERE a.email=$1`)),
  };
}

export async function deleteAccountData(email: string, db: Db = pool as any): Promise<{ deleted: boolean }> {
  const acc = (await db.query(`SELECT stripe_subscription_id FROM accounts WHERE email=$1`, [email])).rows[0];
  if (acc?.stripe_subscription_id && billingEnabled()) {
    try { await cancelStripeSubscription(acc.stripe_subscription_id); } catch (e: any) { console.error('[account] stripe cancel on delete failed:', e?.message); }
  }
  await db.query(`UPDATE events SET watchers_count = GREATEST(0, COALESCE(watchers_count,0) - 1)
                   WHERE id IN (SELECT event_id FROM subscriptions WHERE email=$1 AND monitoring_status='active')`, [email]);
  const code = (await db.query(`SELECT referral_code FROM accounts WHERE email=$1`, [email])).rows[0]?.referral_code || null;
  for (const sql of [
    `DELETE FROM subscriptions WHERE email=$1`,
    `DELETE FROM push_subscriptions WHERE email=$1`,
    `DELETE FROM queue_watch WHERE email=$1`,
    `DELETE FROM event_requests WHERE email=$1`,
    `DELETE FROM waitlist WHERE email=$1`,
    `DELETE FROM alert_events WHERE user_email=$1`,
    `DELETE FROM referral_events WHERE referred_email=$1`,
    `DELETE FROM accounts WHERE email=$1`,
    `DELETE FROM account_tokens WHERE email=$1`,
  ]) await db.query(sql, [email]);
  if (code) await db.query(`DELETE FROM referral_events WHERE referrer_code=$1`, [code]);
  return { deleted: true };
}

export async function cancelPlan(email: string, db: Db = pool as any): Promise<'cancel_scheduled' | 'no_paid_plan' | 'stripe_off'> {
  const acc = (await db.query(`SELECT plan, plan_period, stripe_subscription_id FROM accounts WHERE email=$1`, [email])).rows[0];
  await db.query(`DELETE FROM waitlist WHERE email=$1`, [email]);   // leaves the waitlist too
  if (!acc || !acc.stripe_subscription_id) return 'no_paid_plan'; // lifetime or nothing to renew
  if (!billingEnabled()) return 'stripe_off';
  await cancelStripeSubscription(acc.stripe_subscription_id);
  await db.query(`UPDATE accounts SET cancel_at_period_end=true WHERE email=$1`, [email]);
  return 'cancel_scheduled';
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="robots" content="noindex,nofollow"/><title>${esc(title)} — SeatX</title>
<link href="https://fonts.googleapis.com/css2?family=Tajawal:wght@400;500;700;800&display=swap" rel="stylesheet"/>
<style>:root{--bg:#080a0e;--surf:#0d1018;--border:#1e2836;--lime:#a3e635;--txt:#e6e9ef;--txt2:#9aa4b2;--red:#f87171}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font-family:'Tajawal',system-ui,sans-serif;line-height:1.8}
.wrap{max-width:560px;margin:0 auto;padding:24px 16px 56px}.brand{font-weight:800;font-size:17px;color:var(--txt);text-decoration:none}.brand .x{background:var(--lime);color:#080a0e;border-radius:6px;padding:0 6px}
h1{font-size:24px;margin:18px 0 6px}.card{background:var(--surf);border:1px solid var(--border);border-radius:14px;padding:16px 18px;margin:12px 0}
.card h2{font-size:16px;margin:0 0 6px;color:var(--lime)}.card p{margin:4px 0 10px;font-size:14px;color:var(--txt2)}
.btn{display:inline-block;background:var(--lime);color:#080a0e;border:0;border-radius:10px;padding:12px 18px;font:800 14px 'Tajawal',sans-serif;cursor:pointer;text-decoration:none;min-height:44px}
.btn.line{background:transparent;color:var(--txt);border:1px solid var(--border)}.btn.danger{background:transparent;color:var(--red);border:1px solid var(--red)}
label{font-size:13px;color:var(--txt2);display:flex;gap:8px;align-items:center;margin:8px 0}a{color:var(--lime)}</style></head>
<body><div class="wrap"><a class="brand" href="/">SEAT<span class="x">X</span></a>${body}</div></body></html>`;
}

export function registerAccountActions(app: Express, deps: { isValidEmail: (e: any) => boolean; rateLimit: (k: string, n: number, ms: number) => boolean; getIP: (r: Request) => string; hashEmail: (e: string) => string }): void {
  const form = express.urlencoded({ extended: false, limit: '4kb' });

  // Step 1: ask for a link. Same answer whether or not the email has data.
  app.post('/api/account/manage-link', async (req: Request, res: Response) => {
    try {
      if (!deps.rateLimit('mlink:' + deps.getIP(req), 5, 3600_000)) return res.status(429).json({ error: 'rate_limit' });
      const email = String(req.body?.email || '').trim();
      if (!deps.isValidEmail(email)) return res.status(400).json({ error: 'invalid_email' });
      if (!deps.rateLimit('mlink-e:' + deps.hashEmail(email), 3, 3600_000)) return res.status(429).json({ error: 'rate_limit' });
      const has = await pool.query(
        `SELECT 1 FROM accounts WHERE email=$1 UNION ALL SELECT 1 FROM subscriptions WHERE email=$1 UNION ALL SELECT 1 FROM waitlist WHERE email=$1 LIMIT 1`, [email]);
      if (has.rows[0]) {
        const token = await issueToken(email);
        const link = SITE() + '/account/manage?t=' + token;
        // Heads-up on the device too (no link in the push: the one-time link only travels by email).
        await pushToEmail(email, 'طلب إدارة حسابك', 'أرسلنا رابط إدارة الحساب لإيميلك. إذا ما طلبته تجاهله.', SITE() + '/');
        await sendMail(email, 'إدارة حسابك في SeatX · Manage your SeatX account',
          `<div style="font-family:sans-serif;direction:rtl;text-align:right;max-width:480px;margin:0 auto;background:#0a0b0f;color:#f4f4f5;padding:28px;border-radius:14px">
            <div style="font-size:22px;font-weight:900;color:#a3e635">SEAT<span style="color:#fff">X</span></div>
            <p style="font-size:15px;line-height:1.9">طلبت إدارة حسابك: تصدير بياناتك أو إلغاء اشتراكك أو حذف حسابك. الرابط يشتغل ${TOKEN_MINUTES} دقيقة ولمرة وحدة تقريبًا.</p>
            <p><a href="${link}" style="display:inline-block;background:#a3e635;color:#000;font-weight:700;padding:12px 24px;border-radius:10px;text-decoration:none">افتح إدارة الحساب</a></p>
            <p style="font-size:12px;color:#a1a1aa">إذا ما طلبت هذا، تجاهل الرسالة وما راح يصير شي.<br/>If you did not ask for this, ignore this email.</p></div>`);
      }
      res.json({ success: true });
    } catch (e: any) {
      console.error('[account] manage-link error:', e?.message);
      res.status(500).json({ error: 'server_error' });
    }
  });

  // Step 2: the manage page.
  app.get('/account/manage', async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer');
    const email = await emailForToken(req.query.t).catch(() => null);
    if (!email) return res.status(410).type('html').send(page('الرابط منتهي', '<h1>الرابط منتهي أو غير صحيح</h1><div class="card"><p>اطلب رابط جديد من تبويب «حسابي» في الصفحة الرئيسية.</p><a class="btn" href="/">الرئيسية</a></div>'));
    const t = esc(req.query.t);
    const acc = (await pool.query(`SELECT plan, plan_period, pro_until, cancel_at_period_end, stripe_subscription_id FROM accounts WHERE email=$1`, [email]).catch(() => ({ rows: [] as any[] }))).rows[0];
    const planLine = !acc ? 'مجاني' : acc.plan === 'lifetime' ? 'وصول مدى الحياة' : acc.plan === 'pro' ? 'Pro' : acc.plan === 'trial' ? 'تجربة' : 'مجاني';
    const until = acc?.pro_until ? new Date(acc.pro_until).toISOString().slice(0, 10) : null;
    res.type('html').send(page('إدارة الحساب', `
<h1>إدارة حسابك</h1><p style="color:var(--txt2);font-size:14px;margin:0">${esc(email)} · خطتك: ${esc(planLine)}${until && acc?.plan !== 'free' ? ' · لين ' + esc(until) : ''}${acc?.cancel_at_period_end ? ' · الإلغاء مجدول، ما يتجدد' : ''}</p>
<div class="card"><h2>صدّر بياناتي</h2><p>ملف JSON فيه حسابك وفعالياتك وتنبيهاتك وطلباتك.</p><a class="btn line" href="/account/manage/export?t=${t}">نزّل بياناتي</a></div>
<div class="card"><h2>ألغِ اشتراكي</h2><p>يوقف التجديد ويبقى وصولك لين نهاية الفترة المدفوعة. وإذا أنت على قائمة انتظار الدفع، نشيلك منها.</p>
<form method="post" action="/account/manage/cancel"><input type="hidden" name="t" value="${t}"/><button class="btn line" type="submit">ألغِ الاشتراك</button></form></div>
<div class="card"><h2>احذف حسابي</h2><p>يحذف حسابك وكل تنبيهاتك وبياناتك نهائيًا، وما يمكن نرجعها. إذا عندك اشتراك مدفوع يوقف تجديده.</p>
<form method="post" action="/account/manage/delete"><input type="hidden" name="t" value="${t}"/><label><input type="checkbox" name="confirm" value="yes" required/> أفهم أن الحذف نهائي</label><button class="btn danger" type="submit">احذف كل شي</button></form></div>`));
  });

  app.get('/account/manage/export', async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const email = await emailForToken(req.query.t).catch(() => null);
    if (!email) return res.status(410).json({ error: 'link_expired' });
    const data = await exportAccountData(email);
    res.set('Content-Disposition', 'attachment; filename="seatx-my-data.json"').type('application/json').send(JSON.stringify(data, null, 2));
  });

  app.post('/account/manage/cancel', form, async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const email = await emailForToken(req.body?.t).catch(() => null);
    if (!email) return res.status(410).type('html').send(page('الرابط منتهي', '<h1>الرابط منتهي</h1><a class="btn" href="/">الرئيسية</a>'));
    try {
      const r = await cancelPlan(email);
      const msg = r === 'cancel_scheduled' ? 'تم. اشتراكك ما يتجدد، ويبقى وصولك لين نهاية الفترة المدفوعة.'
        : r === 'stripe_off' ? 'ما قدرنا نوقف التجديد الحين. راسلنا على hala@inab.app ونوقفه لك يدويًا.'
        : 'ما عندك اشتراك متجدد نوقفه. شلناك من قائمة الانتظار إذا كنت فيها.';
      res.type('html').send(page('تم', `<h1>${esc(msg)}</h1><a class="btn" href="/">الرئيسية</a>`));
    } catch (e: any) {
      console.error('[account] cancel error:', e?.message);
      res.status(502).type('html').send(page('تعذّر', '<h1>تعذّر الإلغاء الحين</h1><div class="card"><p>جرّب بعد شوي، أو راسلنا على hala@inab.app ونلغيه لك.</p></div>'));
    }
  });

  app.post('/account/manage/delete', form, async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const email = await emailForToken(req.body?.t).catch(() => null);
    if (!email || req.body?.confirm !== 'yes') return res.status(410).type('html').send(page('الرابط منتهي', '<h1>الرابط منتهي أو التأكيد ناقص</h1><a class="btn" href="/">الرئيسية</a>'));
    try {
      await deleteAccountData(email);
      res.type('html').send(page('تم الحذف', '<h1>انحذف حسابك وكل بياناتك</h1><div class="card"><p>ما عاد توصلك تنبيهات من SeatX. تقدر ترجع تستخدمه من جديد في أي وقت.</p></div><a class="btn" href="/">الرئيسية</a>'));
    } catch (e: any) {
      console.error('[account] delete error:', e?.message);
      res.status(500).type('html').send(page('تعذّر', '<h1>تعذّر الحذف الحين</h1><div class="card"><p>جرّب بعد شوي، أو راسلنا على hala@inab.app.</p></div>'));
    }
  });
}
