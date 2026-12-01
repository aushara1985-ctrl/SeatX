// Closes two promises on the landing page:
//  1) «ما عندك رابط؟ قل لنا الحدث … ننبّهك أول ما نلقى تذاكره»  (event_requests)
//  2) «داخل كيو … نبحث لك عن فرصة ثانية: رابط رسمي آخر، دفعة جديدة …» (queue_watch)
// Both are matched against the REAL events SeatX already monitors, by name. Nothing is invented:
// no match = no message. Each user is told about each event at most once.
import { pool, notDemoSql } from './db';
import { sendMail } from './lifecycle';
import { maxActiveEvents, isProActive } from './plans';
import { sendPush, isPushAvailable } from './push';

// Same existing Firebase Web Push channel the ticket alerts use; silent no-op without admin creds.
export async function pushToEmail(email: string, title: string, body: string, url: string, eventId = 0): Promise<boolean> {
  if (!isPushAvailable()) return false;
  let any = false;
  try {
    const t = await pool.query('SELECT token FROM push_subscriptions WHERE email=$1', [email]);
    for (const { token } of t.rows) {
      const r = await sendPush(token, { title, body, url, eventId });
      if (r.invalidToken) await pool.query('DELETE FROM push_subscriptions WHERE token=$1', [token]).catch(() => {});
      else if (r.ok) any = true;
    }
  } catch (e: any) { console.error('[push] matcher push failed:', e?.message); }
  return any;
}

const SITE = () => (process.env.PUBLIC_BASE_URL || 'https://www.seatx.space').replace(/\/$/, '');

const STOP = new Set(['the', 'vs', 'v', 'live', 'tickets', 'ticket', 'event', 'match', 'game', 'تذاكر', 'تذكرة', 'مباراة', 'حفل', 'حفلة', 'فعالية', 'موسم', 'في', 'من', 'على', 'الى', 'إلى', 'مع', 'و']);

export function normalizeName(s: string): string[] {
  return String(s || '')
    .toLowerCase()
    .replace(/[ً-ٟـ]/g, '')            // tashkeel + tatweel
    .replace(/[إأآا]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/[^a-z0-9؀-ۿ\s]/g, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^(وال|ال)/, ''))
    .filter((w) => w.length >= 2 && !STOP.has(w));
}

// Share of the requested words that appear in the candidate title (>=0.6 and at least 1 word).
export function nameMatchScore(requested: string, candidate: string): number {
  const a = normalizeName(requested);
  const b = new Set(normalizeName(candidate));
  if (!a.length || !b.size) return 0;
  const hit = a.filter((w) => b.has(w)).length;
  return hit / a.length;
}
export const MATCH_MIN = 0.6;

const isMatch = (requested: string, title: string) => nameMatchScore(requested, title) >= MATCH_MIN;

function mailHtml(title: string, bodyAr: string, link: string, cta: string): string {
  return `<div style="font-family:sans-serif;direction:rtl;text-align:right;max-width:480px;margin:0 auto;background:#0a0b0f;color:#f4f4f5;padding:28px;border-radius:14px">
    <div style="font-size:22px;font-weight:900;color:#a3e635">SEAT<span style="color:#fff">X</span></div>
    <div style="font-size:17px;font-weight:700;margin:14px 0 6px">${title}</div>
    <p style="font-size:14px;line-height:1.9;color:#e4e4e7">${bodyAr}</p>
    <p><a href="${link}" style="display:inline-block;background:#a3e635;color:#000;font-weight:700;padding:12px 24px;border-radius:10px;text-decoration:none">${cta}</a></p>
    <p style="font-size:11px;color:#71717a">SeatX ينبّهك فقط. ما يشتري بدالك، ما يتجاوز الكيو، وما يضمن التذاكر. الشراء من المصدر الرسمي.</p></div>`;
}
const escHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
const statusAr = (s: string | null) => s === 'available' ? 'متاحة الآن' : s === 'maybe_available' ? 'ممكن ترجع' : 'نافدة ونراقب رجوعها';

// 1) «ما عندي رابط» requests: attach the real event, put the user on its alert, tell them once.
export async function matchEventRequests(): Promise<number> {
  let done = 0;
  const evs = (await pool.query(`SELECT id, title, status FROM events WHERE ${notDemoSql('title')} ORDER BY id DESC LIMIT 500`)).rows;
  const reqs = (await pool.query(`SELECT * FROM event_requests WHERE status='pending' AND created_at > NOW() - INTERVAL '60 days' ORDER BY id LIMIT 100`)).rows;
  for (const r of reqs) {
    const best = evs.map((e: any) => ({ e, s: nameMatchScore(r.event_name, e.title) })).filter((x: any) => x.s >= MATCH_MIN).sort((a: any, b: any) => b.s - a.s)[0];
    if (!best) continue;
    const claim = await pool.query(`UPDATE event_requests SET status='matched', linked_event_id=$2 WHERE id=$1 AND status='pending' RETURNING id`, [r.id, best.e.id]);
    if (!claim.rows[0]) continue;
    // Put them on the alert if their plan allows another event; otherwise the email carries the link.
    let watching = false;
    try {
      const acc = (await pool.query('SELECT plan, pro_until FROM accounts WHERE email=$1', [r.email])).rows[0];
      const cnt = parseInt((await pool.query(`SELECT COUNT(*) FROM subscriptions WHERE email=$1 AND monitoring_status='active'`, [r.email])).rows[0].count, 10);
      if (cnt < maxActiveEvents(isProActive(acc))) {
        const ins = await pool.query(`INSERT INTO subscriptions (event_id, email, monitoring_status) VALUES ($1,$2,'active') ON CONFLICT (event_id, email) DO NOTHING RETURNING id`, [best.e.id, r.email]);
        if (ins.rows[0]) await pool.query('UPDATE events SET watchers_count = COALESCE(watchers_count,0) + 1 WHERE id=$1', [best.e.id]);
        watching = true;
      }
    } catch (_) { /* best effort */ }
    const body = watching
      ? `لقينا الحدث اللي طلبته «${escHtml(best.e.title)}» (${statusAr(best.e.status)}). فعّلنا لك التنبيه، وإذا رجعت المقاعد يوصلك إيميل مباشرة.`
      : `لقينا الحدث اللي طلبته «${escHtml(best.e.title)}» (${statusAr(best.e.status)}). تنبيهك الحالي مشغول بفعالية ثانية في الخطة المجانية، افتح الحدث وفعّل التنبيه بضغطة.`;
    const pushed = await pushToEmail(r.email, 'لقينا الحدث اللي طلبته', `${best.e.title} — ${statusAr(best.e.status)}`, `${SITE()}/event/${best.e.id}`, best.e.id);
    const mailed = await sendMail(r.email, 'لقينا الحدث اللي طلبته · SeatX', mailHtml('لقينا الحدث اللي طلبته', body, `${SITE()}/event/${best.e.id}`, 'افتح الحدث'));
    const ok = mailed || pushed;
    // If the mail could not go out, put the request back so the next pass retries (the alert row is idempotent).
    await pool.query(`UPDATE event_requests SET status=$2 WHERE id=$1`, [r.id, ok ? 'notified' : 'pending']);
    done++;
  }
  return done;
}

// 2) Queue Mode: a different official path to the same event, told once per event.
export async function notifyQueueAlternatives(): Promise<number> {
  let sent = 0;
  const evs = (await pool.query(`SELECT id, title, event_url, status, source_name FROM events WHERE ${notDemoSql('title')} ORDER BY id DESC LIMIT 500`)).rows;
  const rows = (await pool.query(`SELECT * FROM queue_watch WHERE created_at > NOW() - INTERVAL '30 days' ORDER BY id LIMIT 200`)).rows;
  for (const q of rows) {
    const told = new Set(String(q.alt_notified_event_ids || '').split(',').filter(Boolean));
    const cands = evs.filter((e: any) =>
      !told.has(String(e.id)) && isMatch(q.event_name, e.title) &&
      !(q.queue_url && e.event_url && String(q.queue_url).split('?')[0] === String(e.event_url).split('?')[0]) &&
      (e.status === 'available' || e.status === 'maybe_available'));
    if (!cands.length) continue;
    const e = cands[0];
    const claim = await pool.query(
      `UPDATE queue_watch SET alt_notified_event_ids = COALESCE(alt_notified_event_ids,'') || $2, last_alt_notified_at=NOW()
        WHERE id=$1 AND COALESCE(alt_notified_event_ids,'') NOT LIKE $3 RETURNING id`,
      [q.id, e.id + ',', '%' + e.id + ',%']);
    if (!claim.rows[0]) continue;
    const body = `ظهر مسار رسمي ثاني لنفس الحدث اللي أنت منتظره: «${escHtml(e.title)}»${e.source_name ? ' على ' + escHtml(e.source_name) : ''} — الحالة الحين: ${statusAr(e.status)}. هذا ما يغيّر رقمك في الكيو، بس يمكن تحجز من هنا مباشرة.`;
    const pushed = await pushToEmail(q.email, 'ظهر مسار رسمي ثاني لحدثك', `${e.title} — ${statusAr(e.status)}`, e.event_url || `${SITE()}/event/${e.id}`, e.id);
    const mailed = await sendMail(q.email, 'ظهر مسار رسمي ثاني لحدثك · SeatX', mailHtml('مسار رسمي ثاني لنفس الحدث', body, e.event_url || `${SITE()}/event/${e.id}`, 'افتح المصدر الرسمي'));
    const ok = mailed || pushed;
    if (!ok) await pool.query(`UPDATE queue_watch SET alt_notified_event_ids = REPLACE(COALESCE(alt_notified_event_ids,''), $2, '') WHERE id=$1`, [q.id, e.id + ',']);
    else sent++;
  }
  return sent;
}

// What we can honestly tell a Queue Mode user the moment they submit:
// the real events we already watch under the same name (other official paths) + their live status.
export async function findAlternativesNow(eventName: string, queueUrl: string | null): Promise<Array<{ id: number; title: string; status: string; source: string | null; url: string }>> {
  const evs = (await pool.query(`SELECT id, title, event_url, status, source_name FROM events WHERE ${notDemoSql('title')} ORDER BY id DESC LIMIT 500`)).rows;
  return evs
    .filter((e: any) => isMatch(eventName, e.title) && !(queueUrl && e.event_url && queueUrl.split('?')[0] === String(e.event_url).split('?')[0]))
    .slice(0, 3)
    .map((e: any) => ({ id: e.id, title: e.title, status: e.status || 'unavailable', source: e.source_name || null, url: `${SITE()}/event/${e.id}` }));
}

export async function runRequestMatcherPass(): Promise<void> {
  try { await matchEventRequests(); } catch (e: any) { console.error('[matcher] requests failed:', e?.message); }
  try { await notifyQueueAlternatives(); } catch (e: any) { console.error('[matcher] queue failed:', e?.message); }
}
