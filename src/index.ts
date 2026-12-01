import { parseAlertPrefs } from './alert-prefs';
import { getReturnInsight } from './returns';
import { sendWelcomeOnce, runTrialReminders } from './lifecycle';
import express, { Request, Response } from 'express';
import { POSTHOG_TAG } from './posthog';
import { createHash, timingSafeEqual } from 'crypto';
import { pool, setupDB, getActiveEventCount, notDemoSql, isDemoTitle } from './db';
import { runMonitorCycle } from './monitor';
import { getActivityFeed, logActivity } from './feed';
import { tickerMessages, countDistinctEvents } from './feed-distinct';
import { getPublicConfig } from './push';
import { parseRefCode, referralFriendDays, referralTotalDays, referralProgressLine, referralShareText } from './referral-policy';
import { qualifyReferral } from './referral';
import { registerLegal } from './legal';
import { maxActiveEvents, isProActive } from './plans';
import { registerBilling, registerBillingWebhook, billingEnabled } from './billing';
import { registerAccountActions } from './account-actions';
import { findAlternativesNow, runRequestMatcherPass } from './request-matcher';

const app = express();
registerBillingWebhook(app); // raw body for Stripe signature, must precede express.json()
app.use(express.json({ limit: '64kb' }));

// Canonical site origin for SEO (all canonical/og/sitemap URLs use this).
const SITE_URL = (process.env.PUBLIC_BASE_URL || 'https://www.seatx.space').replace(/\/$/, '');

// SEO/GEO: shared share-image + FAQ (rendered visibly on the landing AND emitted as FAQPage JSON-LD).
const OG_IMAGE = SITE_URL + '/og.png';
const SEO_FAQ: Array<[string, string]> = [
  ['وش هو SeatX؟', 'SeatX خدمة تنبيهات فورية لتذاكر المباريات والحفلات والفعاليات في السعودية. يراقب المصادر الرسمية وينبّهك لحظة رجوع المقاعد إذا نفدت التذاكر.'],
  ['كيف يشتغل تنبيه رجوع التذاكر؟', 'تختار الحدث وتفعّل التنبيه ببريدك أو بالإشعارات. SeatX يراقب المصادر الرسمية (مثل webook وتكت ماستر) وإذا ظهرت مقاعد متاحة يوصلك تنبيه فوري، وتكمّل الحجز بنفسك من المصدر الرسمي.'],
  ['هل SeatX يبيع تذاكر؟', 'لا. SeatX ما يبيع ولا يعيد بيع التذاكر. يبيع السرعة والأولوية في التنبيه، والشراء يتم من المصدر الرسمي.'],
  ['هل SeatX يتجاوز طابور الانتظار؟', 'لا. SeatX لا يتجاوز الطوابير ولا يحجز عنك. دوره إنه يخبرك بسرعة إذا رجعت مقاعد.'],
  ['هل فيه وقت مضمون لرجوع التذاكر؟', 'لا. ما فيه وقت أو ضمان لرجوع التذاكر، لكن SeatX يراقب باستمرار وينبّهك لحظة ما يرجع شي.'],
  ['كم سعر SeatX؟', 'فيه تجربة مجانية 7 أيام. بعدها خطة الأولوية بسعر المؤسسين 9 دولار شهريًا لأول 1000 مشترك (بعدها 19 دولار) أو 90 دولار تُدفع مرة وحدة بالسنة، ووصول مدى الحياة بـ 199 دولار دفعة واحدة لأول 100.'],
  ['كيف ألغي اشتراكي أو أحذف بياناتي؟', 'من تبويب «حسابي» اضغط «إدارة حسابي»، نرسل لك رابط على إيميلك (يشتغل 30 دقيقة) وتقدر منه تنزّل بياناتك، تلغي اشتراكك، أو تحذف حسابك نهائيًا.'],
  ['وش يصير لو ما عندي رابط الحدث؟', 'اكتب اسم الحدث في «ما عندي رابط». كل 10 دقايق نطابق الاسم مع الأحداث اللي نراقبها فعلًا، ولو لقيناه نفعّل لك التنبيه ويوصلك إشعار على الجوال (إذا فعّلته) وإيميل. إذا ما فيه حدث مطابق ما نرسل لك شي.'],
  ['أنا داخل الكيو، وش يسوي SeatX؟', 'ما يقدّمك في الطابور ولا يتجاوزه. يوريك مسارات رسمية ثانية نراقبها لنفس الحدث مع حالتها، وينبّهك بإشعار وإيميل إذا ظهر مسار ثاني، ويعرض نمط رجوع التذاكر الحقيقي لما تتجمع بيانات كافية.'],
  ['هل أقدر أتابع أكثر من فعالية؟', 'نعم. المجاني فعالية وحدة بفحص أبطأ، والتجربة وPro ومدى الحياة يتابعون عدة فعاليات بنفس الوقت بأولوية فحص أعلى.'],
  ['كيف أبدأ؟', 'افتح seatx.space، اختر الحدث اللي تبغاه أو أضف حدثك، وفعّل التنبيه ببريدك. التجربة المجانية تبدأ تلقائيًا.'],
];
const faqLdBlock = () => ({
  '@type': 'FAQPage',
  mainEntity: SEO_FAQ.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })),
});

// Canonical-host handling for SEO. The bare apex (seatx.space) currently points
// at a parking IP; if/when its DNS is pointed here, 301 it to www so Google sees
// one canonical host. The railway.app domain stays reachable (for testing) but
// is marked noindex so it never competes with www in the index. Canonical <link>
// tags on every page are the primary signal regardless.
app.use((req, res, next) => {
  const host = String(req.headers.host || '').toLowerCase();
  if (host === 'seatx.space') return res.redirect(301, SITE_URL + req.originalUrl);
  if (host.includes('railway.app')) res.set('X-Robots-Tag', 'noindex');
  next();
});

// Static assets (PWA icons, favicon) from public/. Long cache — filenames are stable.
app.use(express.static('public', { maxAge: '30d' }));

// FanX by SeatX — World Cup 2026 decision radar. Strictly env-gated. When
// FANX_ENABLED is not 'true', the router is not mounted and the module tree
// is not loaded — zero effect on SeatX. All FanX routes live under /fanx/*.
if (process.env.FANX_ENABLED === 'true') {
  // Lazy require so FanX code never executes when the flag is off.
  const { createFanxRouter } = require('./fanx/routes');
  app.use('/fanx', createFanxRouter());
  console.log('[startup] FanX enabled — routes mounted at /fanx');
}

// =============================================================================
// VALIDATION HELPERS
// =============================================================================
function isValidUrl(u: unknown): u is string {
  if (typeof u !== 'string' || u.length > 2000) return false;
  try {
    const p = new URL(u);
    return p.protocol === 'http:' || p.protocol === 'https:';
  } catch {
    return false;
  }
}

// Normalize a user-pasted link. Prepends https:// when the protocol is
// missing (real users paste "webook.com/..." all the time) and returns the
// canonical href, or null if it still isn't a valid http(s) URL. This is the
// server-side half of the fix for the false "invalid link" rejection.
function normalizeUrl(u: unknown): string | null {
  if (typeof u !== 'string') return null;
  let s = u.trim();
  if (!s || s.length > 2000) return null;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  try {
    const p = new URL(s);
    if (p.protocol === 'http:' || p.protocol === 'https:') return p.href;
  } catch { /* fall through */ }
  return null;
}

function isValidTitle(t: unknown): t is string {
  if (typeof t !== 'string') return false;
  const trimmed = t.trim();
  return trimmed.length >= 1 && trimmed.length <= 200;
}

function isValidEmail(e: unknown): e is string {
  return typeof e === 'string'
    && e.length <= 254
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
}

// Hash email for use in rate-limit keys + abuse logs. We never log raw emails
// (privacy); the truncated SHA1 is enough to correlate events without exposing
// the address. Lowercased + trimmed so the same email maps to one bucket.
function hashEmail(e: string): string {
  return createHash('sha1').update(e.toLowerCase().trim()).digest('hex').slice(0, 12);
}

// Allowed ticket vendor domains. Env-driven via ALLOWED_TICKET_DOMAINS so we
// can widen the list without redeploy. Suffix match: 'webook.com' matches
// 'webook.com' and 'sa.webook.com'. Anything outside this list is rejected at
// /api/events — this is the strongest single anti-abuse measure (kills fake
// event spam AND prevents SSRF-style outbound scraping of arbitrary URLs).
const TICKET_DOMAINS: string[] = (process.env.ALLOWED_TICKET_DOMAINS ||
  'webook.com,ticketmaster.sa,ticketmaster.com,platinumlist.net,eventbrite.com,ticketmx.com,coca-cola-arena.com')
  .split(',').map(d => d.trim().toLowerCase()).filter(Boolean);

function isAllowedTicketDomain(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return TICKET_DOMAINS.some(d => host === d || host.endsWith('.' + d));
  } catch {
    return false;
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Constant-time string compare for the admin token (avoids leaking length/timing
// beyond the length pre-check the caller already does). Returns false on any
// mismatch or error rather than throwing.
function timingSafeEqualStr(a: string, b: string): boolean {
  try {
    const ba = Buffer.from(a); const bb = Buffer.from(b);
    if (ba.length !== bb.length) return false;
    return timingSafeEqual(ba, bb);
  } catch { return false; }
}

// =============================================================================
// RATE LIMITER (in-memory, per IP+route)
// =============================================================================
const rateMap = new Map<string, { count: number; resetAt: number }>();

function rateLimit(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const entry = rateMap.get(key);
  if (!entry || now > entry.resetAt) {
    rateMap.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= max) return false;
  entry.count++;
  return true;
}

const rateCleanup = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateMap) if (now > v.resetAt) rateMap.delete(k);
}, 60000);
rateCleanup.unref?.();

function getIP(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  const raw = (Array.isArray(fwd) ? fwd[0] : fwd) || req.socket?.remoteAddress || 'unknown';
  return raw.toString().split(',')[0].trim();
}

// =============================================================================
// DEMAND HELPERS
// =============================================================================
function getDemandColor(band: string): string {
  if (band === 'very_high') return '#ef4444';
  if (band === 'high') return '#f97316';
  if (band === 'medium') return '#eab308';
  return '#a3e635';
}

function getDemandLabel(band: string, lang: 'en' | 'ar'): string {
  if (lang === 'ar') {
    if (band === 'very_high') return '🔥 ملتهب';
    if (band === 'high') return '⚡ طلب مرتفع';
    if (band === 'medium') return '👀 يرتفع';
    return '○ هادئ';
  }
  if (band === 'very_high') return '🔥 On Fire';
  if (band === 'high') return '⚡ High Demand';
  if (band === 'medium') return '👀 Picking Up';
  return '○ Watching';
}

// =============================================================================
// CARD RENDERER (server-side, English by default; client re-renders on lang switch)
// =============================================================================
function renderEventCard(e: any): string {
  const band: string = e.demand_band || 'low';
  const score: number = e.demand_score || 0;
  const status: string = e.status || 'unavailable';
  const statusClass = status === 'available'
    ? 'csb-available'
    : status === 'maybe_available' ? 'csb-maybe' : 'csb-unavailable';
  const statusLabel = status === 'available'
    ? '⚡ Available'
    : status === 'maybe_available' ? '👀 Maybe' : '○ Watching';
  const cardClass = (band === 'very_high' || band === 'high')
    ? 'ecard hot-card'
    : band === 'medium' ? 'ecard warm-card' : 'ecard';
  const scoreColor = score >= 80 ? '#ef4444'
    : score >= 55 ? '#f97316'
    : score >= 30 ? '#eab308' : '#a3e635';
  const demandLabel = getDemandLabel(band, 'en');
  const demandTagClass = 'cdt-' + band;
  const fomoText = band === 'very_high'
    ? '🔥 Selling fast — high demand'
    : band === 'high' ? '⚡ People joining right now'
    : band === 'medium' ? '👀 Demand picking up' : '';
  const safeTitle = escapeHtml(e.title || '');
  const safeUrl = escapeHtml(e.event_url || '');
  const sourcePart = e.source_name
    ? `<div class="card-source">${escapeHtml(e.source_name)}</div>`
    : '';
  const metaPart = (e.event_date || e.location)
    ? `<div class="card-meta-row">${e.event_date ? `<div class="card-meta-item">📅 ${escapeHtml(e.event_date)}</div>` : ''}${e.location ? `<div class="card-meta-item">📍 ${escapeHtml(e.location)}</div>` : ''}</div>`
    : '';
  const imgSection = e.hero_image
    ? `<div class="card-img"><img src="${escapeHtml(e.hero_image)}" alt="${safeTitle}" loading="lazy" onerror="this.parentNode.innerHTML='<div class=card-img-fallback><div class=card-img-icon>🎫</div></div>'"/><div class="card-overlay"></div>${sourcePart}<div class="card-status-badge ${statusClass}">${statusLabel}</div></div>`
    : `<div class="card-img" style="background:linear-gradient(135deg,#0d1117,#1a1f2e);display:flex;align-items:center;justify-content:center;flex-direction:column;gap:8px">${sourcePart}<div style="font-size:11px;font-weight:700;color:rgba(163,230,53,.6);font-family:var(--mono);text-transform:uppercase;letter-spacing:.15em">LIVE EVENT</div><div style="font-size:15px;font-weight:800;color:#fff;text-align:center;padding:0 16px;line-height:1.3">${safeTitle}</div><div style="width:40px;height:2px;background:rgba(163,230,53,.4);border-radius:2px"></div><div class="card-status-badge ${statusClass}">${statusLabel}</div></div>`;

  return `
  <div class="${cardClass}">
    ${imgSection}
    <div class="card-body">
      <div class="card-demand-row">
        <div class="card-demand-tag ${demandTagClass}">${demandLabel}</div>
        <div class="card-watchers">👥 ${e.watchers_count || 0} <span class="watching-label">watching</span>${(band === 'very_high' || band === 'high') ? ' · <span style="color:#fb923c" class="spiking-label">Spiking</span>' : ''}</div>
      </div>
      ${e.recent_transition_count > 0 ? `<div style="font-size:10px;color:var(--lime);margin-bottom:6px">⚡ ${e.recent_transition_count} availability changes detected</div>` : ''}
      ${fomoText ? `<div class="card-fomo">${fomoText}</div>` : ''}
      <div class="card-title">${safeTitle}</div>
      <div class="card-url">${safeUrl}</div>
      ${metaPart}
      <div class="card-score-row"><div class="score-track"><div class="score-fill" data-score="${score}" style="width:0%;background:${scoreColor}"></div></div><div class="score-val">${score}</div></div>
      <div class="card-check-row"><div class="check-label"><div class="check-dot"></div><span class="cdl">Next check</span></div><div class="check-timer cdv">0:15</div></div>
      <div class="card-sub-row">
        <input class="card-email" id="em-${e.id}" placeholder="your@email.com" type="email" autocomplete="email"/>
        <button class="card-alert-btn" onclick="subscribe(${e.id},this)">Get Alert</button>
        <button class="card-share-btn" onclick="event.stopPropagation();openShareModal(${e.id})" title="Share" aria-label="Share">↗</button>
      </div>
    </div>
  </div>`;
}

// =============================================================================
// TRENDING CARD (compact, app-like — for the Trending tab)
// =============================================================================
function renderTrendingCard(e: any): string {
  const band: string = e.demand_band || 'low';
  const cardClass = (band === 'very_high' || band === 'high')
    ? 'tcard tcard-hot'
    : band === 'medium' ? 'tcard tcard-warm' : 'tcard';
  const heatLabel = band === 'very_high' ? '🔥 طلب مرتفع جداً'
    : band === 'high'   ? '⚡ طلب مرتفع'
    : band === 'medium' ? '👀 يرتفع الطلب'
    : '○ قيد المراقبة';
  const watchers = e.watchers_count || 0;
  const watchersStr = watchers >= 1000
    ? (Math.round(watchers / 100) / 10).toFixed(1).replace(/\.0$/, '') + 'K'
    : String(watchers);
  const safeTitle = escapeHtml(e.title || '');
  const cat = e.source_name ? escapeHtml(e.source_name) : 'فعالية مباشرة';
  const url = escapeHtml(e.event_url || '#');
  const thumb = e.hero_image
    ? `<img src="${escapeHtml(e.hero_image)}" alt="${safeTitle}" loading="lazy" onerror="this.parentNode.innerHTML='<div class=tcard-thumb-fallback>🎫</div>'"/>`
    : `<div class="tcard-thumb-fallback">🎫</div>`;
  return `
  <a class="${cardClass}" href="${url}" target="_blank" rel="noopener">
    <div class="tcard-thumb">${thumb}</div>
    <div class="tcard-body">
      <div class="tcard-title">${safeTitle}</div>
      <div class="tcard-cat">${cat}</div>
      <div class="tcard-heat heat-${band}">${heatLabel}</div>
    </div>
    <div class="tcard-meta">
      <div class="tcard-watchers"><em>${watchersStr}</em> يراقبون</div>
    </div>
  </a>`;
}

// =============================================================================
// MIX DESIGN (B board + A ticket) — approved by Ali 28 Nov 2026.
// Server-rendered ticket rows. Real events only; no counts on trending.
// =============================================================================
const AR_TITLE_MAP: [RegExp, string][] = [
  [/\bAl[- ]?Nassr\b/gi, 'النصر'], [/\bAl[- ]?Hilal\b/gi, 'الهلال'],
  [/\bAl[- ]?Ittihad\b/gi, 'الاتحاد'], [/\bAl[- ]?Ahli\b/gi, 'الأهلي'],
  [/\bAl[- ]?Qadsiah\b/gi, 'القادسية'], [/\bAl[- ]?Shabab\b/gi, 'الشباب'],
  [/\bAl[- ]?Ettifaq\b/gi, 'الاتفاق'], [/\bAl[- ]?Taawoun\b/gi, 'التعاون'],
  [/\bRiyadh Season\b/gi, 'موسم الرياض'], [/\bBoulevard World\b/gi, 'بوليفارد وورلد'],
  [/\bBoulevard City\b/gi, 'بوليفارد سيتي'], [/\s+vs\.?\s+/gi, ' × '],
];
function arTitle(t: string): string {
  let s = String(t || '');
  for (const [re, ar] of AR_TITLE_MAP) s = s.replace(re, ar);
  return s;
}
const AR_MONTHS = ['يناير','فبراير','مارس','أبريل','مايو','يونيو','يوليو','أغسطس','سبتمبر','أكتوبر','نوفمبر','ديسمبر'];
const EN_MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const TICKET_SVG = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8a2 2 0 0 0 2-2h14a2 2 0 0 0 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 0-2 2H5a2 2 0 0 0-2-2v-2a2 2 0 0 0 0-4z"/><path d="M14 6v12" stroke-dasharray="2 2"/></svg>';
function xDateBox(raw: string | null | undefined): string {
  const str = String(raw || '').trim();
  // Date-only values (e.g. "2026-11-29") show day + month, never an invented time.
  const dOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (dOnly) {
    const mi = parseInt(dOnly[2], 10) - 1;
    if (mi >= 0 && mi < 12) return `<div class="x-date"><b>${parseInt(dOnly[3], 10)}</b><span data-en="${EN_MONTHS[mi]}">${AR_MONTHS[mi]}</span></div>`;
  }
  const d = str ? new Date(str) : null;
  if (!d || isNaN(d.getTime())) return `<div class="x-date x-date-i">${TICKET_SVG}</div>`;
  const hasTime = /\d:\d/.test(str);
  const r = new Date(d.getTime() + 3 * 3600_000); // Riyadh (UTC+3, no DST)
  const time = hasTime ? `<em>${String(r.getUTCHours()).padStart(2, '0')}:${String(r.getUTCMinutes()).padStart(2, '0')}</em>` : '';
  return `<div class="x-date"><b>${r.getUTCDate()}</b><span data-en="${EN_MONTHS[r.getUTCMonth()]}">${AR_MONTHS[r.getUTCMonth()]}</span>${time}</div>`;
}
const X_CATS: [string, string, string][] = [
  ['any', 'أي فئة', 'Any category'], ['vip', 'VIP', 'VIP'], ['premium', 'بريميوم', 'Premium'],
  ['cat1', 'الفئة الأولى', 'Category 1'], ['cat2', 'الفئة الثانية', 'Category 2'],
  ['cat3', 'الفئة الثالثة', 'Category 3'], ['family', 'العائلات', 'Family'],
];
function xPrefsFields(idSfx: string): string {
  return `<div class="x-prefs">
      <label class="x-lbl" for="cat-${idSfx}" data-en="Seat category">درجة المقاعد</label>
      <select class="x-in" id="cat-${idSfx}">${X_CATS.map(([v, ar, en]) => `<option value="${v}" data-en="${en}">${ar}</option>`).join('')}</select>
      <label class="x-lbl" for="max-${idSfx}" data-en="Max price per ticket (SAR, optional)">أعلى سعر للتذكرة بالريال (اختياري)</label>
      <input class="x-in" id="max-${idSfx}" type="text" inputmode="numeric" maxlength="6" placeholder="مثال: 300" data-en-ph="e.g. 300"/>
    </div>`;
}
function renderTicketRow(e: any, pfx: string, rank?: number): string {
  const st = e.status === 'available' ? 'open' : e.status === 'maybe_available' ? 'maybe' : 'sold';
  const stAr = st === 'open' ? 'مقاعد متاحة الآن' : st === 'maybe' ? 'ممكن ترجع · غير مؤكّد' : 'نفدت · نراقب رجوعها';
  const stEn = st === 'open' ? 'Seats available now' : st === 'maybe' ? 'Might return · unconfirmed' : 'Sold out · watching for returns';
  const title = String(e.title || '');
  const where = [e.location ? escapeHtml(e.location) : ''].filter(Boolean).join(' · ');
  const src = e.source_name ? `<small>${escapeHtml(e.source_name)}</small>` : '';
  const sfx = `${pfx}-${e.id}`;
  const band = e.demand_band || 'low';
  const heat = band === 'very_high' || band === 'high' ? 3 : band === 'medium' ? 2 : 1;
  const heatAr = heat === 3 ? 'طلب عالي' : heat === 2 ? 'طلب متوسط' : 'طلب هادئ';
  const heatEn = heat === 3 ? 'High demand' : heat === 2 ? 'Medium demand' : 'Calm demand';
  const lead = rank != null
    ? `<div class="x-lead"><i class="x-rk">#${String(rank).padStart(2, '0')}</i>${xDateBox(e.event_date)}</div>`
    : xDateBox(e.event_date);
  const stub = st === 'open'
    ? `<a class="x-act" href="${escapeHtml(e.event_url || '#')}" target="_blank" rel="noopener"><span data-en="Book on the official site">احجز من المصدر الرسمي</span> ↗</a>`
    : `<button type="button" class="x-act" onclick="xOpen('${sfx}')"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg><span data-en="Alert me">نبّهني</span></button>
    <div class="x-drawer"><div><div class="x-d-in">
      <label class="x-lbl" for="em-${sfx}" data-en="Your email for the alert">بريدك للتنبيه</label>
      <div class="x-mail"><input class="x-in" type="email" id="em-${sfx}" placeholder="your@email.com" autocomplete="email"/><button type="button" onclick="xSub(${e.id},'${sfx}')" data-en="Turn on">فعّل</button></div>
      ${xPrefsFields(sfx)}
      <p class="x-note" data-en="One alert by email (plus a phone notification where available).">تنبيه واحد على إيميلك (+ إشعار الجوال إذا متاح).</p>
      <p class="x-err" id="err-${sfx}"></p>
    </div></div></div>
    <div class="x-on"><span class="x-stamp">ON</span><div class="x-on-t"><b data-en="Alert is on">التنبيه شغّال</b><span data-en="We email you the moment seats return.">نرسل لك أول ما ترجع المقاعد.</span></div></div>`;
  return `<div class="x-tk s-${st}" data-st="${st}">
  <div class="x-main">${lead}
    <div class="x-body">
      <div class="x-status"><i></i><span data-en="${stEn}">${stAr}</span></div>
      <h3 data-en="${escapeHtml(title)}">${escapeHtml(arTitle(title))}</h3>
      ${(where || src) ? `<div class="x-where">${where}${src}</div>` : ''}
      ${rank != null ? `<div class="x-heat x-h${heat}"><u><i></i><i></i><i></i></u><span data-en="${heatEn}">${heatAr}</span></div>` : ''}
    </div>
  </div>
  <div class="x-perf"></div>
  <div class="x-stub" id="stub-${sfx}">${stub}</div>
</div>`;
}

// =============================================================================
// HOME PAGE HTML
// =============================================================================
function getHTML(events: any[], feed: any[], alerts24h: number = 0, watchersDistinct: number | null = null): string {
  const ej = JSON.stringify(events).replace(/</g, '\\u003c');
  const fj = JSON.stringify(feed).replace(/</g, '\\u003c');
  // FanX secondary entry only renders when FanX is live (avoids a dead link).
  const fanxOn = process.env.FANX_ENABLED === 'true';

  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>SeatX — تنبيه رجوع تذاكر المباريات والفعاليات في السعودية</title>
<meta name="description" content="SeatX يراقب المصادر الرسمية وينبّهك لحظة رجوع مقاعد المباريات والحفلات في السعودية قبل غيرك. جرّب 7 أيام مجانًا."/>
<link rel="canonical" href="${SITE_URL}/"/>
<meta name="robots" content="index,follow,max-image-preview:large"/>
<link rel="manifest" href="/manifest.webmanifest"/>
<meta name="theme-color" content="#0a0e14"/>
<link rel="icon" href="/favicon.ico" sizes="any"/>
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png"/>
<link rel="apple-touch-icon" href="/apple-touch-icon.png"/>
<meta name="mobile-web-app-capable" content="yes"/>
<meta name="apple-mobile-web-app-capable" content="yes"/>
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"/>
<meta name="apple-mobile-web-app-title" content="SeatX"/>
<meta property="og:type" content="website"/>
<meta property="og:site_name" content="SeatX"/>
<meta property="og:title" content="SeatX — تنبيه رجوع تذاكر المباريات والفعاليات في السعودية"/>
<meta property="og:image" content="${OG_IMAGE}"/>
<meta property="og:image:width" content="1200"/>
<meta property="og:image:height" content="630"/>
<meta property="og:image:alt" content="SeatX — تنبيه رجوع تذاكر المباريات في السعودية"/>
<link rel="alternate" type="text/plain" href="${SITE_URL}/llms.txt" title="llms.txt"/>
<meta property="og:description" content="اعرف لحظة رجوع المقاعد قبل أي شخص. تنبيهات فورية لتذاكر المباريات والحفلات والفعاليات في السعودية."/>
<meta property="og:url" content="${SITE_URL}/"/>
<meta property="og:locale" content="ar_SA"/>
<meta property="og:locale:alternate" content="en_US"/>
<meta name="twitter:card" content="summary_large_image"/>
<meta name="twitter:title" content="SeatX — تنبيه رجوع تذاكر المباريات والفعاليات في السعودية"/>
<meta name="twitter:image" content="${OG_IMAGE}"/>
<meta name="twitter:description" content="اعرف لحظة رجوع المقاعد قبل أي شخص. تنبيهات فورية للتذاكر في السعودية."/>
<script type="application/ld+json">${JSON.stringify({
  '@context': 'https://schema.org',
  '@graph': [
    { '@type': 'Organization', '@id': SITE_URL + '/#org', name: 'SeatX', url: SITE_URL + '/',
      description: 'تنبيهات فورية لرجوع تذاكر المباريات والحفلات والفعاليات في السعودية.',
      areaServed: 'SA' },
    { '@type': 'WebSite', '@id': SITE_URL + '/#site', name: 'SeatX', url: SITE_URL + '/',
      inLanguage: 'ar', publisher: { '@id': SITE_URL + '/#org' } },
    { '@type': 'WebApplication', '@id': SITE_URL + '/#app', name: 'SeatX', url: SITE_URL + '/', inLanguage: 'ar',
      applicationCategory: 'UtilitiesApplication', operatingSystem: 'Web',
      description: 'تنبيهات فورية لرجوع تذاكر المباريات والحفلات والفعاليات في السعودية من المصادر الرسمية.',
      publisher: { '@id': SITE_URL + '/#org' },
      offers: [
        { '@type': 'Offer', name: 'تجربة مجانية 7 أيام', price: '0', priceCurrency: 'USD', url: SITE_URL + '/' },
        { '@type': 'Offer', name: 'الأولوية — سعر المؤسسين شهريًا (أول 1000)', price: '9', priceCurrency: 'USD', url: SITE_URL + '/' },
        { '@type': 'Offer', name: 'وصول مدى الحياة (أول 100)', price: '199', priceCurrency: 'USD', url: SITE_URL + '/' },
      ] },
    faqLdBlock()
  ]
})}</script>
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:ital,opsz,wght@0,9..40,300;0,9..40,400;0,9..40,500;0,9..40,600;0,9..40,700;0,9..40,800;0,9..40,900;1,9..40,400&family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans+Arabic:wght@300;400;500;600;700&display=swap" rel="stylesheet"/>
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
/* ─── GLOBAL TAP/LINK DEFAULTS ────────────────────────────────────
   Fix sources of mobile interaction breakage:
   - <a> with no explicit color → browser default purple on :visited
   - 300ms tap delay on iOS without touch-action
   - default gray tap-flash overlay
   - SVG inside buttons capturing clicks (Safari quirk)
*/
a{color:inherit;text-decoration:none}
a:visited{color:inherit}
button,a,input,select,textarea{-webkit-tap-highlight-color:rgba(163,230,53,.18)}
button,a,[role=button]{touch-action:manipulation;cursor:pointer}
button svg,a svg{pointer-events:none}
:root{
  --bg:#080a0e;
  --bg2:#0d1018;
  --bg3:#121620;
  --lime:#a3e635;
  --lime2:#bef264;
  --lime-dim:rgba(163,230,53,.12);
  --orange:#f97316;
  --red:#ef4444;
  --border:rgba(255,255,255,.07);
  --border2:rgba(255,255,255,.12);
  --muted:#52525b;
  --muted2:#71717a;
  --muted3:#a1a1aa;
  --mono:'IBM Plex Mono',monospace;
}
html{scroll-behavior:smooth}
body{background:var(--bg);color:#f4f4f5;-webkit-font-smoothing:antialiased;min-height:100vh;overflow-x:hidden}
body.en{font-family:'DM Sans',sans-serif}
body.ar{font-family:'IBM Plex Sans Arabic',sans-serif}
body::before{content:'';position:fixed;inset:0;background-image:url("data:image/svg+xml,%3Csvg viewBox='0 0 256 256' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='noise'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23noise)' opacity='0.03'/%3E%3C/svg%3E");pointer-events:none;z-index:0;opacity:.4}
nav{position:sticky;top:0;z-index:100;border-bottom:1px solid var(--border);background:rgba(8,10,14,.88);backdrop-filter:blur(24px);-webkit-backdrop-filter:blur(24px);padding:0 32px;height:56px;display:flex;align-items:center;justify-content:space-between;gap:16px}
.logo{display:flex;align-items:center;gap:10px;text-decoration:none}
.lbox{width:32px;height:32px;border-radius:8px;background:var(--lime-dim);border:1px solid rgba(163,230,53,.2);display:flex;align-items:center;justify-content:center;font-size:16px;font-weight:900;color:var(--lime);font-family:'DM Sans',sans-serif;letter-spacing:-.04em}
.lname{font-size:15px;font-weight:800;color:#fff;font-family:'DM Sans',sans-serif;letter-spacing:-.02em}
.lname em{color:var(--lime);font-style:normal}
.nav-r{display:flex;align-items:center;gap:8px}
.ltog{display:flex;background:rgba(255,255,255,.04);border:1px solid var(--border);border-radius:7px;padding:2px;gap:2px}
.lb{background:none;border:none;border-radius:5px;padding:4px 10px;font-size:11px;font-weight:700;cursor:pointer;color:var(--muted2);font-family:'DM Sans',sans-serif;transition:all .15s;letter-spacing:.03em}
.lb.on{background:var(--lime);color:#000}
.gbtn{background:var(--lime);border:none;border-radius:8px;padding:7px 16px;font-size:13px;font-weight:700;color:#000;cursor:pointer;transition:all .15s;letter-spacing:-.01em;font-family:inherit}
.gbtn:hover{background:var(--lime2);transform:translateY(-1px)}
.obtn{background:none;border:1px solid var(--border2);border-radius:8px;padding:7px 14px;font-size:13px;color:var(--muted3);cursor:pointer;transition:all .15s;font-family:inherit}
.obtn:hover{border-color:rgba(255,255,255,.2);color:#fff}
/* Icon-only variant for top-nav account (docs/design.md §5: no clutter) */
.obtn.obtn-icon{padding:0;width:36px;height:36px;display:flex;align-items:center;justify-content:center;border-radius:9px}
.obtn.obtn-icon svg{width:18px;height:18px;display:block}
.ticker-wrap{border-bottom:1px solid var(--border);background:rgba(163,230,53,.03);overflow:hidden;height:30px;display:flex;align-items:center}
.ticker{display:flex;gap:0;animation:tick 30s linear infinite;white-space:nowrap}
.ticker-item{font-family:var(--mono);font-size:10px;color:var(--muted2);padding:0 24px;border-right:1px solid var(--border);display:flex;align-items:center;gap:6px}
.ticker-item.hot{color:var(--lime)}
.ticker-item.alert{color:var(--orange)}
@keyframes tick{from{transform:translateX(0)}to{transform:translateX(-50%)}}
.hero{max-width:1280px;margin:0 auto;padding:40px 32px 32px;display:grid;grid-template-columns:1fr 420px;gap:48px;align-items:start;position:relative;z-index:1}
.eyebrow-pill{display:inline-flex;align-items:center;gap:6px;background:rgba(163,230,53,.08);border:1px solid rgba(163,230,53,.18);border-radius:100px;padding:4px 12px 4px 8px;font-size:11px;font-weight:600;color:var(--lime);margin-bottom:20px;font-family:var(--mono)}
.pulse-dot{width:6px;height:6px;border-radius:50%;background:var(--lime);animation:pulse 2s infinite}
@keyframes pulse{0%,100%{box-shadow:0 0 0 0 rgba(163,230,53,.5)}50%{box-shadow:0 0 0 5px rgba(163,230,53,0)}}
h1{font-size:clamp(40px,5.5vw,80px);font-weight:900;line-height:.92;letter-spacing:-.04em;color:#fff;margin-bottom:20px}
.ar h1{letter-spacing:0;line-height:1.1}
h1 em{color:var(--lime);font-style:normal;display:block}
.hero-sub{font-size:16px;line-height:1.8;color:var(--muted2);max-width:460px;margin-bottom:28px}
.hero-btns{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:32px}
.hero-btns .gbtn{padding:11px 22px;font-size:14px;border-radius:10px}
.hero-btns .obtn{padding:11px 18px;font-size:14px;border-radius:10px}
.stats-row{display:flex;gap:0;border:1px solid var(--border);border-radius:14px;overflow:hidden;background:rgba(255,255,255,.02)}
.stat-block{flex:1;padding:14px 18px;border-right:1px solid var(--border);position:relative}
.stat-block:last-child{border-right:none}
.stat-label{font-family:var(--mono);font-size:9px;text-transform:uppercase;letter-spacing:.12em;color:var(--muted);margin-bottom:6px}
.stat-val{font-size:22px;font-weight:800;color:#fff;font-family:'DM Sans',sans-serif;line-height:1}
.stat-val span{font-size:12px;font-weight:500;color:var(--lime);margin-left:4px}
.market-panel{background:var(--bg2);border:1px solid var(--border);border-radius:20px;overflow:hidden;position:sticky;top:72px}
.mp-header{padding:16px 20px;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between}
.mp-title{font-size:13px;font-weight:600;color:#fff}
.mp-sub{font-size:11px;color:var(--muted2);margin-top:2px}
.live-badge{display:flex;align-items:center;gap:5px;background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.2);border-radius:100px;padding:3px 9px;font-size:10px;font-weight:700;color:#f87171;font-family:var(--mono)}
.live-dot{width:5px;height:5px;border-radius:50%;background:#f87171;animation:pulse-red 2s infinite}
@keyframes pulse-red{0%,100%{box-shadow:0 0 0 0 rgba(239,68,68,.5)}50%{box-shadow:0 0 0 4px rgba(239,68,68,0)}}
.mp-feed{padding:12px;display:flex;flex-direction:column;gap:6px;min-height:160px;max-height:200px;overflow:hidden}
.feed-item{border-radius:9px;padding:9px 12px;font-size:12px;line-height:1.5;color:#d4d4d8;background:rgba(255,255,255,.03);border:1px solid var(--border);transition:all .3s}
.feed-item.hot{border-color:rgba(163,230,53,.2);background:rgba(163,230,53,.05);color:#e4e4e7}
.feed-item.alert{border-color:rgba(249,115,22,.2);background:rgba(249,115,22,.05)}
.mp-hot{margin:0 12px 12px;border-radius:12px;border:1px solid rgba(163,230,53,.15);background:linear-gradient(135deg,rgba(163,230,53,.06),rgba(163,230,53,.02));padding:14px}
.mp-hot-label{font-family:var(--mono);font-size:9px;text-transform:uppercase;letter-spacing:.15em;color:var(--lime);margin-bottom:8px}
.mp-hot-title{font-size:16px;font-weight:700;color:#fff;margin-bottom:8px}
.mp-hot-meta{display:flex;justify-content:space-between;align-items:center;font-size:11px;color:var(--muted2)}
.demand-bar-wrap{padding:12px 12px 0;margin-bottom:4px}
.demand-bar-label{font-family:var(--mono);font-size:9px;text-transform:uppercase;letter-spacing:.1em;color:var(--muted);margin-bottom:6px;display:flex;justify-content:space-between}
.demand-bar-track{height:3px;background:rgba(255,255,255,.06);border-radius:2px;overflow:hidden}
.demand-bar-fill{height:100%;border-radius:2px;transition:width 1s cubic-bezier(.4,0,.2,1)}
.section{max-width:1280px;margin:0 auto;padding:0 32px 56px;position:relative;z-index:1}
.section-head{display:flex;align-items:flex-end;justify-content:space-between;margin-bottom:24px;gap:12px;flex-wrap:wrap}
.section-eyebrow{font-family:var(--mono);font-size:10px;text-transform:uppercase;letter-spacing:.15em;color:var(--muted);margin-bottom:6px}
.section-title{font-size:clamp(20px,2.5vw,30px);font-weight:800;color:#fff;letter-spacing:-.02em}
.ar .section-title{letter-spacing:0}
.sort-tabs{display:flex;gap:4px;background:rgba(255,255,255,.04);border:1px solid var(--border);border-radius:9px;padding:3px}
.sort-tab{background:none;border:none;border-radius:7px;padding:5px 12px;font-size:11px;font-weight:600;color:var(--muted2);cursor:pointer;font-family:'DM Sans',sans-serif;transition:all .15s}
.sort-tab.on{background:rgba(255,255,255,.08);color:#fff}
.add-form{background:var(--bg2);border:1px solid var(--border);border-radius:18px;padding:24px;max-width:560px;margin:0 auto 56px}
.form-title{font-size:15px;font-weight:700;color:#fff;margin-bottom:3px}
.form-sub{font-size:12px;color:var(--muted2);margin-bottom:18px}
.form-label{display:block;font-family:var(--mono);font-size:9px;text-transform:uppercase;letter-spacing:.12em;color:var(--muted);margin-bottom:5px}
.form-input{width:100%;background:rgba(255,255,255,.04);border:1px solid var(--border);border-radius:10px;padding:10px 14px;font-size:13px;font-family:'DM Sans',sans-serif;color:#fff;outline:none;margin-bottom:12px;transition:border-color .2s}
.form-input::placeholder{color:var(--muted)}
.form-input:focus{border-color:rgba(163,230,53,.35);background:rgba(163,230,53,.03)}
.form-note{text-align:center;font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:10px}
.events-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:16px}
.ecard{border-radius:18px;border:1px solid var(--border);background:var(--bg2);overflow:hidden;transition:all .25s;position:relative;cursor:pointer}
.ecard:hover{border-color:rgba(255,255,255,.14);transform:translateY(-3px);box-shadow:0 20px 40px rgba(0,0,0,.4)}
.ecard.hot-card{border-color:rgba(239,68,68,.2)}
.ecard.hot-card:hover{border-color:rgba(239,68,68,.35)}
.ecard.warm-card{border-color:rgba(249,115,22,.15)}
.ecard.warm-card:hover{border-color:rgba(249,115,22,.3)}
.card-img{height:140px;background:linear-gradient(135deg,#0d1018,#1a1f2e);position:relative;overflow:hidden}
.card-img img{width:100%;height:100%;object-fit:cover;opacity:.7;transition:opacity .3s}
.ecard:hover .card-img img{opacity:.9}
.card-img-fallback{width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,var(--bg3),#1e2435)}
.card-img-icon{font-size:36px;opacity:.3}
.card-overlay{position:absolute;inset:0;background:linear-gradient(to bottom,transparent 40%,rgba(8,10,14,.9))}
.card-source{position:absolute;top:10px;left:10px;background:rgba(0,0,0,.6);backdrop-filter:blur(8px);border:1px solid rgba(255,255,255,.1);border-radius:6px;padding:2px 8px;font-family:var(--mono);font-size:9px;color:var(--muted3);text-transform:uppercase;letter-spacing:.08em}
.card-status-badge{position:absolute;top:10px;right:10px;border-radius:100px;padding:3px 9px;font-size:10px;font-weight:700;font-family:var(--mono)}
.csb-available{background:rgba(163,230,53,.15);border:1px solid rgba(163,230,53,.3);color:var(--lime)}
.csb-maybe{background:rgba(234,179,8,.1);border:1px solid rgba(234,179,8,.25);color:#fbbf24}
.csb-unavailable{background:rgba(255,255,255,.06);border:1px solid var(--border);color:var(--muted2)}
.card-body{padding:16px}
.card-demand-row{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;gap:8px}
.card-demand-tag{display:flex;align-items:center;gap:5px;font-size:11px;font-weight:700;padding:3px 9px;border-radius:100px;white-space:nowrap}
.cdt-very_high{background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.2);color:#f87171}
.cdt-high{background:rgba(249,115,22,.1);border:1px solid rgba(249,115,22,.2);color:#fb923c}
.cdt-medium{background:rgba(234,179,8,.1);border:1px solid rgba(234,179,8,.2);color:#fbbf24}
.cdt-low{background:rgba(255,255,255,.04);border:1px solid var(--border);color:var(--muted2)}
.card-watchers{font-family:var(--mono);font-size:10px;color:var(--muted2);display:flex;align-items:center;gap:4px}
.card-title{font-size:15px;font-weight:700;color:#fff;margin-bottom:4px;line-height:1.3}
.card-url{font-family:var(--mono);font-size:10px;color:var(--muted);margin-bottom:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.card-meta-row{display:flex;gap:12px;margin-bottom:12px;flex-wrap:wrap}
.card-meta-item{font-size:11px;color:var(--muted2);display:flex;align-items:center;gap:4px}
.card-score-row{display:flex;align-items:center;gap:10px;margin-bottom:14px}
.score-track{flex:1;height:4px;background:rgba(255,255,255,.06);border-radius:2px;overflow:hidden}
.score-fill{height:100%;border-radius:2px;transition:width .8s cubic-bezier(.4,0,.2,1)}
.score-val{font-family:var(--mono);font-size:11px;font-weight:600;color:#fff;min-width:28px;text-align:right}
.card-check-row{display:flex;align-items:center;justify-content:space-between;background:rgba(249,115,22,.06);border:1px solid rgba(249,115,22,.12);border-radius:9px;padding:8px 12px;margin-bottom:12px}
.check-label{font-size:11px;color:#fb923c;display:flex;align-items:center;gap:5px;font-weight:600}
.check-dot{width:5px;height:5px;border-radius:50%;background:#fb923c;animation:pulse-o 1.5s infinite}
@keyframes pulse-o{0%,100%{box-shadow:0 0 0 0 rgba(249,115,22,.5)}50%{box-shadow:0 0 0 4px rgba(249,115,22,0)}}
.check-timer{font-family:var(--mono);font-size:13px;font-weight:700;color:#fff}
.card-sub-row{display:flex;gap:6px;align-items:stretch}
.card-email{flex:1;min-width:0;background:rgba(255,255,255,.04);border:1px solid var(--border);border-radius:8px;padding:8px 11px;font-size:12px;font-family:'DM Sans',sans-serif;color:#fff;outline:none;transition:border-color .2s}
.card-email::placeholder{color:var(--muted)}
.card-email:focus{border-color:rgba(163,230,53,.3)}
.card-alert-btn{background:var(--lime-dim);border:1px solid rgba(163,230,53,.2);border-radius:8px;padding:8px 14px;font-size:12px;font-weight:700;color:var(--lime);cursor:pointer;transition:all .2s;white-space:nowrap;font-family:inherit}
.card-alert-btn:hover{background:rgba(163,230,53,.2)}
.card-share-btn{background:rgba(255,255,255,.06);border:1px solid var(--border2);border-radius:8px;padding:8px 11px;font-size:14px;font-weight:700;color:#fff;cursor:pointer;transition:all .2s;font-family:inherit;line-height:1}
.card-share-btn:hover{background:rgba(255,255,255,.12);border-color:rgba(255,255,255,.2)}
.card-fomo{font-size:11px;font-weight:700;color:#fb923c;margin-bottom:8px;display:flex;align-items:center;gap:4px}
.steps-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}
.step-card{border-radius:16px;border:1px solid var(--border);background:rgba(255,255,255,.02);padding:22px;position:relative;overflow:hidden}
.step-card::before{content:attr(data-num);position:absolute;right:16px;top:12px;font-family:var(--mono);font-size:48px;font-weight:900;color:rgba(255,255,255,.03);line-height:1}
.step-icon{color:var(--lime);width:24px;height:24px;margin-bottom:14px}
.step-title{font-size:15px;font-weight:700;color:#fff;margin-bottom:6px}
.step-desc{font-size:12px;line-height:1.75;color:var(--muted2)}
.toast-container{position:fixed;bottom:20px;z-index:500;display:flex;flex-direction:column;gap:8px;pointer-events:none;max-width:320px}
.en .toast-container{right:20px}
.ar .toast-container{left:20px}
.toast{background:rgba(13,16,24,.97);border:1px solid rgba(255,255,255,.1);border-radius:14px;padding:12px 14px;display:flex;align-items:flex-start;gap:10px;box-shadow:0 20px 50px rgba(0,0,0,.7);transform:translateX(110%);transition:transform .4s cubic-bezier(.22,1,.36,1),opacity .3s;opacity:0;pointer-events:all;position:relative;overflow:hidden}
.ar .toast{transform:translateX(-110%)}
.toast.on{transform:translateX(0);opacity:1}
.toast.off{transform:translateX(110%);opacity:0}
.ar .toast.off{transform:translateX(-110%)}
.toast-bar{position:absolute;bottom:0;left:0;height:2px;background:var(--lime);animation:tbar linear forwards}
@keyframes tbar{from{width:100%}to{width:0}}
.toast-icon{font-size:22px;flex-shrink:0;margin-top:1px}
.toast-title{font-size:13px;font-weight:700;color:#fff;margin-bottom:3px}
.toast-sub{font-size:11px;color:var(--muted2);line-height:1.5}
.empty-state{text-align:center;padding:64px 32px;color:var(--muted2)}
.empty-icon{font-size:40px;margin-bottom:14px;opacity:.4}
.empty-title{font-size:16px;font-weight:600;color:#fff;margin-bottom:6px}
.empty-sub{font-size:13px;line-height:1.7}
@keyframes shimmer{0%{background-position:-200% 0}100%{background-position:200% 0}}
.skeleton{background:linear-gradient(90deg,rgba(255,255,255,.04) 25%,rgba(255,255,255,.08) 50%,rgba(255,255,255,.04) 75%);background-size:200% 100%;animation:shimmer 1.5s infinite;border-radius:18px;height:280px;border:1px solid var(--border)}
/* Quick-hero — utility market-access input, not a landing hero.
   docs/design.md §9: ≤80px on iPhone SE. Label hidden by default,
   demo link hidden on mobile. */
.quick-hero{background:transparent;border-bottom:1px solid var(--border);padding:10px 32px}
.qh-inner{max-width:680px;margin:0 auto}
.qh-label{display:none}
.qh-row{display:flex;gap:8px}
.qh-input{flex:1;min-width:0;background:rgba(255,255,255,.04);border:1px solid var(--border2);border-radius:10px;padding:10px 14px;font-size:14px;font-family:'IBM Plex Sans Arabic',sans-serif;color:#fff;outline:none}
.qh-input::placeholder{color:var(--muted)}
.qh-input:focus{border-color:rgba(163,230,53,.35);background:rgba(163,230,53,.03)}
.qh-btn{background:var(--lime);border:none;border-radius:10px;padding:10px 18px;font-size:13px;font-weight:700;color:#000;cursor:pointer;white-space:nowrap;font-family:inherit}
.qh-btn:hover{background:var(--lime2)}
.qh-hint{font-size:11px;color:var(--muted2);margin-top:6px;text-align:center}
.qh-or{font-size:11px;color:var(--muted2);margin-top:6px;text-align:center}
.qh-demo{background:none;border:none;color:var(--muted3);font-size:11px;cursor:pointer;text-decoration:underline;font-family:inherit}
.qh-demo:hover{color:var(--lime)}
#install-bar{display:none;align-items:center;gap:8px;justify-content:center;position:sticky;top:0;z-index:250;background:linear-gradient(90deg,#a3e635,#84cc16);color:#0a0e14;padding:10px 12px;font-weight:700;font-size:13.5px;box-shadow:0 2px 12px rgba(0,0,0,.35)}
#install-bar .ib-txt{flex:1;text-align:center;min-width:0;line-height:1.4}
#install-bar .ib-cta{background:#0a0e14;color:#a3e635;border:none;border-radius:9px;padding:8px 18px;font-weight:800;font-size:13px;cursor:pointer;white-space:nowrap;font-family:inherit;flex-shrink:0}
#install-bar .ib-x{background:transparent;border:none;color:#0a0e14;font-size:20px;line-height:1;cursor:pointer;padding:0 4px;opacity:.55;flex-shrink:0}
@media(max-width:520px){#install-bar{font-size:12px;padding:9px 10px}#install-bar .ib-cta{padding:7px 14px}}
.modal-overlay{position:fixed;inset:0;background:rgba(0,0,0,.7);z-index:300;display:flex;align-items:center;justify-content:center;backdrop-filter:blur(4px);padding:16px}
.modal-box{background:var(--bg2);border:1px solid rgba(163,230,53,.2);border-radius:20px;padding:28px;max-width:420px;width:100%;text-align:center;max-height:85vh;overflow-y:auto}
.modal-title{font-size:20px;font-weight:800;color:#fff;margin-bottom:8px}
.modal-sub{font-size:13px;color:var(--muted2);margin-bottom:18px;line-height:1.6}
.modal-input{width:100%;background:rgba(255,255,255,.04);border:1px solid var(--border);border-radius:10px;padding:11px 14px;font-size:13px;color:#fff;outline:none;margin-bottom:12px;font-family:inherit}
.modal-input:focus{border-color:rgba(163,230,53,.4)}
.modal-skip{background:none;border:none;color:var(--muted2);font-size:12px;cursor:pointer;margin-top:8px;font-family:inherit;text-decoration:underline}
.modal-share-row{display:flex;flex-direction:column;gap:8px;margin:8px 0 0}
.modal-share-btn{display:flex;align-items:center;justify-content:center;gap:8px;padding:12px;border-radius:10px;font-size:14px;font-weight:700;text-decoration:none;border:none;cursor:pointer;font-family:inherit}
.modal-share-btn.whatsapp{background:#25d366;color:#000}
.modal-share-btn.twitter{background:#000;color:#fff;border:1px solid rgba(255,255,255,.15)}
.modal-share-btn.copy{background:rgba(255,255,255,.08);color:#fff}
.modal-alert-list{display:flex;flex-direction:column;gap:8px;margin:12px 0;max-height:320px;overflow-y:auto;text-align:left}
.ar .modal-alert-list{text-align:right}
.modal-alert-item{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 12px;border-radius:10px;background:rgba(255,255,255,.03);border:1px solid var(--border);font-size:13px;color:#e4e4e7}
.modal-alert-item a{color:var(--lime);text-decoration:none;font-size:11px;white-space:nowrap}
.pricing-grid{display:grid;grid-template-columns:1fr 1.3fr;gap:18px;align-items:start;max-width:880px;margin:0 auto}
.why-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;max-width:880px;margin:0 auto}
.why-stat{background:var(--bg2);border:1px solid var(--border);border-radius:16px;padding:22px 20px;text-align:center;position:relative;overflow:hidden}
.why-stat::before{content:'';position:absolute;top:0;left:0;right:0;height:2px;background:linear-gradient(90deg,transparent,var(--lime),transparent);opacity:.6}
.why-stat-val{font-size:36px;font-weight:900;color:#fff;font-family:'DM Sans',sans-serif;line-height:1;margin-bottom:8px}
.why-stat-val em{color:var(--lime);font-style:normal}
.why-stat-label{font-family:var(--mono);font-size:10px;text-transform:uppercase;letter-spacing:.12em;color:var(--muted2)}
.why-pulse{display:inline-flex;align-items:center;gap:6px;font-family:var(--mono);font-size:10px;color:var(--lime);background:rgba(163,230,53,.06);border:1px solid rgba(163,230,53,.18);border-radius:100px;padding:4px 11px;margin-bottom:14px}
.why-pulse::before{content:'';width:6px;height:6px;border-radius:50%;background:var(--lime);animation:pulse 1.8s infinite}
.pricing-card{background:var(--bg2);border:1px solid var(--border);border-radius:18px;padding:24px;position:relative}
.pricing-lifetime{border-color:rgba(163,230,53,.3);background:linear-gradient(135deg,rgba(163,230,53,.06),var(--bg2));padding:28px}
.pc-badge{display:inline-block;background:var(--lime);color:#000;font-size:10px;font-weight:800;padding:3px 10px;border-radius:100px;margin-bottom:12px;font-family:var(--mono);text-transform:uppercase}
.pc-name{font-size:12px;font-weight:700;color:var(--muted3);margin-bottom:8px;text-transform:uppercase;font-family:var(--mono);letter-spacing:.1em}
.ar .pc-name{letter-spacing:0;font-family:'IBM Plex Sans Arabic',sans-serif}
.pc-price{font-size:44px;font-weight:900;color:#fff;font-family:'DM Sans',sans-serif;line-height:1}
.pricing-lifetime .pc-price{color:var(--lime)}
.pc-period{font-size:11px;color:var(--muted2);margin:4px 0 8px}
.per-seg{display:flex;justify-content:center;gap:4px;margin:0 auto 18px;padding:4px;width:max-content;max-width:100%;border:1px solid var(--border);border-radius:999px;background:#0d1018}
.per-seg button{font:inherit;font-size:13px;font-weight:800;padding:9px 18px;border:0;border-radius:999px;background:transparent;color:var(--muted2);cursor:pointer;touch-action:manipulation}
.per-seg button.on{background:var(--lime);color:#080a0e}
.pc-sub{font-size:11px;color:var(--lime);margin-bottom:16px;font-weight:600;line-height:1.5}
.pc-features{margin:16px 0;display:flex;flex-direction:column;gap:8px}
.pc-f{font-size:12px;color:#d4d4d8;display:flex;align-items:center;gap:6px}
.pc-f::before{content:'✓';color:var(--lime);font-weight:800;font-size:10px;flex-shrink:0}
.pc-btn{width:100%;background:rgba(255,255,255,.06);border:1px solid var(--border2);border-radius:10px;padding:11px;font-size:13px;font-weight:700;color:#fff;cursor:pointer;margin-top:8px;transition:all .2s;font-family:inherit}
.pc-btn:hover{background:rgba(255,255,255,.1)}
.pc-btn-lifetime{width:100%;background:var(--lime);border:none;border-radius:10px;padding:12px;font-size:14px;font-weight:800;color:#000;cursor:pointer;margin-top:8px;transition:all .2s;font-family:inherit}
.pc-btn-lifetime:hover{background:var(--lime2);transform:translateY(-1px)}
@media(max-width:800px){.pricing-grid{grid-template-columns:1fr}.why-grid{grid-template-columns:1fr}}
footer{border-top:1px solid var(--border);padding:20px 32px;text-align:center;font-family:var(--mono);font-size:10px;color:var(--muted);letter-spacing:.05em;position:relative;z-index:1}
.ar footer{font-family:'IBM Plex Sans Arabic',sans-serif;letter-spacing:0}
@media(max-width:960px){.hero{grid-template-columns:1fr;padding:40px 24px 32px;gap:32px}.market-panel{position:static}.steps-grid{grid-template-columns:repeat(2,1fr)}}
@media(max-width:600px){
  /* Layout */
  .hero{padding:32px 16px 24px}
  .section{padding:0 16px 40px}
  nav{padding:0 16px;height:60px}
  .events-grid{grid-template-columns:1fr}
  .steps-grid{grid-template-columns:1fr}
  .quick-hero{padding:8px 14px}
  .qh-row{flex-direction:row;gap:6px}
  /* Hide "or try demo" on mobile — quick-hero is utility, not landing. */
  #qh-or-wrap{display:none}
  /* Bump tiny tap targets on mobile (lang toggle was 20x30px — below 44 min). */
  .lb{padding:8px 13px;font-size:12.5px}
  .ltog{padding:3px}
  .stats-row{flex-wrap:wrap}
  .stat-block{min-width:50%;padding:16px 18px}
  .nav-r .obtn{display:none}
  /* Typography +30% bump for thumb readability */
  .qh-input{padding:10px 12px;font-size:16px}
  .qh-btn{padding:10px 14px;font-size:13px;font-weight:700}
  .hero-sub{font-size:17px;line-height:1.75}
  .hero-btns{gap:12px;flex-direction:column}
  .hero-btns .gbtn,.hero-btns .obtn{padding:15px 24px;font-size:15px;border-radius:12px;width:100%}
  .stat-label{font-size:10px}
  .stat-val{font-size:24px}
  .mp-title{font-size:14px}
  .mp-sub{font-size:12px}
  .feed-item{font-size:13px;padding:11px 14px;line-height:1.6}
  .mp-hot-title{font-size:18px}
  .mp-hot-meta{font-size:12px}
  .section-title{font-size:24px;letter-spacing:-.02em}
  .section-eyebrow{font-size:11px}
  .form-title{font-size:17px}
  .form-sub{font-size:14px;line-height:1.6}
  .form-input{padding:13px 16px;font-size:16px}
  .form-label{font-size:10px}
  /* Cards */
  .card-title{font-size:17px;line-height:1.3}
  .card-url{font-size:11px}
  .card-demand-tag{font-size:12px;padding:4px 11px}
  .card-watchers{font-size:11px}
  .card-fomo{font-size:12.5px;margin-bottom:10px}
  .card-status-badge{font-size:11px;padding:4px 11px}
  .card-alert-btn{padding:11px 16px;font-size:13px}
  .card-share-btn{padding:11px 13px;font-size:16px;min-width:44px}
  .card-email{padding:11px 14px;font-size:15px}
  .card-img{height:160px}
  .card-body{padding:18px}
  /* Steps */
  .step-card{padding:24px}
  .step-title{font-size:17px}
  .step-desc{font-size:13.5px;line-height:1.8}
  /* Pricing */
  .pc-name{font-size:13px}
  .pc-price{font-size:48px}
  .pc-period{font-size:13px}
  .pc-sub{font-size:13px;line-height:1.6}
  .pc-f{font-size:14px;line-height:1.5}
  .pc-btn,.pc-btn-lifetime{padding:14px;font-size:15px;border-radius:12px}
  .pricing-card{padding:24px}
  .pricing-lifetime{padding:28px}
  /* Modals */
  .modal-title{font-size:22px}
  .modal-sub{font-size:14px;line-height:1.65}
  .modal-input{padding:13px 16px;font-size:16px}
}

/* ─── TAB SYSTEM (uniform — same on mobile + desktop) ─────────────── */
[data-tab]:not(.active-tab){display:none !important}
@media(max-width:960px){
  /* Top nav owns only branding + lang on mobile — bnav owns navigation */
  .nav-r .gbtn,.nav-r .obtn{display:none}
}

/* ─── BOTTOM NAV — terminal-minimal, mobile only ────────────────────── */
/* See docs/design.md §5: 54-58px height · outline SVG icons · subtle 2px
   lime underline ABOVE icon on active · no fill background · no glow. */
.bnav{position:fixed !important;bottom:0 !important;left:0 !important;right:0 !important;top:auto !important;height:60px;background:rgba(8,10,14,.98);backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);border-top:1px solid var(--border);display:none;align-items:stretch;justify-content:space-around;z-index:9999;padding:0;padding-bottom:env(safe-area-inset-bottom,0);font-family:'IBM Plex Sans Arabic',sans-serif}
.bnav-item{flex:1;min-width:0;position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;color:var(--muted2);cursor:pointer;font-family:inherit;font-size:12px;font-weight:700;background:none;border:none;padding:9px 4px 7px;transition:color .12s ease;line-height:1}
/* Active indicator: 2px subtle lime underline directly above the icon. */
.bnav-item::before{content:'';position:absolute;top:0;left:50%;transform:translateX(-50%);width:0;height:2px;background:var(--lime);transition:width .15s ease;border-radius:0 0 2px 2px}
/* Active state: lime + bumped weight + subtle text shadow for the SeatX CTA
   feel. NO purple, NO heavy fill, NO glow. Inactive stays muted gray. */
.bnav-item.active{color:var(--lime);font-weight:800}
.bnav-item.active .bnav-label{font-weight:800}
.bnav-item.active::before{width:32px}
/* Icon + label MUST not capture touch events themselves — Safari/iOS sometimes
   refuse to bubble click from inline SVG up to the parent button. pointer-events
   none on children = clicks always register on the button. */
.bnav-icon{width:20px;height:20px;display:block;flex-shrink:0;color:currentColor;pointer-events:none}
.bnav-label{font-size:12px;line-height:1;white-space:nowrap;letter-spacing:0;pointer-events:none}
.bnav-item *{pointer-events:none}
.bnav-item{cursor:pointer}
@media(max-width:960px){.bnav{display:flex}body{padding-bottom:76px}}
@media(min-width:961px){.bnav{display:none !important}body{padding-bottom:0}}

/* ─── DESKTOP TOP-NAV TABS (≥961px only) ─────────────────────────── */
.nav-tabs{display:none;gap:3px;background:rgba(255,255,255,.04);border:1px solid var(--border);border-radius:10px;padding:3px;font-family:'IBM Plex Sans Arabic',sans-serif}
.ntab{background:none;border:none;border-radius:7px;padding:7px 14px;font-size:13px;font-weight:700;cursor:pointer;color:var(--muted2);font-family:inherit;transition:all .15s;white-space:nowrap}
.ntab:hover{color:#fff}
.ntab.active{background:rgba(163,230,53,.12);color:var(--lime)}
@media(min-width:961px){.nav-tabs{display:flex}}

/* ─── TCARD (compact trending card, Bloomberg-style) ─────────────── */
.tcards-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:18px;max-width:880px;margin-left:auto;margin-right:auto;padding:0 4px}
.tcards-h-title{display:flex;align-items:center;gap:8px;font-size:18px;font-weight:800;color:#fff}
.tcards-h-title::before{content:'🔥';font-size:18px}
.tcards-h-sub{font-size:11px;color:var(--lime);font-family:var(--mono);text-decoration:none;border:1px solid rgba(163,230,53,.2);border-radius:100px;padding:4px 11px;background:rgba(163,230,53,.06)}
.tcards-list{display:flex;flex-direction:column;gap:12px;max-width:880px;margin:0 auto}
.tcard{display:flex;align-items:stretch;gap:14px;background:var(--bg2);border:1px solid var(--border);border-radius:16px;padding:14px;transition:all .2s;cursor:pointer;position:relative;overflow:hidden}
.tcard:hover,.tcard:active{border-color:rgba(163,230,53,.25);transform:translateY(-1px)}
.tcard.tcard-hot{border-color:rgba(239,68,68,.22)}
.tcard.tcard-warm{border-color:rgba(249,115,22,.18)}
.tcard-thumb{flex-shrink:0;width:62px;height:62px;border-radius:12px;background:linear-gradient(135deg,#1a1f2e,#0d1117);display:flex;align-items:center;justify-content:center;overflow:hidden;border:1px solid var(--border)}
.tcard-thumb img{width:100%;height:100%;object-fit:cover}
.tcard-thumb-fallback{font-size:26px;opacity:.4}
.tcard-body{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:center;gap:5px}
.tcard-title{font-size:15.5px;font-weight:800;color:#fff;line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tcard-cat{font-size:11.5px;color:var(--muted2);font-weight:500}
.tcard-heat{display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-weight:700;padding:3px 9px;border-radius:100px;width:fit-content;margin-top:2px;white-space:nowrap}
.tcard-heat.heat-very_high{background:rgba(239,68,68,.12);color:#f87171;border:1px solid rgba(239,68,68,.25)}
.tcard-heat.heat-high{background:rgba(249,115,22,.12);color:#fb923c;border:1px solid rgba(249,115,22,.25)}
.tcard-heat.heat-medium{background:rgba(234,179,8,.1);color:#fbbf24;border:1px solid rgba(234,179,8,.2)}
.tcard-heat.heat-low{background:rgba(255,255,255,.04);color:var(--muted2);border:1px solid var(--border)}
.tcard-meta{flex-shrink:0;display:flex;flex-direction:column;align-items:flex-end;justify-content:space-between;gap:6px;min-width:64px}
.tcard-spark{width:60px;height:24px;display:block;overflow:visible}
.tcard-watchers{font-family:var(--mono);font-size:10.5px;color:var(--muted2);font-weight:600;white-space:nowrap;direction:ltr;text-align:left}
.tcard-watchers em{color:#fff;font-style:normal;font-weight:800;font-size:13px}
@media(max-width:600px){
  .tcard{padding:12px;gap:12px}
  .tcard-thumb{width:56px;height:56px;border-radius:10px}
  .tcard-title{font-size:15.5px}
  .tcard-heat{font-size:11px}
  .tcard-spark{width:54px;height:22px}
}

/* ─── ACCOUNT TAB ─────────────────────────────────────────────────── */
.acc-block{background:var(--bg2);border:1px solid var(--border);border-radius:16px;padding:22px;margin:0 auto 14px;max-width:520px}
.acc-h{font-size:14px;font-weight:700;color:#fff;margin-bottom:6px}
.acc-sub{font-size:12.5px;color:var(--muted2);line-height:1.65;margin-bottom:14px}
.acc-btn{width:100%;background:rgba(255,255,255,.05);border:1px solid var(--border2);border-radius:11px;padding:13px;font-size:14px;color:#fff;font-weight:700;cursor:pointer;font-family:inherit;transition:all .15s}
.acc-btn:hover{background:rgba(255,255,255,.1)}
.acc-row{display:flex;gap:10px;align-items:stretch}
.acc-row .modal-input{margin-bottom:0;flex:1}
.acc-ltog{display:flex;background:rgba(255,255,255,.04);border:1px solid var(--border);border-radius:10px;padding:3px;gap:3px;width:fit-content;margin:0 auto}
.acc-ltog button{background:none;border:none;border-radius:7px;padding:8px 18px;font-size:13px;font-weight:700;cursor:pointer;color:var(--muted2);font-family:inherit;transition:all .15s}
.acc-ltog button.on{background:var(--lime);color:#000}

/* ─── WATCHING TAB rows (separate from afeed) ─────────────────────── */
.watch-row{display:flex;align-items:center;gap:12px;background:var(--bg2);border:1px solid var(--border);border-radius:12px;padding:12px 14px;transition:opacity .15s ease}
.watch-row + .watch-row{margin-top:8px}
.watch-row-main{flex:1;min-width:0}
.watch-row-title{font-size:14px;font-weight:800;color:#fff;line-height:1.3;margin-bottom:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.watch-row-meta{font-size:11.5px;color:var(--muted2);font-weight:500}
.watch-row-actions{display:flex;align-items:center;gap:6px;flex-shrink:0}
.watch-act{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:9px;background:rgba(255,255,255,.04);border:1px solid var(--border);cursor:pointer;color:var(--muted3);text-decoration:none;font-family:inherit;transition:all .12s ease;padding:0}
.watch-act svg{width:16px;height:16px;display:block}
.watch-act:hover{background:rgba(255,255,255,.08);color:#fff;border-color:var(--border2)}
.watch-act-stop:hover{background:rgba(239,68,68,.1);border-color:rgba(239,68,68,.3);color:#f87171}

/* ─── QUEUE MODE — segmented source picker (replaces native select) ── */
.qm-seg{display:flex;gap:6px;background:rgba(255,255,255,.04);border:1px solid var(--border);border-radius:11px;padding:4px;margin-bottom:14px}
.qm-seg-btn{flex:1;min-height:44px;background:none;border:1px solid transparent;color:var(--muted3);font-size:13.5px;font-weight:700;cursor:pointer;border-radius:8px;font-family:inherit;transition:all .12s ease;padding:8px 6px;line-height:1}
.qm-seg-btn:hover{color:#fff}
.qm-seg-btn.on{background:rgba(163,230,53,.12);color:var(--lime);border-color:rgba(163,230,53,.25)}
@media(max-width:600px){.qm-seg-btn{font-size:13px}}

/* ─── QUEUE MODE — post-submit result card ──────────────────────────── */
.qm-result-card{background:var(--bg2);border:1px solid rgba(163,230,53,.22);border-radius:14px;padding:18px;margin-top:14px}
.qm-result-title{font-size:16px;font-weight:800;color:var(--lime);margin-bottom:6px;display:flex;align-items:center;gap:8px}
.qm-result-title::before{content:'✓';font-size:16px;font-weight:900;width:22px;height:22px;border-radius:50%;background:rgba(163,230,53,.15);display:inline-flex;align-items:center;justify-content:center;line-height:1}
.qm-result-body{font-size:13.5px;color:#d4d4d8;line-height:1.7;margin-bottom:14px}
.qm-result-summary{display:flex;flex-direction:column;gap:8px;padding:12px 14px;background:rgba(255,255,255,.03);border:1px solid var(--border);border-radius:10px;margin-bottom:14px}
.qm-result-summary-row{display:flex;justify-content:space-between;align-items:center;gap:10px;font-size:12.5px;line-height:1.4}
.qm-result-summary-row span{color:var(--muted2);font-family:var(--mono);font-size:10.5px;text-transform:uppercase;letter-spacing:.08em}
.qm-result-summary-row strong{color:#fff;font-weight:700;text-align:left;direction:ltr;max-width:60%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ar .qm-result-summary-row strong{text-align:right;direction:rtl}
.qm-result-watch-title{font-size:12px;font-weight:700;color:var(--muted3);text-transform:uppercase;letter-spacing:.1em;margin-bottom:8px;font-family:var(--mono)}
.ar .qm-result-watch-title{letter-spacing:0;font-family:'IBM Plex Sans Arabic',sans-serif}
.qm-result-watch-list{list-style:none;padding:0;margin:0 0 14px;font-size:13px;color:#d4d4d8;line-height:1.85}
.qm-result-disclaimer{font-size:11.5px;color:var(--muted);line-height:1.6;padding-top:12px;border-top:1px solid var(--border)}
.qm-result-again{display:block;background:none;border:none;color:var(--lime);font-size:12.5px;font-weight:700;cursor:pointer;font-family:inherit;margin:12px auto 0;text-decoration:underline}
.qm-result-again:hover{color:var(--lime2)}

/* ─── ALERTS FEED ─────────────────────────────────────────────────── */
.afeed-list{display:flex;flex-direction:column;gap:8px;max-width:640px;margin:0 auto}
.afeed-item{background:var(--bg2);border:1px solid var(--border);border-radius:12px;padding:12px 14px;display:flex;gap:11px;align-items:flex-start;font-size:13.5px;line-height:1.55;color:#e4e4e7}
.afeed-item.afeed-hot{border-color:rgba(163,230,53,.2);background:rgba(163,230,53,.03)}
.afeed-item.afeed-alert{border-color:rgba(249,115,22,.2);background:rgba(249,115,22,.03)}
.afeed-time{font-family:var(--mono);font-size:10px;color:var(--muted);flex-shrink:0;direction:ltr;margin-top:2px;white-space:nowrap}
.afeed-msg{flex:1;min-width:0}
.afeed-empty{text-align:center;padding:48px 24px;color:var(--muted2);font-size:14px;line-height:1.7;max-width:420px;margin:0 auto}

/* ─── MARKET PULSE (Why-now upgrade — "monitoring" copy when 0) ──── */
.market-monitor{display:inline-flex;align-items:center;gap:7px;color:var(--lime);font-size:13px;font-weight:700;font-family:'IBM Plex Sans Arabic',sans-serif}
.market-monitor::before{content:'';width:7px;height:7px;border-radius:50%;background:var(--lime);animation:pulse 1.6s infinite;flex-shrink:0}
/* ════ MIX DESIGN LAYER — B board + A ticket (approved by Ali, 28 Nov 2026) ════
   Same palette (dark + lime), flat surfaces, ticket rows with a perforated
   stub. No purple, no glow, no fake numbers. Overrides the older look. */
body{font-size:14px;line-height:1.6}
body::before{display:none}
nav{height:56px;padding:0 16px;background:rgba(8,10,14,.97);backdrop-filter:none;-webkit-backdrop-filter:none}
.lbox{display:none}
.lname{font-size:19px;font-weight:900;letter-spacing:.04em}
.ltog{background:none;border:1px solid var(--border2);border-radius:6px;padding:0;gap:0;overflow:hidden}
.lb{border-radius:0;padding:6px 10px;min-height:32px;font-family:var(--mono);font-size:11px;font-weight:600;color:var(--muted3)}
.section{max-width:820px;padding:0 0 28px}
.section-title{font-size:20px;font-weight:700;letter-spacing:0}
.x-hero{max-width:820px;margin:0 auto;padding:20px 16px 18px;border-bottom:1px solid var(--border)}
.x-hero h1{margin:0 0 6px;font-size:28px;line-height:1.3;font-weight:700;color:#f4f4f5;letter-spacing:0}
body.en .x-hero h1{font-weight:800}
.x-hero h1 em{font-style:normal;color:var(--lime)}
.x-hero>p{margin:0 0 14px;color:var(--muted3);font-size:14px;line-height:1.6}
.x-pick{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:0 0 12px}
.x-pick button{min-height:60px;border:1px solid var(--border2);background:var(--bg2);border-radius:10px;color:var(--muted3);font:inherit;font-size:13px;font-weight:600;line-height:1.35;padding:8px 6px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;transition:border-color .15s,color .15s}
.x-pick button svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.x-pick button[aria-selected=true]{border-color:var(--lime);color:#f4f4f5;background:rgba(163,230,53,.06)}
.x-pick button[aria-selected=true] svg{color:var(--lime)}
.x-pane:not(.x-on-pane){display:none !important}
.x-cmd{display:flex;border:1px solid var(--border2);border-radius:10px;background:var(--bg2);overflow:hidden;transition:border-color .15s}
.x-cmd:focus-within{border-color:rgba(163,230,53,.6)}
.x-cmd input{flex:1;min-width:0;height:52px;border:0;background:none;padding:0 12px;font:inherit;font-size:16px;color:#f4f4f5;outline:none}
.x-cmd input::placeholder{color:var(--muted2)}
.x-cmd button{border:0;background:var(--lime);color:#000;font:inherit;font-weight:700;font-size:15px;padding:0 18px;white-space:nowrap}
.x-cmd button:hover{background:var(--lime2)}
.x-hint{font-size:13px;color:var(--muted3);margin:8px 0 0}
.x-steps{display:grid;grid-template-columns:repeat(3,1fr);margin-top:16px;counter-reset:s}
.x-steps div{position:relative;padding-top:20px;font-size:13px;font-weight:500;line-height:1.45;padding-inline-end:8px;color:#e4e4e7}
.x-steps div::before{counter-increment:s;content:"0" counter(s);position:absolute;top:0;inset-inline-start:0;font-family:var(--mono);font-size:11px;color:var(--lime);font-weight:600}
.x-steps div::after{content:"";position:absolute;top:8px;inset-inline-start:24px;inset-inline-end:6px;height:1px;background:var(--border2)}
.section.x-pane{padding:0 16px 8px}
.x-pane .add-form{margin:0;max-width:560px;border-radius:12px;padding:16px;border-color:var(--border2)}
.x-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:16px 16px 8px}
.x-bar h2{margin:0;font-size:18px;font-weight:700;color:#f4f4f5}
.x-bar a,.x-bar button{font:inherit;font-size:13px;color:var(--lime);background:none;border:0;flex-shrink:0;min-height:36px;padding:0 4px}
.x-sub{margin:-2px 16px 10px;color:var(--muted3);font-size:13.5px}
.x-filters{display:flex;gap:6px;padding:0 16px 10px;overflow-x:auto;scrollbar-width:none}
.x-filters::-webkit-scrollbar{display:none}
.x-filters button{flex-shrink:0;height:36px;padding:0 12px;border-radius:8px;border:1px solid var(--border2);background:none;font:inherit;font-size:13px;font-weight:600;color:var(--muted3);display:inline-flex;align-items:center;gap:6px}
.x-filters button i{width:7px;height:7px;border-radius:50%}
.x-filters button.on{color:#f4f4f5;border-color:#f4f4f5}
.i-open{background:var(--lime)}.i-maybe{background:#eab308}.i-sold{background:var(--red)}
.x-board{padding:0 12px;display:grid;gap:10px}
.x-tk{position:relative;background:var(--bg2);border:1px solid var(--border2);border-radius:12px;overflow:hidden;animation:xrow .4s both cubic-bezier(.2,.7,.2,1)}
@keyframes xrow{from{opacity:0;transform:translateY(10px)}}
.x-tk.hide{display:none}
.x-tk::before{content:"";position:absolute;inset-block:0;inset-inline-start:0;width:3px;background:var(--c)}
.x-tk.s-open{--c:var(--lime)}.x-tk.s-maybe{--c:#eab308}.x-tk.s-sold{--c:var(--red)}
.x-main{display:grid;grid-template-columns:54px 1fr;gap:12px;padding:12px 14px;padding-inline-start:16px;align-items:start}
.x-date{text-align:center;border:1px solid var(--border2);border-radius:8px;padding:5px 0 4px;background:var(--bg);color:#f4f4f5}
.x-date b{display:block;font-family:var(--mono);font-size:20px;font-weight:600;line-height:1.1}
.x-date span{display:block;font-size:11px;color:var(--muted3);line-height:1.4}
.x-date em{display:block;font-style:normal;font-family:var(--mono);font-size:10.5px;color:var(--muted3);border-top:1px solid var(--border);margin-top:3px;padding-top:2px}
.x-date-i{display:grid;place-items:center;height:48px;color:var(--muted3)}
.x-lead{display:grid;gap:5px;align-content:start}
.x-rk{font-family:var(--mono);font-style:normal;font-size:11px;font-weight:600;color:var(--lime);text-align:center;letter-spacing:.08em}
.x-body{min-width:0}
.x-status{display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:700;color:var(--c,var(--muted3))}
.x-status i{width:7px;height:7px;border-radius:50%;background:var(--c,var(--muted3));flex-shrink:0}
.s-open .x-status i{animation:xblink 1.6s steps(2) infinite}
@keyframes xblink{50%{opacity:.25}}
.x-body h3{margin:0;font-size:17px;font-weight:700;line-height:1.35;color:#f4f4f5;overflow-wrap:anywhere}
.x-where{font-size:13px;color:var(--muted3);display:flex;align-items:center;gap:5px;margin-top:1px}
.x-where small{font-family:var(--mono);font-size:11px;color:var(--muted2);margin-inline-start:auto;direction:ltr}
.x-heat{display:inline-flex;align-items:center;gap:7px;margin-top:7px;font-size:12px;font-weight:600;color:#f4f4f5;border:1px solid var(--border2);border-radius:6px;padding:2px 8px}
.x-heat u{display:inline-flex;gap:2px;align-items:flex-end;height:11px;text-decoration:none;direction:ltr}
.x-heat u i{width:3px;background:var(--border2);border-radius:1px}
.x-heat u i:nth-child(1){height:5px}.x-heat u i:nth-child(2){height:8px}.x-heat u i:nth-child(3){height:11px}
.x-h1 u i:nth-child(1),.x-h2 u i:nth-child(-n+2),.x-h3 u i{background:var(--lime)}
.x-perf{position:relative;height:0;border-top:2px dashed var(--border2);margin:0 14px}
.x-perf::before,.x-perf::after{content:"";position:absolute;top:-10px;width:18px;height:18px;border-radius:50%;background:var(--bg);border:1px solid var(--border2)}
.x-perf::before{inset-inline-start:-24px}.x-perf::after{inset-inline-end:-24px}
.x-stub{position:relative;padding:10px 14px 12px;transition:background .4s}
.x-act{min-height:44px;padding:4px 10px;width:100%;border-radius:8px;border:0;background:var(--lime);color:#000 !important;font:inherit;font-weight:700;font-size:15px;display:flex;align-items:center;justify-content:center;gap:8px;text-align:center}
.x-act:hover{background:var(--lime2)}
.x-act svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.x-act.out{background:none;color:var(--lime) !important;border:1.5px solid var(--lime)}
.x-drawer{display:grid;grid-template-rows:0fr;transition:grid-template-rows .3s cubic-bezier(.3,.8,.3,1)}
.x-drawer>div{overflow:hidden;min-height:0}
.x-exp .x-drawer{grid-template-rows:1fr}
.x-exp>.x-act,.x-armed>.x-act,.x-armed>.x-drawer{display:none}
.x-lbl{display:block;font-size:13px;color:var(--muted3);margin:8px 0 6px}
.x-mail{display:flex;gap:8px}
.x-in{width:100%;min-width:0;height:46px;border:1px solid var(--border2);border-radius:8px;background:rgba(255,255,255,.04);padding:0 12px;font:inherit;font-size:16px;color:#f4f4f5;outline:none}
.x-in:focus{border-color:rgba(163,230,53,.6)}
select.x-in{appearance:auto;color-scheme:dark;background:var(--bg)}
.x-mail .x-in{flex:1}
.x-mail button{height:46px;padding:0 16px;border:0;border-radius:8px;background:var(--lime);color:#000;font:inherit;font-weight:700;font-size:14px;flex-shrink:0}
.x-prefs{display:grid;gap:0}
.x-note{font-size:12.5px;color:var(--muted3);margin:8px 0 0}
.x-err{display:none;color:#f87171;font-size:13px;margin:6px 0 0}
.x-err.on{display:block}
.x-on{display:none;align-items:center;gap:12px;min-height:44px}
.x-armed .x-on{display:flex}
.x-tk.is-armed{border-color:rgba(163,230,53,.45)}
.x-stub.x-armed{background:rgba(163,230,53,.07)}
.x-stamp{flex-shrink:0;font-family:var(--mono);font-size:11px;font-weight:600;letter-spacing:.1em;color:var(--lime);border:1.5px solid var(--lime);border-radius:6px;padding:4px 8px;direction:ltr;transform:rotate(-6deg);line-height:1.4}
.x-armed .x-stamp{animation:xstamp .5s cubic-bezier(.2,1.5,.4,1) both}
@keyframes xstamp{0%{transform:rotate(-14deg) scale(2.4);opacity:0}60%{opacity:1}100%{transform:rotate(-6deg) scale(1);opacity:1}}
.x-on-t{min-width:0;font-size:13px;color:var(--muted3);line-height:1.5}
.x-on-t b{display:block;color:#f4f4f5;font-size:14px;font-weight:600}
.x-legend{margin:14px 16px 0;border:1px solid var(--border);border-radius:10px;padding:10px 12px;display:grid;gap:6px}
.x-legend div{display:flex;gap:8px;align-items:baseline;font-size:13px;color:var(--muted3)}
.x-legend i{width:7px;height:7px;border-radius:50%;flex-shrink:0}
.x-legend b{color:#f4f4f5;font-weight:600;flex-shrink:0}
.x-empty{margin:0 12px;border:1.5px dashed var(--border2);border-radius:12px;padding:26px 18px 18px;text-align:center}
.x-empty .x-stamp{display:inline-block;color:var(--muted2);border-color:var(--muted2);margin-bottom:14px}
.x-empty>b{display:block;font-size:17px;font-weight:700;color:#f4f4f5}
.x-empty p{margin:4px auto 16px;color:var(--muted3);font-size:13.5px;max-width:320px}
.x-empty .x-act+.x-act{margin-top:8px}
.x-tl{padding:0 12px;display:grid;gap:8px}
.x-day{margin:6px 4px 0;font-size:12px;font-weight:600;color:var(--muted2)}
.x-al{position:relative;background:var(--bg2);border:1px solid var(--border2);border-radius:12px;overflow:hidden;display:grid;grid-template-columns:54px 1fr;gap:12px;padding:12px 14px;padding-inline-start:16px;align-items:center;--c:var(--muted2)}
.x-al::before{content:"";position:absolute;inset-block:0;inset-inline-start:0;width:3px;background:var(--c)}
.x-al.a-seat{--c:var(--lime)}.x-al.a-sale{--c:#eab308}
.x-al .x-date b{font-size:14px;line-height:1.8}
.x-al-m{font-size:14px;color:#f4f4f5;line-height:1.5;overflow-wrap:anywhere}
.x-card{margin:14px 16px 0;border:1px solid var(--border2);border-radius:12px;background:var(--bg2);padding:12px 14px}
.x-card-h{font-size:12px;font-weight:600;color:var(--muted2);margin-bottom:4px}
.x-card p{margin:0;font-size:13.5px;color:#e4e4e7;line-height:1.6}
.x-who{margin:0 16px 10px;display:flex;align-items:center;gap:4px 8px;flex-wrap:wrap;font-size:13px;color:var(--muted3)}
.x-who bdi{font-family:var(--mono);font-size:12.5px;color:#f4f4f5}
.x-who button{margin-inline-start:auto;background:none;border:0;color:var(--lime);font:inherit;font-size:13px;min-height:36px;padding:0 4px}
.x-w-acts{display:grid;grid-template-columns:1fr auto;gap:8px}
.x-ghost{height:44px;padding:0 14px;border-radius:8px;border:1px solid var(--border2);background:none;font:inherit;font-size:14px;font-weight:600;color:var(--muted3);display:inline-flex;align-items:center;justify-content:center;gap:6px}
.x-ghost.red{color:#f87171;border-color:rgba(239,68,68,.45)}
.x-prefline{font-size:12.5px;color:var(--lime);margin-top:4px}
.acc-block{border-radius:12px;border-color:var(--border2);padding:14px;margin:14px 16px 0;max-width:none}
[data-tab=account] .acc-block,[data-tab=account] .per-seg,[data-tab=account] .pricing-grid{max-width:608px;margin-left:auto;margin-right:auto}
.tcards-head{padding:16px 16px 8px;margin:0}
.tcards-h-title{font-size:18px;font-weight:700}
.afeed-empty{margin:0 12px;border:1.5px dashed var(--border2);border-radius:12px}
#faq details{border-radius:12px !important;border-color:var(--border2) !important}
#faq{padding:24px 16px 28px}
@media(min-width:820px){
  .x-hero{padding:32px 24px 24px}
  .x-hero h1{font-size:36px}
  .x-cmd,.x-hint,.x-pick{max-width:560px}
  .section.x-pane{padding:0 24px 8px}
  .x-bar,.x-filters{padding-inline:24px}
  .x-sub,.x-who,.x-legend,.x-card{margin-inline:24px}
  .x-board,.x-tl{padding:0 24px}
  .x-empty{margin:0 24px}
  .x-tk{display:grid;grid-template-columns:1fr auto 280px}
  .x-main{padding-block:16px;align-items:center}
  .x-perf{height:auto;width:0;margin:14px 0;border-top:0;border-inline-start:2px dashed var(--border2)}
  .x-perf::before,.x-perf::after{inset-inline:auto;inset-inline-start:-10px}
  .x-perf::before{top:-24px}.x-perf::after{top:auto;bottom:-24px}
  .x-stub{display:flex;flex-direction:column;justify-content:center;padding:12px 16px}
  .x-mail{flex-wrap:wrap}.x-mail button{flex:1}
  .acc-block{margin-inline:24px}
}
@media(prefers-reduced-motion:reduce){.x-tk,.x-stamp,.x-status i{animation:none !important}}
.x-gone{display:none !important}
.x-tk.watch-row{display:block;padding:0;gap:0;border:1px solid rgba(163,230,53,.45);border-radius:12px}
.x-tk.watch-row+.x-tk.watch-row{margin-top:0}
#watch-list .x-board{padding:0 16px}
@media(min-width:820px){.x-tk.watch-row{display:grid}#watch-list .x-board{padding:0 24px}}
.x-hero h1 span,.x-hero h1 em{display:inline}
.section[data-tab=account]{padding:0 16px 28px}
[data-tab=account] .acc-block{margin:14px auto 0}
.pricing-card,.pricing-lifetime{background:var(--bg2) !important;border:1px solid var(--border2) !important;border-radius:12px !important;box-shadow:none !important}
.pricing-lifetime{border-color:rgba(163,230,53,.45) !important}
</style>
${POSTHOG_TAG}</head>
<body class="ar">
<div class="toast-container" id="tc"></div>

<!-- Persistent install prompt — pushes home-screen install over browser use.
     Shown when installable + not already installed. Android uses the captured
     beforeinstallprompt; iOS/other shows manual steps. -->
<div id="install-bar">
  <span class="ib-txt">📲 ثبّت SeatX على جوالك — أسرع وتوصلك التنبيهات فورًا</span>
  <button class="ib-cta" onclick="doInstall()" id="install-cta">تثبيت</button>
  <button class="ib-x" onclick="dismissInstall()" aria-label="إغلاق">×</button>
</div>
<div id="ios-install" class="modal-overlay" style="display:none">
  <div class="modal-box">
    <div class="modal-title">ثبّت SeatX على جوالك 📲</div>
    <div class="modal-sub" id="ios-steps">١) اضغط زر المشاركة ⬆️<br>٢) اختر «إضافة إلى الشاشة الرئيسية»<br>٣) اضغط «إضافة» — وبيصير عندك أيقونة SeatX</div>
    <button class="gbtn" style="width:100%;padding:12px;font-size:14px;border-radius:10px" onclick="document.getElementById('ios-install').style.display='none'">تمام</button>
  </div>
</div>

<nav>
  <a class="logo" href="/">
    <div class="lbox">X</div>
    <div><div class="lname">SEAT<em>X</em></div></div>
  </a>
  <!-- Desktop-only horizontal tab nav (≥961px). Mobile uses the .bnav at bottom. -->
  <div class="nav-tabs" id="ntabs">
    <button class="ntab active" data-target="home" onclick="switchTab('home')" id="ntab-home">الرئيسية</button>
    <button class="ntab" data-target="trending" onclick="switchTab('trending')" id="ntab-trending">الأكثر تداولًا</button>
    <button class="ntab" data-target="watching" onclick="switchTab('watching')" id="ntab-watching">مراقباتي</button>
    <button class="ntab" data-target="alerts" onclick="switchTab('alerts')" id="ntab-alerts">التنبيهات</button>
  </div>
  <div class="nav-r">
    <div class="ltog">
      <button class="lb" onclick="setLang('en')">EN</button>
      <button class="lb on" onclick="setLang('ar')">AR</button>
    </div>
    <button class="obtn obtn-icon" id="n-si" onclick="switchTab('account')" aria-label="حسابي" title="حسابي">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="8" r="4"/>
        <path d="M4 21c0-4.4 3.6-8 8-8s8 3.6 8 8"/>
      </svg>
    </button>
  </div>
</nav>

<section class="x-hero active-tab" data-tab="home">
  <h1><span id="hm">لا تفوّت التذكرة</span> <em id="ha">إذا رجعت.</em></h1>
  <p data-en="Tell us the event and we alert you if seats return. You book it yourself from the official site.">قل لنا الحدث، ونبّهك إذا رجعت المقاعد — وتحجز بنفسك من المصدر الرسمي.</p>
  <div class="x-pick" role="tablist" aria-label="طريقة البدء">
    <button type="button" role="tab" aria-selected="true" id="pk-link" onclick="xPick('link')"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg><span data-en="I have a Webook / Ticketmaster link">عندي رابط ويبوك أو تكت ماستر</span></button>
    <button type="button" role="tab" aria-selected="false" id="pk-queue" onclick="xPick('queue')"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg><span data-en="I'm already in the queue">أنا داخل الكيو</span></button>
    <button type="button" role="tab" aria-selected="false" id="pk-none" onclick="xPick('none')"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg><span data-en="I have no link">ما عندي رابط</span></button>
  </div>
  <div class="x-pane x-on-pane" data-pane="link">
    <div class="x-cmd">
      <input id="qh-url" type="url" placeholder="ألصق رابط الحدث هنا" autocomplete="off"/>
      <button type="button" id="qh-btn" onclick="quickAdd()">نبّهني</button>
    </div>
    <p class="x-hint" id="qh-hint">انسخ الرابط من صفحة المباراة في webook أو تكت ماستر</p>
    <div class="x-steps"><div data-en="Pick the event">تختار الحدث</div><div data-en="We watch the official sources">نراقب المصادر الرسمية</div><div data-en="The alert reaches you and you book yourself">يوصلك التنبيه وتحجز بنفسك</div></div>
  </div>
</section>

<div class="section active-tab x-gone" id="add" data-tab="home">
  <div class="add-form">
    <div class="form-title" id="ft1">عندي رابط الحدث</div>
    <div class="form-sub" id="ft2">ألصق رابط ويبوك أو تيكت ماستر، وSeatX ينبّهك إذا رجعت المقاعد.</div>
    <label class="form-label" id="fl1">اسم الحدث</label>
    <input class="form-input" type="text" id="ev-t" placeholder="مثال: الهلال × النصر" maxlength="200"/>
    <label class="form-label" id="fl2">رابط التذاكر</label>
    <input class="form-input" type="url" id="ev-u" placeholder="ألصق رابط الحدث" maxlength="2000"/>
    <button class="gbtn" style="width:100%;padding:12px;font-size:14px;border-radius:10px" onclick="addEvent()" id="afb">🔔 نبّهني إذا رجعت المقاعد</button>
    <div class="form-note" id="fn">مجاني · بدون حساب · تنبيهات لحظية</div>
  </div>
</div>

<!-- ════ ENTRY MODE 2 — no link, just the event name ════════════════════
     User tells us the event; we find/monitor tickets and alert them. We do
     NOT say "we search for a link" — the outcome framing is: tell us the
     event, we bring the alert. -->
<div class="section active-tab x-pane" id="request-event" data-tab="home" data-pane="none">
  <div class="add-form" style="max-width:560px">
    <div class="form-title" id="rq-title">ما عندك رابط؟ قل لنا الحدث</div>
    <div class="form-sub" id="rq-sub">اكتب اسم الحدث اللي تبيه، وSeatX يوصّلك تنبيه لما تتوفر تذاكره — بدون ما تدوّر بنفسك.</div>
    <label class="form-label" id="rq-l-name">اسم الحدث</label>
    <input class="form-input" type="text" id="rq-event" placeholder="مثال: الهلال × النصر، حفلة محمد عبده، موسم الرياض" maxlength="200"/>
    <label class="form-label" id="rq-l-city">المدينة <span style="color:var(--muted);font-weight:400" id="rq-optional">(اختياري)</span></label>
    <input class="form-input" type="text" id="rq-city" placeholder="الرياض، جدة، ..." maxlength="60"/>
    <label class="form-label" id="rq-l-email">بريدك للتنبيه</label>
    <input class="form-input" type="email" id="rq-email" placeholder="your@email.com" autocomplete="email"/>
    <button class="gbtn" style="width:100%;padding:12px;font-size:14px;border-radius:10px" onclick="requestEvent()" id="rq-btn">🔔 نبّهني لما تتوفر التذاكر</button>
    <div id="rq-confirm" style="display:none;margin-top:14px;padding:12px 14px;border-radius:10px;background:rgba(163,230,53,.06);border:1px solid rgba(163,230,53,.2);font-size:13px;color:#e4e4e7;line-height:1.7"></div>
    <div class="form-note" id="rq-note">مجاني · بدون حساب · ننبّهك أول ما نلقى تذاكره</div>
  </div>
</div>

<!-- ════ QUEUE MODE — for users stuck in someone else's waiting room ═══
     IMPORTANT: copy makes no promise of jumping the queue, buying for
     them, or guaranteeing tickets. We only watch for a SECOND opportunity
     on the same event (different link, new drop, different package). -->
<div class="section active-tab x-pane" id="queue-mode" data-tab="home" data-pane="queue">
  <div class="add-form" style="max-width:560px">
    <div class="form-title" id="qm-title">داخل كيو ورقمك بعيد؟</div>
    <div class="form-sub" id="qm-sub">SeatX ما يقدر يقدّمك في الطابور. لكن نقدر نبحث لك عن فرصة ثانية لنفس الحدث: رابط رسمي آخر، دفعة جديدة، باقة مختلفة، أو تغير مهم في التوفر.</div>

    <ul style="list-style:none;padding:0;margin:6px 0 16px;font-size:12.5px;color:var(--muted3);line-height:1.85" id="qm-bullets">
      <li>· ما نتجاوز الطابور</li>
      <li>· نبحث عن فرص ثانية لنفس الحدث</li>
      <li>· ننبّهك إذا ظهر مسار رسمي مختلف</li>
      <li>· نساعدك تعرف هل الانتظار يستاهل</li>
    </ul>

    <label class="form-label" id="qm-l-name">اسم الحدث</label>
    <input class="form-input" type="text" id="qm-event" placeholder="مثال: حفلة محمد عبده، UFC Riyadh" maxlength="200"/>

    <label class="form-label" id="qm-l-source">المصدر اللي أنت منتظر فيه</label>
    <!-- Native <select> renders white-and-blue on dark in Chrome/Safari; not
         themeable. Replaced with segmented buttons that live inside the dark
         identity. Hidden input below carries the chosen value to the form. -->
    <div class="qm-seg" role="radiogroup" aria-labelledby="qm-l-source">
      <button type="button" class="qm-seg-btn" data-value="webook" onclick="qmSetSource('webook',this)">Webook</button>
      <button type="button" class="qm-seg-btn" data-value="ticketmaster" onclick="qmSetSource('ticketmaster',this)">Ticketmaster</button>
      <button type="button" class="qm-seg-btn" data-value="other" onclick="qmSetSource('other',this)" id="qm-seg-other">غير ذلك</button>
    </div>
    <input type="hidden" id="qm-source" value=""/>

    <label class="form-label" id="qm-l-pos">رقمك في الانتظار <span style="color:var(--muted);font-weight:400">(اختياري)</span></label>
    <input class="form-input" type="text" id="qm-pos" placeholder="مثال: 24,500" maxlength="40"/>

    <label class="form-label" id="qm-l-url">رابط الكيو <span style="color:var(--muted);font-weight:400">(اختياري)</span></label>
    <input class="form-input" type="url" id="qm-url" placeholder="ألصق رابط الانتظار" maxlength="2000"/>

    <label class="form-label" id="qm-l-email">بريدك للتنبيه</label>
    <input class="form-input" type="email" id="qm-email" placeholder="your@email.com" autocomplete="email"/>

    <button class="gbtn" style="width:100%;padding:12px;font-size:14px;border-radius:10px" onclick="queueModeSubmit()" id="qm-btn">ابحث عن فرصة ثانية</button>

    <div id="qm-confirm" style="display:none;margin-top:14px;padding:12px 14px;border-radius:10px;background:rgba(163,230,53,.06);border:1px solid rgba(163,230,53,.2);font-size:13px;color:#e4e4e7;line-height:1.7" data-default-ar="تمام. خلّك في الكيو إذا تبغى، وSeatX بيراقب أي فرصة ثانية حول نفس الحدث. إذا ظهر رابط آخر، دفعة جديدة، باقة مختلفة، أو تغير مهم في التوفر، بننبّهك." data-default-en="Done. Stay in the queue if you want — SeatX is now watching for a second opportunity on the same event. If another link, a new drop, a different package, or a meaningful availability change appears, we'll notify you."></div>

    <div class="form-note" id="qm-disclaimer" style="margin-top:10px;color:var(--muted)">SeatX لا يتجاوز الكيو، لا يشتري بدالك، ولا يضمن التذاكر.</div>
  </div>
</div>

<!-- ════ BOARD (mix design) — real events only, ticket rows ════ -->
<div class="section active-tab" id="board" data-tab="home">
  <div class="x-bar"><h2 data-en="Events where seats may come back">فعاليات ممكن ترجع فيها فرص</h2><button type="button" onclick="switchTab('watching')" data-en="My watchlist →">مراقباتي ←</button></div>
  ${events.length === 0 ? `<div class="x-empty"><span class="x-stamp">EMPTY</span><b data-en="No events on the board yet">ما فيه فعاليات على اللوحة الحين</b><p data-en="Paste the first event link and it shows here with its status.">ألصق رابط أول حدث، ويظهر هنا بحالته.</p><button type="button" class="x-act" onclick="goHomeAndAddEvent()" data-en="Add an event">أضف حدث</button></div>` : `
  <div class="x-filters" id="x-filters" role="group">
    <button type="button" class="on" onclick="xFilter('all',this)" data-en="All">الكل</button>
    <button type="button" onclick="xFilter('open',this)"><i class="i-open"></i><span data-en="Available">متاح</span></button>
    <button type="button" onclick="xFilter('maybe',this)"><i class="i-maybe"></i><span data-en="Might return">ممكن ترجع</span></button>
    <button type="button" onclick="xFilter('sold',this)"><i class="i-sold"></i><span data-en="Sold out">نفدت</span></button>
  </div>
  <div class="x-board" id="x-board">${events.map((e: any) => renderTicketRow(e, 'b')).join('')}</div>
  <div class="x-legend">
    <div><i class="i-open"></i><b data-en="Available">متاح</b><span data-en="Seats are on the official site now. Go book.">المقاعد موجودة الآن في المصدر الرسمي. روح احجز.</span></div>
    <div><i class="i-maybe"></i><b data-en="Might return">ممكن ترجع</b><span data-en="The page changed in a way we watch. Not confirmed.">الصفحة تغيّرت بشكل نراقبه. غير مؤكّد.</span></div>
    <div><i class="i-sold"></i><b data-en="Sold out">نفدت</b><span data-en="We keep watching and alert you if seats return.">نراقب وننبّهك إذا رجعت مقاعد.</span></div>
  </div>`}
</div>

<!-- ════ TRENDING TAB — Bloomberg-style compact cards ═══════════════ -->
<div class="section" id="trending" data-tab="trending">
  <div class="x-bar"><h2 id="trnd-t">فعاليات ممكن ترجع فيها فرص</h2><button type="button" onclick="switchTab('watching')" data-en="My watchlist →">مراقباتي ←</button></div>
  <p class="x-sub" data-en="Ranked by relative demand. We never show made-up numbers.">مرتّبة حسب الطلب النسبي. ما نعرض أرقام مخترعة.</p>
  <div class="tcards-list" id="tcards-list">
    ${events.length === 0 ? `
    <div class="afeed-empty" id="trnd-empty">
      <div style="font-size:38px;opacity:.35;margin-bottom:12px">🔔</div>
      <div id="trnd-empty-title" style="color:#fff;font-weight:700;font-size:15px;margin-bottom:6px">ما فيه فرص مرصودة الآن</div>
      <div id="trnd-empty-body" style="font-size:13px;margin-bottom:18px;max-width:380px;margin-left:auto;margin-right:auto">أضف أول حدث تبي تتابعه، وإذا رجعت مقاعد أو ظهرت فرصة رسمية بننبّهك.</div>
      <div style="display:flex;flex-direction:column;gap:8px;max-width:280px;margin:0 auto">
        <button class="gbtn" style="padding:12px 16px;font-size:14px;border-radius:10px;width:100%" onclick="goHomeAndAddEvent()" id="trnd-empty-cta">أضف حدث للمتابعة</button>
        <button class="obtn" style="padding:11px 16px;font-size:13.5px;border-radius:10px;width:100%" onclick="goHomeAndQueueMode()" id="trnd-empty-cta2">أنا داخل كيو</button>
      </div>
    </div>` : `<div class="x-board">${events.map((e: any, i: number) => renderTicketRow(e, 't', i + 1)).join('')}</div>`}
  </div>
</div>

<div class="section active-tab x-gone" id="why-now" data-tab="home">
  <div style="text-align:center;margin-bottom:26px">
    <div class="why-pulse" id="why-pulse-label">السوق المباشر</div>
    <div class="section-title" id="why-title">السوق يتحرك الآن</div>
    <p style="font-size:14.5px;color:var(--muted2);max-width:520px;margin:12px auto 0;line-height:1.75" id="why-sub">كل ثانية، فعالية تتغيّر. الأسرع يمسك. المتأخر يفوّته.</p>
  </div>
  <div class="why-grid">
    <div class="why-stat">
      <div class="why-stat-val"><em>${events.length}</em></div>
      <div class="why-stat-label" id="why-l1">فعالية في السوق</div>
    </div>
    <div class="why-stat">
      <div class="why-stat-val">${watchersDistinct ?? events.reduce((a: number, e: any) => a + (e.watchers_count || 0), 0)}</div>
      <div class="why-stat-label" id="why-l2">متابع نشط</div>
    </div>
    <div class="why-stat">
      ${alerts24h > 0
        ? `<div class="why-stat-val"><em>${alerts24h}</em></div>
           <div class="why-stat-label" id="why-l3">تحرّك في آخر ٢٤ ساعة</div>`
        : `<div class="why-stat-val" style="font-size:16px;line-height:1.4"><span class="market-monitor" id="why-monitor">السوق قيد المراقبة</span></div>
           <div class="why-stat-label" id="why-l3">نراقب لحظياً — أي تحرّك يصلك</div>`
      }
    </div>
  </div>
</div>

<div class="section active-tab" id="faq" data-tab="home">
  <div style="text-align:center;margin-bottom:22px">
    <div class="section-title">أسئلة شائعة عن SeatX</div>
  </div>
  <div style="max-width:720px;margin:0 auto;display:flex;flex-direction:column;gap:10px">
    ${SEO_FAQ.map(([q, a]) => `<details style="background:var(--bg2);border:1px solid var(--border);border-radius:14px;padding:0 18px"><summary style="cursor:pointer;padding:15px 0;font-weight:700;font-size:15px;color:#fff">${escapeHtml(q)}</summary><p style="margin:0 0 15px;color:var(--muted2);font-size:14px;line-height:1.8">${escapeHtml(a)}</p></details>`).join('')}
    <p style="text-align:center;font-size:13px;color:var(--muted2);margin-top:6px"><a href="/guide/ticket-return-alerts" style="color:var(--lime)">دليل: كيف تمسك تذكرة رجعت</a> · <a href="/events" style="color:var(--lime)">الأحداث المُراقبة</a></p>
  </div>
</div>

${fanxOn ? `
<!-- ════ FanX secondary entry (home tab) — additive, links to /fanx ═══════ -->
<div class="section active-tab" data-tab="home">
  <a href="/fanx" style="display:block;text-decoration:none;background:linear-gradient(135deg,rgba(163,230,53,.08),rgba(163,230,53,.02));border:1px solid rgba(163,230,53,.22);border-radius:16px;padding:20px 18px;max-width:560px;margin:0 auto">
    <div style="font-family:var(--mono);font-size:10px;color:var(--lime);text-transform:uppercase;letter-spacing:.12em;margin-bottom:8px">🎫 FanX · رادار يوم الفعالية</div>
    <div style="font-size:18px;font-weight:800;color:#fff;margin-bottom:6px">رايح فعالية كبيرة؟</div>
    <div style="font-size:14px;color:var(--muted2);line-height:1.7;margin-bottom:14px">جرّب FanX — رادار يوم الفعالية للزحمة، التنبيهات، التنقل، والبدائل.</div>
    <span style="display:inline-flex;align-items:center;gap:6px;color:var(--lime);font-weight:700;font-size:14px">شوف FanX ←</span>
  </a>
</div>` : ''}

<!-- ════ ACCOUNT TAB — settings only (no email lookup; see Watching tab) ═══════ -->
<div class="section" data-tab="account">
  <div style="text-align:center;margin-bottom:22px">
    <div class="section-title" id="acc-title">حسابي</div>
    <p style="font-size:13px;color:var(--muted2);margin-top:6px" id="acc-subtitle">خطتك وتنبيهاتك ولغتك</p>
  </div>

  <!-- Plan status — filled live by renderAccountStatus() from GET /api/account.
       Shows: founder number (scarcity), trial countdown (loss-frame), plan.
       Falls back to the static "مجاني" until an account is loaded. -->
  <div class="acc-block">
    <div class="acc-h" id="acc-plan-h">خطتك الحالية</div>
    <div style="display:flex;align-items:center;justify-content:space-between;gap:14px;margin-top:6px">
      <div>
        <div id="acc-plan-name" style="font-size:18px;font-weight:800;color:#fff;line-height:1.2">مجاني</div>
        <div id="acc-plan-limit" style="font-size:11.5px;color:var(--muted2);margin-top:4px;font-family:var(--mono)">فعالية واحدة نشطة كحد أقصى</div>
      </div>
      <button class="gbtn" style="padding:10px 16px;font-size:13px;border-radius:10px;white-space:nowrap" onclick="openUpgradeModal('pro')" id="acc-upgrade-btn">الترقية</button>
    </div>
    <div id="acc-founder" style="margin-top:12px"></div>
  </div>

  <!-- Referral — filled live by renderAccountStatus() -->
  <div class="acc-block" id="acc-ref-block">
    <div class="acc-h" id="acc-ref-h">دعواتي</div>
    <div class="acc-sub" id="acc-ref-sub">صاحبين = <strong style="color:var(--lime)">أسبوع Pro</strong>، وكل صاحب زيادة = 3 أيام. الصاحب يُحسب لما يسجّل من رابطك ويفعّل أول مراقبة.</div>
    <div id="acc-ref-body"><div class="x-mail" style="margin-top:10px"><input class="x-in" type="email" id="ref-email" placeholder="your@email.com" autocomplete="email"/><button type="button" onclick="xRefShow()" data-en="Get my link">رابط دعوتي</button></div></div>
  </div>

  <!-- Manage my account: export / cancel / delete, through a one-time link sent to the account email -->
  <div class="acc-block" id="acc-manage-block">
    <div class="acc-h" data-en="Manage my account">إدارة حسابي</div>
    <div class="acc-sub" data-en="Download your data, cancel your plan or delete your account. We email you a one-time link first." style="margin-top:6px">نزّل بياناتك، ألغِ اشتراكك، أو احذف حسابك. نرسل لك رابط لمرة وحدة على إيميلك أول.</div>
    <div class="x-mail" style="margin-top:10px"><input class="x-in" type="email" id="manage-email" placeholder="your@email.com" autocomplete="email"/><button type="button" onclick="xManageLink()" data-en="Email me the link">أرسل لي الرابط</button></div>
    <div id="manage-msg" style="font-size:12px;color:var(--muted2);margin-top:8px"></div>
  </div>

  <!-- Notification status (push permission + saved email indicator) -->
  <div class="acc-block">
    <div class="acc-h" id="acc-notif-h">التنبيهات</div>
    <div id="acc-notif-push" style="display:flex;align-items:center;gap:8px;font-size:13px;color:#a1a1aa;margin-top:6px">
      <span class="market-monitor" id="acc-notif-push-dot" style="display:none"></span>
      <span id="acc-notif-push-text">جاري الفحص…</span>
    </div>
    <div id="acc-notif-email" style="display:flex;align-items:center;gap:8px;font-size:13px;color:#a1a1aa;margin-top:8px">
      <span id="acc-notif-email-text">جاري الفحص…</span>
    </div>
    <div id="acc-notif-hint" style="font-size:11.5px;color:var(--muted);margin-top:10px;line-height:1.65" data-default-ar="فعّل التنبيهات من خلال الاشتراك بأول فعالية في تبويب «الرئيسية»." data-default-en="Enable alerts by subscribing to your first event on the Home tab.">فعّل التنبيهات من خلال الاشتراك بأول فعالية في تبويب «الرئيسية».</div>
  </div>

  <!-- Language toggle -->
  <div class="acc-block" style="text-align:center">
    <div class="acc-h" id="acc-lang-h" style="margin-bottom:14px">اللغة</div>
    <div class="acc-ltog">
      <button onclick="setLang('en')" id="acc-ltog-en">EN</button>
      <button onclick="setLang('ar')" id="acc-ltog-ar" class="on">العربية</button>
    </div>
  </div>

  <!-- Pricing -->
  <div style="margin:30px 0 24px;text-align:center">
    <div class="section-eyebrow" id="prc-eye" style="margin-bottom:10px">الأسعار</div>
    <div class="section-title" style="margin-bottom:10px" id="prc-h1">السرعة تحدّد من يمسك ومن يفوّته</div>
    <p style="font-size:14px;color:var(--muted2);line-height:1.75;max-width:520px;margin:0 auto" id="prc-sub">ما نبيع features أو حدود تقنية. نبيع <strong style='color:#fff'>الأولوية</strong> و<strong style='color:#fff'>السرعة</strong> .</p>
  </div>
  <div class="per-seg" role="group" aria-label="billing period">
    <button type="button" id="per-y" class="on" aria-pressed="true" onclick="setProPer('year')">سنوي · وفّر 17%</button>
    <button type="button" id="per-m" aria-pressed="false" onclick="setProPer('month')">شهري</button>
  </div>
  <div class="pricing-grid">
    <div class="pricing-card">
      <div class="pc-name" id="pc-pro-name">الأولوية</div>
      <div class="pc-price"><span id="pc-pro-strike" style="font-size:.48em;font-weight:800;color:var(--muted2);text-decoration:line-through;margin-inline-end:10px;vertical-align:middle">$15.83</span><span id="pc-pro-amt">$7.50</span></div>
      <div class="pc-period" id="pc-pro-period">شهرياً · تُدفع $90 مرة وحدة بالسنة · توفر 17%</div>
      <div class="pc-sub" id="pc-pro-tag" style="color:#fb923c">أسرع تنبيهات. أولوية فحص.</div>
      <div id="pro-founder-live" style="margin:10px 0 4px"></div>
      <div class="pc-features">
        <div class="pc-f" id="pc-pro-f1">تنبيهات لحظية لما المقاعد ترجع</div>
        <div class="pc-f" id="pc-pro-f2">أولوية فحص أعلى من المجاني</div>
        <div class="pc-f" id="pc-pro-f3">تابع أكثر من فعالية بنفس الوقت</div>
      </div>
      <button class="pc-btn" id="pc-pro-btn" onclick="openUpgradeModal('pro')">احجز Pro السنوي — $90</button>
    </div>
    <div class="pricing-card pricing-lifetime">
      <div class="pc-badge" id="pc-life-badge">💎 المؤسسون · للأوائل</div>
      <div class="pc-name" id="pc-life-name">وصول مدى الحياة</div>
      <div class="pc-price">$199</div>
      <div class="pc-period" id="pc-life-period">دفعة واحدة</div>
      <div class="pc-sub" id="pc-life-sub">سعر المؤسسين الأوائل. يرتفع بعد عدد محدود من المقاعد.</div>
      <div id="founder-live" style="margin:10px 0 4px"></div>
      <div class="pc-features">
        <div class="pc-f" id="pc-life-f1">كل مميزات الأولوية، للأبد</div>
        <div class="pc-f" id="pc-life-f2">أعلى مستوى وصول للسوق</div>
        <div class="pc-f" id="pc-life-f3">شارة المؤسس على ملفك</div>
        <div class="pc-f" id="pc-life-f4">كل المزايا المستقبلية مشمولة</div>
      </div>
      <button class="pc-btn-lifetime" id="pc-life-btn" onclick="openUpgradeModal('lifetime')">احجز كمؤسس — $199</button>
    </div>
  </div>
</div>

<!-- ════ WATCHING TAB — user's tracked events ══════════════════════ -->
<div class="section" data-tab="watching">
  <div class="x-bar"><h2 id="watch-title">مراقباتي</h2></div>
  <div id="watch-content">
    <div class="acc-block">
      <div class="acc-h" id="watch-h">شوف فعالياتك</div>
      <div class="acc-sub" id="watch-sub">اكتب بريدك لعرض الفعاليات اللي تتابعها — نبهنك لحظة رجوع المقاعد.</div>
      <div class="acc-row">
        <input type="email" class="modal-input" id="watch-email" placeholder="your@email.com" autocomplete="email" style="margin-bottom:0"/>
        <button class="gbtn" style="padding:13px 24px;font-size:14px;border-radius:11px;white-space:nowrap" onclick="watchLookup()" id="watch-btn">عرض</button>
      </div>
    </div>
    <div id="watch-list" style="margin-top:18px"></div>
  </div>
</div>

<!-- ════ ALERTS TAB — real DB activity feed ════════════════════════ -->
<div class="section" data-tab="alerts">
  <div class="x-bar"><h2 id="alerts-title">التنبيهات</h2><button type="button" onclick="loadAlertsFeed();loadReturnInsight()" id="alerts-refresh">تحديث</button></div>
  <div class="x-card" id="x-insight" style="display:none"><div class="x-card-h" data-en="When do tickets usually return?">متى ترجع التذاكر عادة؟</div><p></p></div>
  <div class="x-tl" id="alerts-list" style="margin-top:10px">
    ${feed.length === 0 ? `
    <div class="afeed-empty">
      <div style="font-size:36px;opacity:.35;margin-bottom:10px">🔔</div>
      <div style="color:#fff;font-weight:700;font-size:15px;margin-bottom:6px">ما فيه تنبيهات حتى الآن</div>
      <div style="margin-bottom:18px;max-width:380px;margin-left:auto;margin-right:auto">إذا رجعت مقاعد أو ظهرت فرصة على حدث تتابعه، بنعرض التنبيه هنا.</div>
      <button class="gbtn" style="padding:12px 18px;font-size:14px;border-radius:10px;max-width:260px" onclick="goHomeAndAddEvent()">أضف حدث للمتابعة</button>
    </div>` : feed.slice(0, 30).map((f: any) => {
      const cls = f.type === 'alert_sent' ? 'x-al a-seat'
                : f.type === 'status_change' ? 'x-al a-sale'
                : 'x-al';
      const t = new Date(f.createdAt);
      const rh = (t.getUTCHours() + 3) % 24;
      const time = `${String(rh).padStart(2,'0')}:${String(t.getUTCMinutes()).padStart(2,'0')}`;
      return `<div class="${cls}"><div class="x-date"><b>${time}</b></div><div class="x-al-m">${escapeHtml(f.message || '')}</div></div>`;
    }).join('')}
  </div>
</div>

<footer id="ftr">© 2026 SEATX · BUILT FOR FANS · 🇸🇦 SAUDI ARABIA</footer>
<div style="text-align:center;padding:0 16px 22px;font-size:12px;color:var(--muted)"><a href="/terms" style="color:var(--muted2);margin:0 8px">الشروط</a><a href="/privacy" style="color:var(--muted2);margin:0 8px">الخصوصية</a><a href="/terms#refund" style="color:var(--muted2);margin:0 8px">الاسترداد</a><a href="/terms#contact" style="color:var(--muted2);margin:0 8px">تواصل</a><div style="margin-top:6px">يُشغّل هذا المنتج من قبل inventive gaze, LLC · hala@inab.app</div></div>

<!-- ════ BOTTOM NAV — terminal-minimal, mobile only ════════════════ -->
<!-- See docs/design.md §5. Outline SVG icons, no emoji, no fills, no glow. -->
<nav class="bnav" id="bnav" role="navigation" aria-label="Primary">
  <button class="bnav-item active" data-target="home" onclick="switchTab('home')" aria-label="الرئيسية">
    <svg class="bnav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3 9.6L12 3l9 6.6V20a1 1 0 0 1-1 1h-5v-7h-6v7H4a1 1 0 0 1-1-1V9.6z"/>
    </svg>
    <div class="bnav-label" id="bnav-home">الرئيسية</div>
  </button>
  <button class="bnav-item" data-target="trending" onclick="switchTab('trending')" aria-label="الأكثر تداولًا">
    <svg class="bnav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="3 17 9 11 13 15 21 7"/>
      <polyline points="14 7 21 7 21 14"/>
    </svg>
    <div class="bnav-label" id="bnav-trending">الأكثر تداولًا</div>
  </button>
  <button class="bnav-item" data-target="watching" onclick="switchTab('watching')" aria-label="مراقباتي">
    <svg class="bnav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/>
      <circle cx="12" cy="12" r="3"/>
    </svg>
    <div class="bnav-label" id="bnav-watching">مراقباتي</div>
  </button>
  <button class="bnav-item" data-target="alerts" onclick="switchTab('alerts')" aria-label="التنبيهات">
    <svg class="bnav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/>
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>
    </svg>
    <div class="bnav-label" id="bnav-alerts">التنبيهات</div>
  </button>
  <button class="bnav-item" data-target="account" onclick="switchTab('account')" aria-label="حسابي">
    <svg class="bnav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <circle cx="12" cy="8" r="4"/>
      <path d="M4 21c0-4.4 3.6-8 8-8s8 3.6 8 8"/>
    </svg>
    <div class="bnav-label" id="bnav-account">حسابي</div>
  </button>
</nav>

<script>
// ── Install-to-home-screen (PWA) ──────────────────────────────────────────────
// Capture the browser's install prompt as early as possible so our own
// "تثبيت" button drives it (instead of waiting for the browser's own banner).
var deferredInstallPrompt = null;
window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); deferredInstallPrompt = e; maybeShowInstall(); });
window.addEventListener('appinstalled', function () { deferredInstallPrompt = null; var b = document.getElementById('install-bar'); if (b) b.style.display = 'none'; });
function seatxStandalone() { try { return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true; } catch (_) { return false; } }
function seatxIsIOS() { return /iphone|ipad|ipod/i.test(navigator.userAgent || ''); }
function maybeShowInstall() {
  if (seatxStandalone()) return;                              // already installed
  try { if (sessionStorage.getItem('seatx_hide_install') === '1') return; } catch (_) {}
  var b = document.getElementById('install-bar'); if (b) b.style.display = 'flex';
}
function dismissInstall() { try { sessionStorage.setItem('seatx_hide_install', '1'); } catch (_) {} var b = document.getElementById('install-bar'); if (b) b.style.display = 'none'; }
async function doInstall() {
  if (deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    try { var c = await deferredInstallPrompt.userChoice; if (c && c.outcome === 'accepted') { var b = document.getElementById('install-bar'); if (b) b.style.display = 'none'; } } catch (_) {}
    deferredInstallPrompt = null;
  } else {
    // iOS (no beforeinstallprompt) or the event hasn't fired yet → manual steps.
    var m = document.getElementById('ios-install'); if (m) m.style.display = 'flex';
  }
}

const EVENTS = ${ej};
const FEED = ${fj};
const SHARE_BASE = location.origin;

const T = {
  en: {
    navMyAlerts: 'Account', navStart: 'Start watching',
    qhLabel: '🔔 Paste a ticket link — we alert you if seats return',
    qhBtn: 'Alert me',
    qhHint: 'Copy the link from the match page on webook or Ticketmaster',
    qhOr: 'or ', qhDemo: 'try a demo event',
    qhPlaceholder: 'Paste ticket link here...',
    ep: 'Saudi seat market · Live',
    hm: "Don't miss the ticket", ha: 'if it comes back.',
    hs: "SeatX watches the event and alerts you the moment an opportunity appears: seats returned, demand spiked, or a new movement on the same event.",
    hb1: 'Start watching', hb2: "I'm in a queue",
    sl1: 'Watching now', sl2: 'Check speed', sl3: 'Events live',
    mpt: 'Event opportunities', mps: 'Last movement seconds ago',
    dbl: 'Demand pressure', mhl: '🔥 Hottest right now',
    ft1: 'I have the event link', ft2: 'Paste a Webook or Ticketmaster link — SeatX alerts you if seats return.',
    fl1: 'Event name', fl2: 'Ticket URL',
    afb: '🔔 Notify me if seats return', fn: 'Free · No account needed · Live alerts',
    titlePh: 'e.g. Al Hilal vs Al Nassr', urlPh: 'Paste event link',
    trndE: '🔥 Opportunities', trndT: 'Events where tickets might come back',
    see: 'Live events', set: 'What people are watching',
    srt1: 'Demand', srt2: 'Watchers', srt3: 'Recent',
    empt: 'No events yet', emps: 'Add the first event above to start tracking ↑',
    // Why-now section (real DB stats below)
    whyPulse: 'Live market', whyTitle: 'The market is moving now',
    whySub: 'Every second, an event shifts. Faster catches. Slower misses.',
    whyL1: 'Events in the market', whyL2: 'Active watchers', whyL3: 'Moves in the last 24h',
    // Pricing — sells priority/speed/access, not features or limits
    prcEye: 'Pricing', prcH1: 'Speed decides who catches and who misses',
    prcSub: "We don't sell tickets or skip queues. We sell <strong style='color:#fff'>priority</strong> and <strong style='color:#fff'>speed</strong> of the alert.",
    pcProName: 'Priority', pcProPeriod: 'per month · founder price',
    pcProTag: 'Fastest alerts. Priority monitoring.',
    pcProF1: 'Live alerts the second seats return',
    pcProF2: 'Priority monitoring (faster than free)',
    pcProF3: 'Watch more than one event at a time',
    pcProBtn: 'Lock $9/mo for life',
    pcLifeBadge: '💎 Founding Users · Early only',
    pcLifeName: 'Lifetime access', pcLifePeriod: 'one-time',
    pcLifeSub: 'Founding-user price. Increases after a limited number of seats.',
    pcLifeF1: 'All Priority features, forever',
    pcLifeF2: 'Highest market access tier',
    pcLifeF3: 'Founder badge on your profile',
    pcLifeF4: 'All future features included',
    pcLifeBtn: 'Claim founder access — $199',
    footer: '© 2026 SEATX · BUILT FOR FANS · 🇸🇦 SAUDI ARABIA',
    cdl: 'Next check', watching: 'watching', spiking: 'Spiking',
    alertBtn: 'Get Alert', emailPh: 'your@email.com',
    statusAvailable: '⚡ Available', statusMaybe: '👀 Maybe', statusWatching: '○ Watching',
    demandVeryHigh: '🔥 On Fire', demandHigh: '⚡ High Demand', demandMedium: '👀 Picking Up', demandLow: '○ Watching',
    fomoVeryHigh: '🔥 Selling fast — high demand', fomoHigh: '⚡ People joining right now', fomoMedium: '👀 Demand picking up',
    upgradeTitle: 'Join the {plan} waitlist', upgradeSub: 'Checkout opens soon. Drop your email and we\\'ll let you know first.',
    upgradeBtn: 'Join waitlist', upgradeJoined: '✅ You\\'re on the list. We\\'ll email you when checkout opens.',
    upgradeEntry: 'Entry ($9/mo)', upgradePro: 'Pro — $9/mo for life (founder, then $19)', upgradeLifetime: 'Lifetime ($199)',
    shareTitle: 'Share this event', shareWA: 'WhatsApp', shareTW: 'X / Twitter', shareCopy: 'Copy link', shareCopied: '✓ Copied!',
    shareText: 'Check this on SeatX',
    myAlertsTitle: 'My Alerts', myAlertsSub: 'Enter your email to see events you are tracking.',
    myAlertsBtn: 'Show my alerts', myAlertsEmpty: 'No alerts yet. Track an event to start.',
    popupTitle: '⚡ Event added!', popupSub: 'Enter your email to get alerted the second seats become available.',
    popupBtn: 'Get alerts →', popupSkip: 'Skip for now',
    closeBtn: 'Close',
    invalidEmail: 'Enter valid email', invalidUrl: 'Paste a valid link', fillAll: 'Fill all fields',
    adding: 'Adding...', sending: 'Sending...', error: 'Something went wrong', limitMsg: 'Free plan: 1 active event. Upgrade for more.',
    // Tab labels (bottom nav)
    tabHome: 'Home', tabTrending: 'Trending', tabWatching: 'Watching', tabAlerts: 'Alerts', tabAccount: 'Account',
    // Trending tab
    trendTitle: 'Hottest right now', trendLink: 'See all',
    trendEmptyTitle: 'No opportunities tracked yet', trendEmptyBody: "Add the first event you want to follow — if seats return or an official opportunity appears, we'll notify you.",
    // Watching tab
    watchTitle: 'My watching', watchH: 'See your events', watchSub: 'Enter your email to see the events you are tracking — we alert you the second seats return.',
    watchBtn: 'Show', watchEmptyTitle: 'No events yet', watchEmptyBody: 'Go to Home and paste your first event link.',
    // Alerts tab
    alertsTitle: 'Alerts', alertsRefresh: 'Refresh',
    alertsEmptyTitle: 'No alerts yet', alertsEmptyBody: "If seats return or an opportunity appears on an event you're watching, the alert shows here.",
    // Account tab
    accTitle: 'My account', accSubtitle: 'Your plan, alerts and language',
    accPlanH: 'Current plan', accPlanName: 'Free', accPlanLimit: '1 active event maximum',
    accUpgradeBtn: 'Upgrade',
    accNotifH: 'Alerts',
    notifPushOn: '✓ Live push alerts enabled',
    notifPushOff: '○ Push alerts not enabled yet',
    notifPushBlocked: '○ Browser blocked push notifications',
    notifPushUnsupported: 'Push not supported on this device',
    notifEmailOn: '📧 ',
    notifEmailOff: '○ No email saved yet',
    accNotifHint: 'Enable alerts by subscribing to your first event on the Home tab.',
    accLangH: 'Language',
    // Why-now zero-state
    whyMonitor: 'Watching for opportunities',
    whyL3Zero: 'Live — any movement reaches you',
    // Queue Mode section (separate flow, honest disclaimer)
    qmTitle: "Stuck in a queue with a high number?",
    qmSub: "SeatX can't move you up the queue. But we CAN watch for a second opportunity on the same event: another official link, a new drop, a different package, or a meaningful change in availability.",
    qmB1: "We don't bypass the queue",
    qmB2: 'We look for a second opportunity on the same event',
    qmB3: 'We notify you if a different official path appears',
    qmB4: "We help you decide if the wait is worth it",
    qmLName: 'Event name', qmLSource: 'Which source are you waiting on?',
    qmLPos: 'Your queue position', qmLOptional: '(optional)',
    qmLUrl: 'Queue link', qmLEmail: 'Email for alerts',
    qmEventPh: 'e.g. Mohammed Abdu concert, UFC Riyadh',
    qmSourcePick: 'Pick a source', qmPosPh: 'e.g. 24,500',
    qmUrlPh: 'Paste the waiting-room link',
    qmSubmit: 'Find me a second opportunity',
    qmConfirm: "Done. Stay in the queue if you want — SeatX is now watching for a second opportunity on the same event. If another link, a new drop, a different package, or a meaningful availability change appears, we'll notify you.",
    qmDisclaimer: "SeatX doesn't bypass queues, doesn't buy on your behalf, and doesn't guarantee tickets.",
    qmNeedEvent: 'Enter the event name first',
    // Entry mode 2 — request by name
    rqTitle: "No link? Just tell us the event", rqSub: "Type the event you want and SeatX alerts you the moment its tickets are available — no searching on your part.",
    rqLName: 'Event name', rqLCity: 'City', rqOptional: '(optional)', rqLEmail: 'Email for the alert',
    rqBtn: '🔔 Alert me when tickets are available', rqNote: 'Free · No account · We alert you the moment we find tickets',
    rqEventPh: 'e.g. Al Hilal vs Al Nassr, a concert, Riyadh Season', rqCityPh: 'Riyadh, Jeddah, ...',
    rqNeedEvent: 'Enter the event name', rqConfirm: "Done — we saved your request for “{ev}”. The moment its tickets are available, we'll alert your email.",
    // Queue Mode segmented source button (label for "Other"; vendor names stay as-is)
    qmSegOther: 'Other',
    // Queue Mode success card
    qmResultTitle: 'Your request is saved',
    qmResultBody: "SeatX is now watching for any second official opportunity around this event. If another official link, a new drop, a different package, or a meaningful availability change appears, we'll notify you.",
    qmSummaryEvent: 'Event', qmSummarySource: 'Source', qmSummaryPosition: 'Queue position',
    qmSummaryStatus: 'Status', qmSummaryLast: 'Last update', qmSummaryDash: '—',
    qmStatusSearching: 'Watching for a second opportunity', qmTimeNow: 'just now',
    qmWatchTitle: "What we're watching for",
    qmWatchB1: 'Another official link', qmWatchB2: 'A new drop',
    qmWatchB3: 'A different package',  qmWatchB4: 'A meaningful change in availability',
    qmAnother: 'Submit another request',
    // Trending empty state CTAs
    trendEmptyCta: 'Add an event to watch', trendEmptyCta2: "I'm in a queue",
    // Watching empty + error states
    watchEmptyTitle: "You don't have any watches yet",
    watchEmptyBody: 'Add an event from Home, and your watches will show here.',
    watchErrorTitle: "We couldn't load your watches",
    watchErrorBody: 'Double-check the email, or try again.',
    watchErrorRetry: 'Try again',
    // Shared empty-CTA label + loading
    emptyCtaAdd: 'Add an event', loading: 'Loading...',
  },
  ar: {
    navMyAlerts: 'حسابي', navStart: 'ابدأ المتابعة',
    qhLabel: '🔔 ألصق رابط الحدث — ننبّهك إذا رجعت المقاعد',
    qhBtn: 'نبّهني',
    qhHint: 'انسخ الرابط من صفحة المباراة في webook أو تكت ماستر',
    qhOr: 'أو ', qhDemo: 'جرّب بدون رابط',
    qhPlaceholder: 'الصق رابط التذاكر هنا...',
    ep: 'سوق المقاعد السعودي · مباشر',
    hm: 'لا تفوّت التذكرة', ha: 'إذا رجعت.',
    hs: 'SeatX يتابع الحدث وينبّهك إذا ظهرت فرصة: مقاعد رجعت، ضغط ارتفع، أو حركة جديدة على نفس الحدث.',
    hb1: 'ابدأ المتابعة', hb2: 'أنا داخل كيو',
    sl1: 'يتابعون الآن', sl2: 'سرعة الفحص', sl3: 'فعاليات مباشرة',
    mpt: 'فرص الحدث', mps: 'آخر حركة قبل ثوانٍ',
    dbl: 'الضغط على الحدث', mhl: '🔥 الأقرب لفرصة الآن',
    ft1: 'عندي رابط الحدث', ft2: 'ألصق رابط ويبوك أو تيكت ماستر، وSeatX ينبّهك إذا رجعت المقاعد.',
    fl1: 'اسم الحدث', fl2: 'رابط التذاكر',
    afb: '🔔 نبّهني إذا رجعت المقاعد', fn: 'مجاني · بدون حساب · تنبيهات لحظية',
    titlePh: 'مثال: الهلال × النصر', urlPh: 'ألصق رابط الحدث',
    trndE: '🔥 فرص', trndT: 'فعاليات ممكن ترجع فيها فرص',
    see: 'الفعاليات المباشرة', set: 'ما يتابعه الناس الآن',
    srt1: 'الطلب', srt2: 'المتابعون', srt3: 'الأحدث',
    empt: 'لا فعاليات بعد', emps: 'أضف أول فعالية للمتابعة ↑',
    // Why-now section
    whyPulse: 'السوق المباشر', whyTitle: 'السوق يتحرك الآن',
    whySub: 'كل ثانية، فعالية تتغيّر. الأسرع يمسك. المتأخر يفوّته.',
    whyL1: 'فعالية في السوق', whyL2: 'متابع نشط', whyL3: 'تحرّك في آخر ٢٤ ساعة',
    // Pricing — السرعة والأولوية، ليس features أو حدود
    prcEye: 'الأسعار', prcH1: 'السرعة تحدّد من يمسك ومن يفوّته',
    prcSub: 'ما نبيع تذاكر ولا نتجاوز الكيو. نبيع <strong style="color:#fff">الأولوية</strong> و<strong style="color:#fff">السرعة</strong> في التنبيه.',
    pcProName: 'الأولوية', pcProPeriod: 'شهرياً · سعر المؤسسين للأوائل',
    pcProTag: 'أسرع تنبيهات. أولوية فحص.',
    pcProF1: 'تنبيهات لحظية لما المقاعد ترجع',
    pcProF2: 'أولوية فحص أعلى من المجاني',
    pcProF3: 'تابع أكثر من فعالية بنفس الوقت',
    pcProBtn: 'اقفل ٩$ شهريًا مدى الحياة',
    pcLifeBadge: '💎 المؤسسون · للأوائل',
    pcLifeName: 'وصول مدى الحياة', pcLifePeriod: 'دفعة واحدة',
    pcLifeSub: 'سعر المؤسسين الأوائل. يرتفع بعد عدد محدود من المقاعد.',
    pcLifeF1: 'كل مميزات الأولوية، للأبد',
    pcLifeF2: 'أعلى مستوى وصول للسوق',
    pcLifeF3: 'شارة المؤسس على ملفك',
    pcLifeF4: 'كل المزايا المستقبلية مشمولة',
    pcLifeBtn: 'احجز كمؤسس — $199',
    footer: '© 2026 SEATX · صُنع للمشجعين · 🇸🇦 المملكة العربية السعودية',
    cdl: 'الفحص القادم', watching: 'يتابعون', spiking: 'يرتفع',
    alertBtn: 'تنبّهني', emailPh: 'بريدك@مثال.com',
    statusAvailable: '⚡ متاح', statusMaybe: '👀 ربما', statusWatching: '○ قيد المراقبة',
    demandVeryHigh: '🔥 ملتهب', demandHigh: '⚡ طلب مرتفع', demandMedium: '👀 يرتفع', demandLow: '○ هادئ',
    fomoVeryHigh: '🔥 يُباع بسرعة — طلب مرتفع', fomoHigh: '⚡ مستخدمون ينضمّون الآن', fomoMedium: '👀 الطلب يرتفع',
    upgradeTitle: 'انضم لقائمة انتظار {plan}', upgradeSub: 'الدفع يفتح قريباً. اترك بريدك ونعلمك أول واحد.',
    upgradeBtn: 'انضم', upgradeJoined: '✅ أنت في القائمة. سنراسلك عند فتح الدفع.',
    upgradeEntry: 'Entry ($9/شهر)', upgradePro: 'Pro — ٩$/شهر مدى الحياة (للأوائل، بعدها ١٩$)', upgradeLifetime: 'Lifetime ($199)',
    shareTitle: 'شارك الفعالية', shareWA: 'واتساب', shareTW: 'تويتر', shareCopy: 'نسخ الرابط', shareCopied: '✓ تم النسخ!',
    shareText: 'شيك على هذا في SeatX',
    myAlertsTitle: 'تنبيهاتي', myAlertsSub: 'اكتب بريدك لرؤية الفعاليات اللي تتابعها.',
    myAlertsBtn: 'اعرض تنبيهاتي', myAlertsEmpty: 'لا توجد تنبيهات بعد. تابع فعالية للبدء.',
    popupTitle: '⚡ تم إضافة الفعالية!', popupSub: 'اكتب بريدك لتصلك تنبيهات لحظة توفر المقاعد.',
    popupBtn: 'تنبيهاتي ←', popupSkip: 'لاحقاً',
    closeBtn: 'إغلاق',
    invalidEmail: 'أدخل بريدًا صحيحًا', invalidUrl: 'الصق رابطاً صحيحاً', fillAll: 'أكمل جميع الحقول',
    adding: 'جاري الإضافة...', sending: 'جاري الإرسال...', error: 'حصل خطأ', limitMsg: 'الخطة المجانية: فعالية واحدة نشطة. ارقِ لمزيد.',
    // Tab labels (bottom nav)
    tabHome: 'الرئيسية', tabTrending: 'الأكثر تداولًا', tabWatching: 'مراقباتي', tabAlerts: 'التنبيهات', tabAccount: 'حسابي',
    // Trending tab
    trendTitle: 'الأكثر تداولًا الآن', trendLink: 'عرض الكل',
    trendEmptyTitle: 'ما فيه فرص مرصودة الآن', trendEmptyBody: 'أضف أول حدث تبي تتابعه، وإذا رجعت مقاعد أو ظهرت فرصة رسمية بننبّهك.',
    // Watching tab
    watchTitle: 'مراقباتي', watchH: 'شوف فعالياتك', watchSub: 'اكتب بريدك لعرض الفعاليات اللي تتابعها — نبّهك لحظة رجوع المقاعد.',
    watchBtn: 'عرض', watchEmptyTitle: 'لسه ما تتابع أي فعالية', watchEmptyBody: 'روح للرئيسية وألصق رابط أول فعالية.',
    // Alerts tab
    alertsTitle: 'التنبيهات', alertsRefresh: 'تحديث',
    alertsEmptyTitle: 'ما فيه تنبيهات حتى الآن', alertsEmptyBody: 'إذا رجعت مقاعد أو ظهرت فرصة على حدث تتابعه، بنعرض التنبيه هنا.',
    // Account tab
    accTitle: 'حسابي', accSubtitle: 'خطتك وتنبيهاتك ولغتك',
    accPlanH: 'خطتك الحالية', accPlanName: 'مجاني', accPlanLimit: 'فعالية واحدة نشطة كحد أقصى',
    accUpgradeBtn: 'الترقية',
    accNotifH: 'التنبيهات',
    notifPushOn: '✓ تنبيهات لحظية مفعّلة',
    notifPushOff: '○ تنبيهات الويب غير مفعّلة بعد',
    notifPushBlocked: '○ تنبيهات الويب محجوبة من المتصفح',
    notifPushUnsupported: 'الجهاز لا يدعم تنبيهات الويب',
    notifEmailOn: '📧 ',
    notifEmailOff: '○ ما اتسجّل بريد بعد',
    accNotifHint: 'فعّل التنبيهات من خلال الاشتراك بأول فعالية في تبويب «الرئيسية».',
    accLangH: 'اللغة',
    // Why-now zero-state
    whyMonitor: 'نتابع الفرص',
    whyL3Zero: 'مباشر — أي حركة توصلك',
    // Queue Mode (نص صريح: ما نتجاوز الكيو)
    qmTitle: 'داخل كيو ورقمك بعيد؟',
    qmSub: 'SeatX ما يقدر يقدّمك في الطابور. لكن نقدر نبحث لك عن فرصة ثانية لنفس الحدث: رابط رسمي آخر، دفعة جديدة، باقة مختلفة، أو تغير مهم في التوفر.',
    qmB1: 'ما نتجاوز الطابور',
    qmB2: 'نبحث عن فرص ثانية لنفس الحدث',
    qmB3: 'ننبّهك إذا ظهر مسار رسمي مختلف',
    qmB4: 'نساعدك تعرف هل الانتظار يستاهل',
    qmLName: 'اسم الحدث', qmLSource: 'المصدر اللي أنت منتظر فيه',
    qmLPos: 'رقمك في الانتظار', qmLOptional: '(اختياري)',
    qmLUrl: 'رابط الكيو', qmLEmail: 'بريدك للتنبيه',
    qmEventPh: 'مثال: حفلة محمد عبده، UFC Riyadh',
    qmSourcePick: 'اختر المصدر', qmPosPh: 'مثال: 24,500',
    qmUrlPh: 'ألصق رابط الانتظار',
    qmSubmit: 'ابحث عن فرصة ثانية',
    qmConfirm: 'تمام. خلّك في الكيو إذا تبغى، وSeatX بيراقب أي فرصة ثانية حول نفس الحدث. إذا ظهر رابط آخر، دفعة جديدة، باقة مختلفة، أو تغير مهم في التوفر، بننبّهك.',
    qmDisclaimer: 'SeatX لا يتجاوز الكيو، لا يشتري بدالك، ولا يضمن التذاكر.',
    qmNeedEvent: 'اكتب اسم الحدث أولًا',
    // Entry mode 2 — request by name
    rqTitle: 'ما عندك رابط؟ قل لنا الحدث', rqSub: 'اكتب اسم الحدث اللي تبيه، وSeatX يوصّلك تنبيه لما تتوفر تذاكره — بدون ما تدوّر بنفسك.',
    rqLName: 'اسم الحدث', rqLCity: 'المدينة', rqOptional: '(اختياري)', rqLEmail: 'بريدك للتنبيه',
    rqBtn: '🔔 نبّهني لما تتوفر التذاكر', rqNote: 'مجاني · بدون حساب · ننبّهك أول ما نلقى تذاكره',
    rqEventPh: 'مثال: الهلال × النصر، حفلة محمد عبده، موسم الرياض', rqCityPh: 'الرياض، جدة، ...',
    rqNeedEvent: 'اكتب اسم الحدث', rqConfirm: 'تمام — سجّلنا طلبك على «{ev}». أول ما تتوفر تذاكره بننبّهك على بريدك.',
    // Queue Mode segmented source button
    qmSegOther: 'غير ذلك',
    // Queue Mode success card
    qmResultTitle: 'تم حفظ طلبك',
    qmResultBody: 'SeatX بيراقب أي فرصة رسمية ثانية حول هذا الحدث. إذا ظهر رابط رسمي آخر، دفعة جديدة، باقة مختلفة، أو تغير مهم في التوفر، بننبّهك.',
    qmSummaryEvent: 'اسم الحدث', qmSummarySource: 'المصدر', qmSummaryPosition: 'رقم الانتظار',
    qmSummaryStatus: 'الحالة', qmSummaryLast: 'آخر تحديث', qmSummaryDash: '—',
    qmStatusSearching: 'نبحث عن فرصة ثانية', qmTimeNow: 'الآن',
    qmWatchTitle: 'وش نراقب؟',
    qmWatchB1: 'رابط رسمي آخر', qmWatchB2: 'دفعة جديدة',
    qmWatchB3: 'باقة مختلفة',    qmWatchB4: 'تغير مهم في التوفر',
    qmAnother: 'إرسال طلب ثاني',
    // Trending empty state CTAs
    trendEmptyCta: 'أضف حدث للمتابعة', trendEmptyCta2: 'أنا داخل كيو',
    // Watching empty + error states
    watchEmptyTitle: 'ما عندك مراقبات بعد',
    watchEmptyBody: 'أضف حدث من الرئيسية، وبعدها بتظهر مراقباتك هنا.',
    watchErrorTitle: 'ما قدرنا نحمّل مراقباتك',
    watchErrorBody: 'تأكد من الإيميل أو جرّب مرة ثانية.',
    watchErrorRetry: 'جرّب مرة ثانية',
    // Shared empty-CTA label + loading
    emptyCtaAdd: 'أضف حدث', loading: 'جاري التحميل...',
  }
};

let lang = 'en';
let pendingEventId = null;

// Deliberately NOT named after the native scroll method: an inline handler
// runs inside with(element), and every element already carries the DOM
// scroll method (x,y signature). A same-named global is shadowed by the
// element's method, so the id string is read as an x-coordinate -> NaN ->
// no scroll. goToSection sidesteps that, and also stops a global from
// shadowing the real window scroll method used elsewhere.
function goToSection(id) { document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' }); }
function s(id, v) { const e = document.getElementById(id); if (e) e.textContent = v; }
function sPh(id, v) { const e = document.getElementById(id); if (e) e.placeholder = v; }

function setLang(l) {
  lang = l;
  const isAr = l === 'ar';
  document.documentElement.lang = l;
  document.documentElement.dir = isAr ? 'rtl' : 'ltr';
  document.body.className = isAr ? 'ar' : 'en';
  document.querySelectorAll('.lb').forEach((b, i) => b.classList.toggle('on', i === (isAr ? 1 : 0)));
  const t = T[l];
  // n-si is now icon-only (docs/design.md §5). Set aria-label/title only.
  var nsi = document.getElementById('n-si');
  if (nsi) { nsi.setAttribute('aria-label', t.navMyAlerts); nsi.setAttribute('title', t.navMyAlerts); }
  // Desktop top-nav tabs (.ntab) — mirror tab labels
  s('ntab-home', t.tabHome); s('ntab-trending', t.tabTrending);
  s('ntab-watching', t.tabWatching); s('ntab-alerts', t.tabAlerts);
  s('qhl', t.qhLabel); s('qh-btn', t.qhBtn); s('qh-hint', t.qhHint); s('qh-or', t.qhOr); s('qh-demo', t.qhDemo);
  // Don't set qh-url placeholder here — startRotatingPlaceholder owns it so
  // it rotates through Saudi-flavored prompts (الهلال × النصر / ويبوك / موسم الرياض / UFC).
  if (typeof startRotatingPlaceholder === 'function') startRotatingPlaceholder();
  s('ep', t.ep); s('hm', t.hm); s('ha', t.ha); s('hs', t.hs);
  s('hb1', t.hb1); s('hb2', t.hb2);
  s('sl1', t.sl1); s('sl2', t.sl2); s('sl3', t.sl3);
  s('mpt', t.mpt); s('mps', t.mps); s('dbl', t.dbl); s('mhl', t.mhl);
  s('ft1', t.ft1); s('ft2', t.ft2); s('fl1', t.fl1); s('fl2', t.fl2);
  s('afb', t.afb); s('fn', t.fn);
  sPh('ev-t', t.titlePh); sPh('ev-u', t.urlPh);
  s('trnd-e', t.trndE); s('trnd-t', t.trndT);
  s('see', t.see); s('set', t.set);
  s('srt1', t.srt1); s('srt2', t.srt2); s('srt3', t.srt3);
  s('empt', t.empt); s('emps', t.emps);
  // Why-now section (replaces How-it-works)
  s('why-pulse-label', t.whyPulse); s('why-title', t.whyTitle); s('why-sub', t.whySub);
  s('why-l1', t.whyL1); s('why-l2', t.whyL2); s('why-l3', t.whyL3);
  // Pricing — 2 cards (Pro + Lifetime Founders). Entry card was removed in the
  // landing pass; pcEntry* keys are intentionally gone.
  s('prc-eye', t.prcEye); s('prc-h1', t.prcH1);
  // prc-sub contains inline <strong> bold accents — use innerHTML, not textContent.
  var prcSubEl = document.getElementById('prc-sub');
  if (prcSubEl) prcSubEl.innerHTML = t.prcSub;
  s('pc-pro-name', t.pcProName); s('pc-pro-period', t.pcProPeriod); s('pc-pro-tag', t.pcProTag);
  s('pc-pro-f1', t.pcProF1); s('pc-pro-f2', t.pcProF2); s('pc-pro-f3', t.pcProF3);
  s('pc-pro-btn', t.pcProBtn);
  applyProPer();
  s('pc-life-badge', t.pcLifeBadge); s('pc-life-name', t.pcLifeName); s('pc-life-period', t.pcLifePeriod);
  s('pc-life-sub', t.pcLifeSub);
  s('pc-life-f1', t.pcLifeF1); s('pc-life-f2', t.pcLifeF2); s('pc-life-f3', t.pcLifeF3); s('pc-life-f4', t.pcLifeF4);
  s('pc-life-btn', t.pcLifeBtn);
  // Tab labels (bottom nav)
  s('bnav-home', t.tabHome); s('bnav-trending', t.tabTrending);
  s('bnav-watching', t.tabWatching); s('bnav-alerts', t.tabAlerts);
  s('bnav-account', t.tabAccount);
  // Trending tab
  s('trnd-t', t.trendTitle); s('trnd-link', t.trendLink);
  // Watching tab
  s('watch-title', t.watchTitle); s('watch-h', t.watchH);
  s('watch-sub', t.watchSub); s('watch-btn', t.watchBtn);
  // Alerts tab
  s('alerts-title', t.alertsTitle); s('alerts-refresh', t.alertsRefresh);
  // Account tab — settings only (no email lookup; lives in Watching tab now)
  s('acc-title', t.accTitle); s('acc-subtitle', t.accSubtitle);
  s('acc-plan-h', t.accPlanH); s('acc-plan-name', t.accPlanName);
  s('acc-plan-limit', t.accPlanLimit); s('acc-upgrade-btn', t.accUpgradeBtn);
  s('acc-notif-h', t.accNotifH); s('acc-lang-h', t.accLangH);
  s('acc-notif-hint', t.accNotifHint);
  // Notification status text is owned by renderAccountStatus() — re-run after
  // lang switch so the message reflects current state in the chosen language.
  if (typeof renderAccountStatus === 'function') renderAccountStatus();
  // Account language toggle reflects current lang
  document.querySelectorAll('.acc-ltog button').forEach((b, i) => b.classList.toggle('on', i === (isAr ? 1 : 0)));
  // Why-now zero-state copy (only present when alerts_24h was 0 at SSR)
  s('why-monitor', t.whyMonitor);
  // Queue Mode — title, copy, bullets, labels, placeholders, disclaimer
  s('qm-title', t.qmTitle); s('qm-sub', t.qmSub);
  s('qm-l-name', t.qmLName); s('qm-l-source', t.qmLSource);
  // Optional-label slots use innerHTML so the (optional) tag stays subtle.
  var qmLPos = document.getElementById('qm-l-pos');
  if (qmLPos) qmLPos.innerHTML = t.qmLPos + ' <span style="color:var(--muted);font-weight:400">' + t.qmLOptional + '</span>';
  var qmLUrl = document.getElementById('qm-l-url');
  if (qmLUrl) qmLUrl.innerHTML = t.qmLUrl + ' <span style="color:var(--muted);font-weight:400">' + t.qmLOptional + '</span>';
  s('qm-l-email', t.qmLEmail); s('qm-btn', t.qmSubmit); s('qm-disclaimer', t.qmDisclaimer);
  // Entry mode 2 — request by name
  s('rq-title', t.rqTitle); s('rq-sub', t.rqSub);
  s('rq-l-name', t.rqLName); s('rq-l-email', t.rqLEmail);
  s('rq-btn', t.rqBtn); s('rq-note', t.rqNote); s('rq-optional', t.rqOptional);
  sPh('rq-event', t.rqEventPh); sPh('rq-city', t.rqCityPh);
  // rq-l-city has an inline (optional) span — set via innerHTML to keep it.
  var rqLCity = document.getElementById('rq-l-city');
  if (rqLCity) rqLCity.innerHTML = t.rqLCity + ' <span style="color:var(--muted);font-weight:400" id="rq-optional">' + t.rqOptional + '</span>';
  sPh('qm-event', t.qmEventPh); sPh('qm-pos', t.qmPosPh); sPh('qm-url', t.qmUrlPh);
  // Bullet list (4 items) — re-rendered as innerHTML on lang switch.
  var qmBul = document.getElementById('qm-bullets');
  if (qmBul) qmBul.innerHTML = '<li>· ' + t.qmB1 + '</li><li>· ' + t.qmB2 + '</li><li>· ' + t.qmB3 + '</li><li>· ' + t.qmB4 + '</li>';
  // Segmented source picker: only "Other" is translated (vendor names stay).
  s('qm-seg-other', t.qmSegOther);
  // Trending empty-state copy + CTAs (only present when events.length === 0 at SSR)
  s('trnd-empty-title', t.trendEmptyTitle); s('trnd-empty-body', t.trendEmptyBody);
  s('trnd-empty-cta', t.trendEmptyCta); s('trnd-empty-cta2', t.trendEmptyCta2);
  s('ftr', t.footer);
  mxLang(l);
  renderCards();
}

let cdv = {};
function initTimers() {
  document.querySelectorAll('.cdv').forEach((el, i) => {
    cdv[i] = Math.floor(Math.random() * 15);
    el.textContent = '0:' + String(cdv[i]).padStart(2, '0');
  });
}
setInterval(() => {
  document.querySelectorAll('.cdv').forEach((el, i) => {
    if (cdv[i] === undefined) cdv[i] = 15;
    cdv[i]--;
    if (cdv[i] < 0) cdv[i] = 15;
    el.textContent = '0:' + String(cdv[i]).padStart(2, '0');
    if (cdv[i] === 0) {
      el.style.color = 'var(--lime)';
      el.style.textShadow = '0 0 8px rgba(163,230,53,.8)';
      setTimeout(() => { el.style.color = ''; el.style.textShadow = ''; }, 700);
    }
  });
}, 1000);

async function pollFeed() {
  try {
    const r = await fetch('/api/feed');
    const data = await r.json();
    const mp = document.getElementById('mpfeed');
    if (!mp || !data.logs || !data.logs.length) return;
    mp.innerHTML = data.logs.slice(0, 4).map(f =>
      \`<div class="feed-item \${f.type === 'alert_sent' ? 'alert' : f.type === 'status_change' ? 'hot' : ''}">\${escapeHtmlClient(f.message || '')}</div>\`
    ).join('');
  } catch (_) { }
}
setInterval(pollFeed, 8000);

function escapeHtmlClient(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

let currentEvents = [...EVENTS];
function sortEvents(by, tabEl) {
  document.querySelectorAll('.sort-tab').forEach(t => t.classList.remove('on'));
  if (tabEl) tabEl.classList.add('on');
  if (by === 'demand') currentEvents.sort((a, b) => (b.demand_score || 0) - (a.demand_score || 0));
  if (by === 'watchers') currentEvents.sort((a, b) => (b.watchers_count || 0) - (a.watchers_count || 0));
  if (by === 'recent') currentEvents.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  renderCards();
}

function getDemandClass(band) { return 'cdt-' + (band || 'low'); }
function getDemandLabelJS(band) {
  const t = T[lang];
  if (band === 'very_high') return t.demandVeryHigh;
  if (band === 'high') return t.demandHigh;
  if (band === 'medium') return t.demandMedium;
  return t.demandLow;
}
function getCardClass(band) {
  if (band === 'very_high' || band === 'high') return 'ecard hot-card';
  if (band === 'medium') return 'ecard warm-card';
  return 'ecard';
}
function getScoreColor(score) {
  if (score >= 80) return '#ef4444';
  if (score >= 55) return '#f97316';
  if (score >= 30) return '#eab308';
  return '#a3e635';
}
function getStatusLabel(status) {
  const t = T[lang];
  if (status === 'available') return t.statusAvailable;
  if (status === 'maybe_available') return t.statusMaybe;
  return t.statusWatching;
}
function getFomoText(band) {
  const t = T[lang];
  if (band === 'very_high') return t.fomoVeryHigh;
  if (band === 'high') return t.fomoHigh;
  if (band === 'medium') return t.fomoMedium;
  return '';
}

function renderCards() {
  const grid = document.getElementById('egrid');
  if (!grid) return;
  if (currentEvents.length === 0) {
    const t = T[lang];
    grid.innerHTML = \`<div class="empty-state" style="grid-column:1/-1"><div class="empty-icon">🎫</div><div class="empty-title">\${t.empt}</div><div class="empty-sub">\${t.emps}</div></div>\`;
    return;
  }
  grid.innerHTML = currentEvents.map(e => buildCard(e)).join('');
  initTimers();
  animateScoreBars();
}

function buildCard(e) {
  const t = T[lang];
  const band = e.demand_band || 'low';
  const score = e.demand_score || 0;
  const statusClass = e.status === 'available' ? 'csb-available' : e.status === 'maybe_available' ? 'csb-maybe' : 'csb-unavailable';
  const fomo = getFomoText(band);
  const titleEsc = escapeHtmlClient(e.title || '');
  const urlEsc = escapeHtmlClient(e.event_url || '');
  const sourcePart = e.source_name ? '<div class="card-source">' + escapeHtmlClient(e.source_name) + '</div>' : '';
  const imgSection = e.hero_image
    ? \`<div class="card-img"><img src="\${escapeHtmlClient(e.hero_image)}" alt="\${titleEsc}" loading="lazy" onerror="this.parentNode.innerHTML='<div class=card-img-fallback><div class=card-img-icon>🎫</div></div>'"/><div class="card-overlay"></div>\${sourcePart}<div class="card-status-badge \${statusClass}">\${getStatusLabel(e.status)}</div></div>\`
    : \`<div class="card-img" style="background:linear-gradient(135deg,#0d1117,#1a1f2e);display:flex;align-items:center;justify-content:center;flex-direction:column;gap:8px">\${sourcePart}<div style="font-size:11px;font-weight:700;color:rgba(163,230,53,.6);font-family:var(--mono);text-transform:uppercase;letter-spacing:.15em">LIVE EVENT</div><div style="font-size:15px;font-weight:800;color:#fff;text-align:center;padding:0 16px;line-height:1.3">\${titleEsc}</div><div style="width:40px;height:2px;background:rgba(163,230,53,.4);border-radius:2px"></div><div class="card-status-badge \${statusClass}">\${getStatusLabel(e.status)}</div></div>\`;
  const metaPart = (e.event_date || e.location)
    ? '<div class="card-meta-row">' + (e.event_date ? '<div class="card-meta-item">📅 ' + escapeHtmlClient(e.event_date) + '</div>' : '') + (e.location ? '<div class="card-meta-item">📍 ' + escapeHtmlClient(e.location) + '</div>' : '') + '</div>'
    : '';
  return \`
  <div class="\${getCardClass(band)}">
    \${imgSection}
    <div class="card-body">
      <div class="card-demand-row">
        <div class="card-demand-tag \${getDemandClass(band)}">\${getDemandLabelJS(band)}</div>
        <div class="card-watchers">👥 \${e.watchers_count || 0} \${t.watching}\${(band === 'very_high' || band === 'high') ? ' · <span style="color:#fb923c">' + t.spiking + '</span>' : ''}</div>
      </div>
      \${fomo ? '<div class="card-fomo">' + fomo + '</div>' : ''}
      <div class="card-title">\${titleEsc}</div>
      <div class="card-url">\${urlEsc}</div>
      \${metaPart}
      <div class="card-score-row"><div class="score-track"><div class="score-fill" data-score="\${score}" style="width:0%;background:\${getScoreColor(score)}"></div></div><div class="score-val">\${score}</div></div>
      <div class="card-check-row"><div class="check-label"><div class="check-dot"></div><span class="cdl">\${t.cdl}</span></div><div class="check-timer cdv">0:15</div></div>
      <div class="card-sub-row">
        <input class="card-email" id="em-\${e.id}" placeholder="\${t.emailPh}" type="email" autocomplete="email"/>
        <button class="card-alert-btn" onclick="subscribe(\${e.id},this)">\${t.alertBtn}</button>
        <button class="card-share-btn" onclick="event.stopPropagation();openShareModal(\${e.id})" title="\${t.shareTitle}" aria-label="\${t.shareTitle}">↗</button>
      </div>
    </div>
  </div>\`;
}

function animateScoreBars() {
  setTimeout(() => {
    document.querySelectorAll('.score-fill[data-score]').forEach(el => {
      el.style.width = el.dataset.score + '%';
    });
  }, 100);
}

// No hardcoded/fake activity toasts (SeatX rule: no fake activity). Real push toasts are handled below.

async function addEvent() {
  const t = T[lang];
  const title = document.getElementById('ev-t').value.trim();
  let url = document.getElementById('ev-u').value.trim();
  if (!title || !url) { alert(t.fillAll); return; }
  // Tolerate links pasted without a protocol (e.g. "webook.com/..."). Real
  // users copy links this way — rejecting them is the bug Ahmad hit.
  if (!/^https?:\\/\\//i.test(url)) url = 'https://' + url;
  if (url.indexOf('.') === -1) { alert(t.invalidUrl); return; }
  const btn = document.getElementById('afb');
  const orig = btn.textContent;
  btn.textContent = t.adding;
  btn.disabled = true;
  try {
    const r = await fetch('/api/events', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, eventUrl: url }) });
    const data = await r.json();
    if (!r.ok) throw new Error(data.message || 'failed');
    pendingEventId = data.id;
    showEmailPopup(data.id);
    setTimeout(() => { if (!document.getElementById('email-popup')) location.reload(); }, 4000);
  } catch (e) {
    alert(t.error);
    btn.textContent = orig;
    btn.disabled = false;
  }
}

async function quickAdd() {
  const t = T[lang];
  let url = document.getElementById('qh-url').value.trim();
  if (!url) { document.getElementById('qh-url').focus(); return; }
  // Tolerate links without a protocol (same fix as addEvent).
  if (!/^https?:\\/\\//i.test(url)) url = 'https://' + url;
  if (url.indexOf('.') === -1) { alert(t.invalidUrl); return; }
  const btn = document.getElementById('qh-btn');
  const orig = btn.textContent;
  btn.textContent = t.adding;
  btn.disabled = true;
  const grid = document.getElementById('egrid');
  if (grid) {
    const sk = document.createElement('div');
    sk.className = 'skeleton';
    sk.id = 'sk-temp';
    grid.prepend(sk);
  }
  try {
    let host = url;
    try { host = new URL(url).hostname; } catch (_) { }
    const r = await fetch('/api/events', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: host, eventUrl: url }) });
    const data = await r.json();
    if (!r.ok) throw new Error(data.message || 'failed');
    pendingEventId = data.id;
    showEmailPopup(data.id);
    setTimeout(() => { if (!document.getElementById('email-popup')) location.reload(); }, 4000);
  } catch (e) {
    btn.textContent = orig;
    btn.disabled = false;
    const sk = document.getElementById('sk-temp');
    if (sk) sk.remove();
  }
}

// Segmented source picker. Writes chosen value into hidden #qm-source so the
// existing submit handler reads it transparently.
function qmSetSource(value, btn) {
  const hidden = document.getElementById('qm-source');
  if (hidden) hidden.value = value;
  const buttons = document.querySelectorAll('.qm-seg-btn');
  for (let i = 0; i < buttons.length; i++) buttons[i].classList.toggle('on', buttons[i] === btn);
}

// Reset Queue Mode form after submit so user can submit another. Called by the
// "ارسل طلب ثاني" link in the success card.
function qmResetForm() {
  ['qm-event', 'qm-pos', 'qm-url'].forEach(id => {
    const el = document.getElementById(id); if (el) (el).value = '';
  });
  const hidden = document.getElementById('qm-source'); if (hidden) hidden.value = '';
  document.querySelectorAll('.qm-seg-btn').forEach(b => b.classList.remove('on'));
  // Show form again, hide result
  document.querySelectorAll('#queue-mode .form-label, #queue-mode .form-input, #queue-mode .qm-seg, #queue-mode #qm-btn, #queue-mode #qm-bullets, #queue-mode #qm-disclaimer').forEach(el => { el.style.display = ''; });
  const conf = document.getElementById('qm-confirm');
  if (conf) { conf.style.display = 'none'; conf.innerHTML = ''; }
  document.getElementById('qm-event')?.focus();
}

// Real answer for Queue Mode: other official paths we already watch + the real return pattern (or an honest "still collecting").
function qmRealBlock(extra) {
  var ar = lang === 'ar';
  var alts = (extra && extra.alternatives) || [];
  var st = function (s) { return s === 'available' ? (ar ? 'متاح الآن' : 'available now') : s === 'maybe_available' ? (ar ? 'ممكن ترجع' : 'might return') : (ar ? 'نافد، نراقبه' : 'sold out, watching'); };
  var h = '<div class="qm-result-watch-title">' + (ar ? 'مسارات رسمية ثانية نراقبها الحين' : 'Other official paths we already watch') + '</div>';
  if (alts.length) {
    h += '<ul class="qm-result-watch-list">';
    for (var i = 0; i < alts.length; i++) {
      h += '<li>· <a href="' + escapeHtmlClient(alts[i].url) + '" style="color:var(--lime)">' + escapeHtmlClient(alts[i].title) + '</a> · ' + st(alts[i].status) + '</li>';
    }
    h += '</ul>';
  } else {
    h += '<div class="qm-result-body">' + (ar ? 'ما لقينا مسار ثاني لهذا الحدث الحين. نراقب، وأول ما يظهر واحد يوصلك إيميل.' : 'No second path for this event yet. We keep watching and email you the moment one appears.') + '</div>';
  }
  var ri = extra && extra.returnInsight;
  h += '<div class="qm-result-watch-title">' + (ar ? 'هل الانتظار يستاهل؟' : 'Is the wait worth it?') + '</div>';
  if (ri && ri.ready) {
    var f = function (n) { return (n < 10 ? '0' : '') + n + ':00'; };
    h += '<div class="qm-result-body">' + (ar ? 'من ' + ri.totalReturns + ' رجوع تذاكر مسجّل فعليًا، أكثر وقت ترجع فيه التذاكر بتوقيت الرياض بين ' + f(ri.peakHourFrom) + ' و ' + f(ri.peakHourTo) + '. هذا نمط مسجّل وليس ضمان.' : 'Across ' + ri.totalReturns + ' logged ticket returns, most happen between ' + f(ri.peakHourFrom) + ' and ' + f(ri.peakHourTo) + ' Riyadh time. A recorded pattern, not a guarantee.') + '</div>';
  } else {
    h += '<div class="qm-result-body">' + (ar ? 'نجمع الحين بيانات رجوع حقيقية من الأحداث. ما عندنا رقم نعطيك إياه قبل ما يكتمل، وما راح نخترع تقدير.' : 'We are still collecting real return data. We will not invent an estimate before there is enough.') + '</div>';
  }
  return h;
}

// Build the rich success card (called from queueModeSubmit on 200).
function qmBuildResultCard(eventName, source, queuePos, extra) {
  const tt = T[lang] || T.ar;
  const sourceLabel = source === 'webook' ? 'Webook'
                    : source === 'ticketmaster' ? 'Ticketmaster'
                    : source === 'other' ? (tt.qmSegOther || 'غير ذلك')
                    : (tt.qmSummaryDash || '—');
  const posRow = queuePos ? ''
    + '<div class="qm-result-summary-row"><span>' + (tt.qmSummaryPosition || 'رقم الانتظار') + '</span><strong>' + escapeHtmlClient(queuePos) + '</strong></div>'
    : '';
  return ''
    + '<div class="qm-result-card">'
    +   '<div class="qm-result-title">' + (tt.qmResultTitle || 'تم حفظ طلبك') + '</div>'
    +   '<div class="qm-result-body">' + (tt.qmResultBody || 'SeatX بيراقب أي فرصة رسمية ثانية حول هذا الحدث. إذا ظهر رابط رسمي آخر، دفعة جديدة، باقة مختلفة، أو تغير مهم في التوفر، بننبّهك.') + '</div>'
    +   '<div class="qm-result-summary">'
    +     '<div class="qm-result-summary-row"><span>' + (tt.qmSummaryEvent || 'اسم الحدث') + '</span><strong>' + escapeHtmlClient(eventName) + '</strong></div>'
    +     '<div class="qm-result-summary-row"><span>' + (tt.qmSummarySource || 'المصدر') + '</span><strong>' + escapeHtmlClient(sourceLabel) + '</strong></div>'
    +     posRow
    +     '<div class="qm-result-summary-row"><span>' + (tt.qmSummaryStatus || 'الحالة') + '</span><strong>' + (tt.qmStatusSearching || 'نبحث عن فرصة ثانية') + '</strong></div>'
    +     '<div class="qm-result-summary-row"><span>' + (tt.qmSummaryLast || 'آخر تحديث') + '</span><strong>' + (tt.qmTimeNow || 'الآن') + '</strong></div>'
    +   '</div>'
    +   '<div class="qm-result-watch-title">' + (tt.qmWatchTitle || 'وش نراقب؟') + '</div>'
    +   '<ul class="qm-result-watch-list">'
    +     '<li>· ' + (tt.qmWatchB1 || 'رابط رسمي آخر') + '</li>'
    +     '<li>· ' + (tt.qmWatchB2 || 'دفعة جديدة') + '</li>'
    +     '<li>· ' + (tt.qmWatchB3 || 'باقة مختلفة') + '</li>'
    +     '<li>· ' + (tt.qmWatchB4 || 'تغير مهم في التوفر') + '</li>'
    +   '</ul>'
    +   qmRealBlock(extra)
    +   '<div class="qm-result-disclaimer">' + (tt.qmDisclaimer || 'SeatX لا يتجاوز الكيو، لا يشتري بدالك، ولا يضمن التذاكر.') + '</div>'
    +   '<button class="qm-result-again" type="button" onclick="qmResetForm()">' + (tt.qmAnother || 'إرسال طلب ثاني') + '</button>'
    + '</div>';
}

// Queue Mode submit — logs a request for a SECOND opportunity on the same
// event. We don't claim to jump the queue. Posts to /api/queue-watch.
async function queueModeSubmit() {
  const t = T[lang];
  const email     = document.getElementById('qm-email')?.value?.trim();
  const eventName = document.getElementById('qm-event')?.value?.trim();
  const source    = document.getElementById('qm-source')?.value || '';
  const queuePos  = document.getElementById('qm-pos')?.value?.trim() || '';
  const queueUrl  = document.getElementById('qm-url')?.value?.trim() || '';
  if (!email || !email.includes('@')) { alert(t.invalidEmail); return; }
  if (!eventName || eventName.length < 2) { alert(t.qmNeedEvent || 'اكتب اسم الحدث'); return; }
  const btn = document.getElementById('qm-btn');
  const origLabel = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = t.sending || 'جاري الإرسال...'; }
  try {
    const res = await fetch('/api/queue-watch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: email,
        eventName: eventName,
        source: source || null,
        queuePosition: queuePos || null,
        queueUrl: queueUrl || null,
      }),
    });
    if (!res.ok) throw new Error('submit failed');
    var qmData = await res.json().catch(function () { return {}; });
    try { localStorage.setItem('seatx_last_email', email); } catch (_) { }
    ensureAccount(email);
    // Hide the form, show the rich success card with summary + watch list.
    document.querySelectorAll('#queue-mode .form-label, #queue-mode .form-input, #queue-mode .qm-seg, #queue-mode #qm-btn, #queue-mode #qm-bullets, #queue-mode #qm-disclaimer').forEach(el => { el.style.display = 'none'; });
    const conf = document.getElementById('qm-confirm');
    if (conf) {
      conf.innerHTML = qmBuildResultCard(eventName, source, queuePos, qmData);
      conf.style.display = 'block';
      conf.style.background = 'transparent';
      conf.style.border = 'none';
      conf.style.padding = '0';
      conf.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  } catch (e) {
    alert(t.error || 'حصل خطأ');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = origLabel || (t.qmSubmit || 'ابحث عن فرصة ثانية'); }
  }
}

// Entry mode 2 — request an event by name (no link). Posts to
// /api/request-event, then shows a confirmation. Outcome framing only.
async function requestEvent() {
  const t = T[lang];
  const email = document.getElementById('rq-email')?.value?.trim();
  const eventName = document.getElementById('rq-event')?.value?.trim();
  const city = document.getElementById('rq-city')?.value?.trim() || '';
  if (!eventName || eventName.length < 2) { alert(t.rqNeedEvent || 'اكتب اسم الحدث'); return; }
  if (!email || !email.includes('@')) { alert(t.invalidEmail); return; }
  const btn = document.getElementById('rq-btn');
  const orig = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = t.sending || 'جاري الإرسال...'; }
  try {
    const r = await fetch('/api/request-event', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email, eventName: eventName, city: city || null }),
    });
    if (!r.ok) throw new Error('failed');
    try { localStorage.setItem('seatx_last_email', email); } catch (_) { }
    ensureAccount(email);
    tryEnablePush(email);
    // Collapse the form, show confirmation.
    ['rq-l-name','rq-event','rq-l-city','rq-city','rq-l-email','rq-email','rq-btn','rq-note'].forEach(id => {
      const el = document.getElementById(id); if (el) el.style.display = 'none';
    });
    const conf = document.getElementById('rq-confirm');
    if (conf) {
      conf.textContent = (t.rqConfirm || 'تمام — سجّلنا طلبك على «{ev}». أول ما تتوفر تذاكره بننبّهك على بريدك.').replace('{ev}', eventName);
      conf.style.display = 'block';
    }
  } catch (e) {
    alert(t.error || 'حصل خطأ');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig || (t.rqBtn || '🔔 نبّهني لما تتوفر التذاكر'); }
  }
}

function visitUtm() {
  // first visit source (utm_* or ?src=), kept for the session so the watch records which post brought it
  try {
    const q = new URLSearchParams(location.search);
    const keys = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content'];
    const now = keys.map(k => q.get(k)).filter(Boolean).join('/') || q.get('src') || '';
    if (now && !localStorage.getItem('seatx_utm')) localStorage.setItem('seatx_utm', now.slice(0, 120));
    return localStorage.getItem('seatx_utm') || '';
  } catch (_) { return ''; }
}
visitUtm();
async function subscribe(id, btnEl) {
  const t = T[lang];
  const email = document.getElementById('em-' + id)?.value?.trim();
  if (!email || !email.includes('@')) { alert(t.invalidEmail); return; }
  try {
    const r = await fetch('/api/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ eventId: id, email, utm: visitUtm() }) });
    const data = await r.json();
    if (r.status === 403 && data.upgrade) {
      // Entry tier was retired in the landing pass. Limit hit -> Pro upgrade.
      openUpgradeModal('pro');
      return;
    }
    if (!r.ok) throw new Error(data.message || 'failed');
    tryEnablePush(email);
    ensureAccount(email);
    if (data.inserted) setTimeout(function () { showFirstAlertShareCard(email); }, 1200);
    if (btnEl) {
      btnEl.textContent = '✅';
      btnEl.style.background = 'rgba(163,230,53,.2)';
      btnEl.style.color = 'var(--lime)';
      btnEl.disabled = true;
      setTimeout(() => {
        btnEl.textContent = T[lang].alertBtn;
        btnEl.style.background = '';
        btnEl.style.color = '';
        btnEl.disabled = false;
      }, 3000);
    }
  } catch (e) {
    alert(t.error);
  }
}

// =============================================================================
// MODALS
// =============================================================================
function closeModal(id) { document.getElementById(id)?.remove(); }

function showEmailPopup(eventId) {
  pendingEventId = eventId || null;
  const t = T[lang];
  closeModal('email-popup');
  const popup = document.createElement('div');
  popup.className = 'modal-overlay';
  popup.id = 'email-popup';
  popup.innerHTML = \`<div class="modal-box">
    <div class="modal-title">\${t.popupTitle}</div>
    <div class="modal-sub">\${t.popupSub}</div>
    <input class="modal-input" id="popup-email" type="email" placeholder="\${t.emailPh}" autocomplete="email"/>
    <button class="gbtn" style="width:100%;padding:12px;font-size:14px;border-radius:10px" onclick="submitPopupEmail()">\${t.popupBtn}</button>
    <button class="modal-skip" onclick="closeModal('email-popup');location.reload()">\${t.popupSkip}</button>
  </div>\`;
  popup.addEventListener('click', (e) => { if (e.target === popup) { closeModal('email-popup'); location.reload(); } });
  document.body.appendChild(popup);
  var popBtn = popup.querySelector('.gbtn');
  if (popBtn) popBtn.insertAdjacentHTML('beforebegin', xPrefsHTML('pop') + '<div style="height:12px"></div>');
  setTimeout(() => { document.getElementById('popup-email')?.focus(); }, 100);
}

async function submitPopupEmail() {
  const t = T[lang];
  const email = document.getElementById('popup-email')?.value?.trim();
  if (!email || !email.includes('@')) { alert(t.invalidEmail); return; }
  if (!pendingEventId) { closeModal('email-popup'); return; }
  try {
    await fetch('/api/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ eventId: pendingEventId, email, utm: visitUtm() }, xPrefsPayload('pop'))) });
    try { localStorage.setItem('seatx_last_email', email); } catch (_) { }
    await ensureAccount(email);
    await tryEnablePush(email);
  } catch (_) { }
  closeModal('email-popup');
  location.reload();
}

// "ادعُ صديق، لك وله" — visible share card right after the user's FIRST alert.
// Once per browser (localStorage); the account page keeps the permanent block.
async function showFirstAlertShareCard(email) {
  try { if (localStorage.getItem('seatx_first_alert_card')) return; } catch (_) { }
  try {
    const r = await fetch('/api/account?email=' + encodeURIComponent(email));
    const d = await r.json();
    const url = d && d.account && d.account.referral_url;
    if (!url) return;
    try { localStorage.setItem('seatx_first_alert_card', '1'); } catch (_) { }
    closeModal('first-alert-share');
    const msg = 'أستخدم SeatX يتابع لي التذاكر وينبّهني إذا رجعت مقاعد. جرّبه، وأول أسبوع Pro مجاني: ' + url;
    const m = document.createElement('div');
    m.className = 'modal-overlay';
    m.id = 'first-alert-share';
    m.innerHTML = '<div class="modal-box">'
      + '<div class="modal-title">ادعُ صديق، لك وله 🎟️</div>'
      + '<div class="modal-sub">تنبيهك الأول شغّال. أرسل رابطك لصديق، ولما يسوّي أول تنبيه يُحسب لك. صاحبين = أسبوع Pro، وكل صاحب زيادة = 3 أيام.</div>'
      + '<div class="modal-share-row">'
      +   '<a class="modal-share-btn whatsapp" href="https://wa.me/?text=' + encodeURIComponent(msg) + '" target="_blank" rel="noopener">أرسل بالواتساب</a>'
      +   '<button class="modal-share-btn copy" id="first-alert-copy">انسخ الرابط</button>'
      + '</div>'
      + '<button class="modal-skip" id="first-alert-later">لاحقًا</button>'
      + '</div>';
    m.addEventListener('click', function (e) { if (e.target === m) closeModal('first-alert-share'); });
    document.body.appendChild(m);
    const lb = document.getElementById('first-alert-later');
    if (lb) lb.addEventListener('click', function () { closeModal('first-alert-share'); });
    const cb = document.getElementById('first-alert-copy');
    if (cb) cb.addEventListener('click', async function () {
      try { await navigator.clipboard.writeText(url); cb.textContent = 'تم النسخ ✓'; } catch (_) { cb.textContent = url; }
    });
  } catch (_) { }
}

// Pro billing period (Ali 2026-11-27: yearly first and selected by default, 2 months free = $90/yr vs $9/mo).
// Display + waitlist only (no live payment); the chosen period is the plan key sent to the waitlist.
var proPer = 'year';
function applyProPer() {
  var ar = (typeof lang === 'undefined' || lang === 'ar');
  var y = proPer !== 'month';
  function put(id, v) { var e = document.getElementById(id); if (e) e.textContent = v; }
  put('pc-pro-amt', y ? '$7.50' : '$9');
  put('pc-pro-strike', y ? '$15.83' : '$19');
  put('pc-pro-period', y
    ? (ar ? 'شهرياً · تُدفع $90 مرة وحدة بالسنة · توفر 17%' : 'per month · pay $90 once a year · save 17%')
    : (ar ? 'شهرياً · تُدفع شهرياً · سعر المؤسسين للأوائل' : 'per month · billed monthly · founder price'));
  put('pc-pro-btn', y
    ? (ar ? 'احجز Pro السنوي — $90' : 'Reserve Pro yearly — $90')
    : (ar ? 'اقفل ٩$ شهريًا مدى الحياة' : 'Lock $9/mo for life'));
  put('per-y', ar ? 'سنوي · وفّر 17%' : 'Yearly · save 17%');
  put('per-m', ar ? 'شهري' : 'Monthly');
  var by = document.getElementById('per-y'), bm = document.getElementById('per-m');
  if (by) { by.className = y ? 'on' : ''; by.setAttribute('aria-pressed', y ? 'true' : 'false'); }
  if (bm) { bm.className = y ? '' : 'on'; bm.setAttribute('aria-pressed', y ? 'false' : 'true'); }
}
function setProPer(p) { proPer = p === 'month' ? 'month' : 'year'; applyProPer(); }

var BILLING_ON = false;
try { fetch('/api/billing-config').then(function (r) { return r.json(); }).then(function (c) { BILLING_ON = !!(c && c.enabled); }).catch(function () { }); } catch (_) { }

function openUpgradeModal(plan) {
  if (plan === 'pro' && proPer === 'year') plan = 'pro_yearly';
  const t = T[lang];
  const planLabel = plan === 'entry' ? t.upgradeEntry : plan === 'pro' ? t.upgradePro : plan === 'pro_yearly' ? (lang === 'ar' ? 'Pro سنوي (90$ مرة وحدة بالسنة)' : 'Pro yearly ($90 once a year)') : t.upgradeLifetime;
  closeModal('upgrade-modal');
  const m = document.createElement('div');
  m.className = 'modal-overlay';
  m.id = 'upgrade-modal';
  m.innerHTML = \`<div class="modal-box">
    <div class="modal-title">\${BILLING_ON && plan !== 'entry' ? (lang === 'ar' ? 'فعّل ' : 'Activate ') + planLabel : t.upgradeTitle.replace('{plan}', planLabel)}</div>
    <div class="modal-sub">\${BILLING_ON && plan !== 'entry' ? (lang === 'ar' ? 'بننقلك لصفحة الدفع الآمنة من Stripe. ما نحفظ بيانات بطاقتك.' : 'You will be taken to Stripe secure checkout. We never store your card.') : t.upgradeSub}</div>
    <input class="modal-input" id="upgrade-email" type="email" placeholder="\${t.emailPh}" autocomplete="email"/>
    <button class="gbtn" style="width:100%;padding:12px;font-size:14px;border-radius:10px" onclick="submitUpgrade('\${plan}')">\${BILLING_ON && plan !== 'entry' ? (lang === 'ar' ? 'ادفع الحين' : 'Pay now') : t.upgradeBtn}</button>
    <button class="modal-skip" onclick="closeModal('upgrade-modal')">\${t.closeBtn}</button>
  </div>\`;
  m.addEventListener('click', (e) => { if (e.target === m) closeModal('upgrade-modal'); });
  document.body.appendChild(m);
  setTimeout(() => { document.getElementById('upgrade-email')?.focus(); }, 100);
}

async function submitUpgrade(plan) {
  const t = T[lang];
  const email = document.getElementById('upgrade-email')?.value?.trim();
  if (!email || !email.includes('@')) { alert(t.invalidEmail); return; }
  if (BILLING_ON && plan !== 'entry') {
    try {
      const cr = await fetch('/api/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, plan }) });
      const cj = await cr.json().catch(function () { return {}; });
      if (cr.ok && cj.url) { window.location.href = cj.url; return; }
      if (cj.error === 'lifetime_sold_out') { alert(lang === 'ar' ? 'مقاعد مدى الحياة خلصت. جرّب Pro السنوي.' : 'Lifetime seats are sold out. Try Pro yearly.'); return; }
    } catch (_) { }
  }
  try {
    await fetch('/api/waitlist', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, plan }) });
  } catch (_) { }
  const box = document.querySelector('#upgrade-modal .modal-box');
  if (box) {
    box.innerHTML = \`<div class="modal-title">\${t.upgradeJoined}</div><button class="modal-skip" onclick="closeModal('upgrade-modal')">\${t.closeBtn}</button>\`;
  }
}

function openShareModal(eventId) {
  const t = T[lang];
  const ev = EVENTS.find(e => e.id === eventId);
  if (!ev) return;
  const url = SHARE_BASE + '/event/' + eventId + (lang === 'ar' ? '?lang=ar' : '');
  const text = t.shareText + ' — ' + (ev.title || '') + ' ' + url;
  closeModal('share-modal');
  const m = document.createElement('div');
  m.className = 'modal-overlay';
  m.id = 'share-modal';
  m.innerHTML = \`<div class="modal-box">
    <div class="modal-title">\${t.shareTitle}</div>
    <div class="modal-sub">\${escapeHtmlClient(ev.title || '')}</div>
    <div class="modal-share-row">
      <a class="modal-share-btn whatsapp" href="https://wa.me/?text=\${encodeURIComponent(text)}" target="_blank" rel="noopener">\${t.shareWA}</a>
      <a class="modal-share-btn twitter" href="https://twitter.com/intent/tweet?text=\${encodeURIComponent(text)}" target="_blank" rel="noopener">\${t.shareTW}</a>
      <button class="modal-share-btn copy" id="share-copy-btn" onclick="copyShareLink('\${url.replace(/'/g, \"\\\\'\")}', this)">\${t.shareCopy}</button>
    </div>
    <button class="modal-skip" onclick="closeModal('share-modal')">\${t.closeBtn}</button>
  </div>\`;
  m.addEventListener('click', (e) => { if (e.target === m) closeModal('share-modal'); });
  document.body.appendChild(m);
}

async function copyShareLink(url, btn) {
  const t = T[lang];
  try {
    await navigator.clipboard.writeText(url);
    btn.textContent = t.shareCopied;
  } catch (_) {
    const ta = document.createElement('textarea');
    ta.value = url; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); btn.textContent = t.shareCopied; } catch (_) { }
    ta.remove();
  }
}

function openMyAlerts() {
  const t = T[lang];
  closeModal('my-alerts-modal');
  const m = document.createElement('div');
  m.className = 'modal-overlay';
  m.id = 'my-alerts-modal';
  m.innerHTML = \`<div class="modal-box">
    <div class="modal-title">\${t.myAlertsTitle}</div>
    <div class="modal-sub">\${t.myAlertsSub}</div>
    <input class="modal-input" id="my-alerts-email" type="email" placeholder="\${t.emailPh}" autocomplete="email"/>
    <button class="gbtn" style="width:100%;padding:12px;font-size:14px;border-radius:10px" onclick="loadMyAlerts()">\${t.myAlertsBtn}</button>
    <div id="my-alerts-result"></div>
    <button class="modal-skip" onclick="closeModal('my-alerts-modal')">\${t.closeBtn}</button>
  </div>\`;
  m.addEventListener('click', (e) => { if (e.target === m) closeModal('my-alerts-modal'); });
  document.body.appendChild(m);
  setTimeout(() => { document.getElementById('my-alerts-email')?.focus(); }, 100);
}

async function loadMyAlerts() {
  const t = T[lang];
  const email = document.getElementById('my-alerts-email')?.value?.trim();
  const result = document.getElementById('my-alerts-result');
  if (!email || !email.includes('@')) { alert(t.invalidEmail); return; }
  if (!result) return;
  result.innerHTML = '<div style="color:var(--muted2);font-size:12px;padding:12px">...</div>';
  try {
    const r = await fetch('/api/my-alerts?email=' + encodeURIComponent(email));
    const data = await r.json();
    if (!r.ok) throw new Error(data.message || 'failed');
    const items = data.alerts || [];
    if (items.length === 0) {
      result.innerHTML = \`<div style="color:var(--muted2);font-size:13px;padding:16px 0">\${t.myAlertsEmpty}</div>\`;
      return;
    }
    result.innerHTML = '<div class="modal-alert-list">' + items.map(a =>
      \`<div class="modal-alert-item"><span>\${escapeHtmlClient(a.title)}</span><a href="/event/\${a.event_id}" target="_blank" rel="noopener">→</a></div>\`
    ).join('') + '</div>';
  } catch (e) {
    result.innerHTML = \`<div style="color:#f87171;font-size:12px;padding:12px">\${t.error}</div>\`;
  }
}

// =============================================================================
// PUSH NOTIFICATIONS (FCM)
// =============================================================================
let pushReady = false;
let pushConfig = null;

function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector('script[data-pushsrc="' + src + '"]')) return resolve();
    const sc = document.createElement('script');
    sc.src = src;
    sc.dataset.pushsrc = src;
    sc.onload = () => resolve();
    sc.onerror = reject;
    document.head.appendChild(sc);
  });
}

async function initPush() {
  try {
    if (!('serviceWorker' in navigator) || !('Notification' in window)) return;
    const r = await fetch('/api/firebase-config');
    const cfg = await r.json();
    if (!cfg || !cfg.apiKey) return;
    pushConfig = cfg;
    await loadScriptOnce('https://www.gstatic.com/firebasejs/10.7.1/firebase-app-compat.js');
    await loadScriptOnce('https://www.gstatic.com/firebasejs/10.7.1/firebase-messaging-compat.js');
    if (typeof firebase === 'undefined') return;
    firebase.initializeApp({
      apiKey: cfg.apiKey,
      authDomain: cfg.authDomain,
      projectId: cfg.projectId,
      messagingSenderId: cfg.messagingSenderId,
      appId: cfg.appId,
    });
    await navigator.serviceWorker.register('/firebase-messaging-sw.js');
    const messaging = firebase.messaging();
    messaging.onMessage(payload => {
      try {
        const tc = document.getElementById('tc');
        if (!tc) return;
        const el = document.createElement('div');
        el.className = 'toast';
        el.style.fontFamily = lang === 'ar' ? "'IBM Plex Sans Arabic',sans-serif" : "'DM Sans',sans-serif";
        if (lang === 'ar') el.style.direction = 'rtl';
        const ttl = (payload.notification && payload.notification.title) || 'SeatX';
        const body = (payload.notification && payload.notification.body) || '';
        el.innerHTML = '<div class="toast-icon">⚡</div><div><div class="toast-title">' + escapeHtmlClient(ttl) + '</div><div class="toast-sub">' + escapeHtmlClient(body) + '</div></div><div class="toast-bar" style="animation-duration:6000ms"></div>';
        tc.appendChild(el);
        requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('on')));
        setTimeout(() => { el.classList.add('off'); el.classList.remove('on'); setTimeout(() => el.remove(), 400); }, 6000);
      } catch (_) { }
    });
    pushReady = true;
  } catch (e) {
    console.warn('[push] init failed:', e);
  }
}

// =============================================================================
// ROTATING PLACEHOLDER (Saudi market flavor)
// =============================================================================
var SAUDI_PLACEHOLDERS = {
  ar: [
    'ألصق رابط مباراة الهلال × النصر',
    'ألصق رابط ويبوك',
    'ألصق رابط موسم الرياض',
    'ألصق رابط UFC Riyadh',
    'ألصق رابط حفلة محمد عبده',
    'ألصق رابط فعالية بوليفارد',
  ],
  en: [
    'Paste Al Nassr vs Al Hilal link',
    'Paste webook.com link',
    'Paste Riyadh Season link',
    'Paste UFC Riyadh link',
    'Paste concert link',
  ],
};
var _rotIdx = 0;
var _rotTimer = null;
function _rotatePlaceholder() {
  var el = document.getElementById('qh-url');
  if (!el) return;
  if (el === document.activeElement) return; // don't change while user is typing
  if (el.value) return;
  var arr = SAUDI_PLACEHOLDERS[lang] || SAUDI_PLACEHOLDERS.en;
  el.placeholder = arr[_rotIdx % arr.length];
  _rotIdx++;
}
function startRotatingPlaceholder() {
  if (_rotTimer) { clearInterval(_rotTimer); _rotTimer = null; }
  _rotIdx = 0;
  _rotatePlaceholder();
  _rotTimer = setInterval(_rotatePlaceholder, 3500);
}

async function tryEnablePush(email) {
  if (!pushReady || !pushConfig || !pushConfig.vapidKey) return false;
  if (!('Notification' in window)) return false;
  if (Notification.permission === 'denied') return false;
  if (!email || !email.includes('@')) return false;
  try {
    let perm = Notification.permission;
    if (perm === 'default') perm = await Notification.requestPermission();
    if (perm !== 'granted') return false;
    const reg = await navigator.serviceWorker.ready;
    const messaging = firebase.messaging();
    const token = await messaging.getToken({
      vapidKey: pushConfig.vapidKey,
      serviceWorkerRegistration: reg,
    });
    if (!token) return false;
    await fetch('/api/push-subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email, token: token, userAgent: navigator.userAgent }),
    });
    return true;
  } catch (e) {
    console.warn('[push] enable failed:', e);
    return false;
  }
}

// =============================================================================
// TAB SYSTEM (mobile-first app-like navigation)
// =============================================================================
let activeTab = 'home';

// Empty-state CTA helpers — used by Trending/Watching/Alerts empty cards.
// Switching tab is instant (no animation), so we focus/scroll on a tiny
// timeout to land after the layout settles.
function goHomeAndAddEvent() {
  switchTab('home');
  xPick('link');
  setTimeout(function() {
    const el = document.getElementById('qh-url');
    if (el) {
      try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) { }
      try { el.focus(); } catch (_) { }
    }
  }, 100);
}
function goHomeAndQueueMode() {
  switchTab('home');
  xPick('queue');
  setTimeout(function() {
    const el = document.getElementById('queue-mode');
    if (el) {
      try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (_) { }
    }
  }, 100);
}

function switchTab(name) {
  if (!name) return;
  activeTab = name;
  // Show/hide sections by data-tab
  document.querySelectorAll('[data-tab]').forEach(el => {
    if (el.dataset.tab === name) el.classList.add('active-tab');
    else el.classList.remove('active-tab');
  });
  // Highlight active bnav item (mobile)
  document.querySelectorAll('.bnav-item').forEach(el => {
    el.classList.toggle('active', el.dataset.target === name);
  });
  // Highlight active ntab item (desktop top nav)
  document.querySelectorAll('.ntab').forEach(el => {
    el.classList.toggle('active', el.dataset.target === name);
  });
  // Scroll to top on tab switch (app-like)
  window.scrollTo({ top: 0, behavior: 'instant' });
  // Lazy-load tab data on demand
  if (name === 'alerts') { loadAlertsFeed(); loadReturnInsight(); }
  if (name === 'account') renderAccountStatus();
  if (name === 'watching') {
    // Auto-load if we already have a saved email — saves a manual step.
    try {
      var savedEmail = localStorage.getItem('seatx_last_email') || '';
      var watchEmailEl = document.getElementById('watch-email');
      if (savedEmail && watchEmailEl) {
        watchEmailEl.value = savedEmail;
        renderUserAlertsList(savedEmail, 'watch-list', lang);
      }
    } catch (_) { }
  }
  if (name === 'home') {
    // Re-focus the quick-hero input so users can paste immediately
    setTimeout(() => document.getElementById('qh-url')?.focus(), 80);
  }
}

// Render the user's subscribed events into a target container. Each row gets
// two actions: open (the ticket page in a new tab) and stop (DELETE the
// subscription via /api/unsubscribe). The email is encoded into the unstop
// button's onclick so we don't depend on stale closures.
async function renderUserAlertsList(email, targetId, lang) {
  const target = document.getElementById(targetId);
  if (!target) return;
  const tt = T[lang] || T.ar;
  target.innerHTML = '<div style="color:var(--muted2);font-size:13px;text-align:center;padding:14px">' + (tt.loading || 'جاري التحميل...') + '</div>';
  // Three terminal states: EMPTY (200 + [])  vs  HTTP/network FAILURE
  //                       vs  successful render. Each gets its own
  //                       distinguishable copy + appropriate CTAs. We
  //                       previously collapsed all three into one scary
  //                       red "تعذر التحميل" — that hid the empty case.
  let httpResult;
  try {
    httpResult = await fetch('/api/my-alerts?email=' + encodeURIComponent(email));
  } catch (netErr) {
    // Network failure — no HTTP status. Show error state with retry + add.
    target.innerHTML = renderWatchErrorBlock(tt);
    return;
  }
  let data;
  try { data = await httpResult.json(); } catch (_) { data = {}; }
  if (!httpResult.ok) {
    // Server returned 4xx/5xx (e.g., local dev with no DB → 500). Show
    // error state, NOT empty state.
    target.innerHTML = renderWatchErrorBlock(tt);
    return;
  }
  const items = (data && Array.isArray(data.alerts)) ? data.alerts : [];
  if (items.length === 0) {
    target.innerHTML = ''
      + '<div class="x-empty"><span class="x-stamp">EMPTY</span>'
      +   '<b>' + (tt.watchEmptyTitle || 'ما عندك مراقبات بعد') + '</b>'
      +   '<p>' + (tt.watchEmptyBody || 'أضف حدث من الرئيسية، وبعدها بتظهر مراقباتك هنا.') + '</p>'
      +   '<button type="button" class="x-act" onclick="goHomeAndAddEvent()">' + (tt.emptyCtaAdd || 'أضف حدث') + '</button>'
      + '</div>';
    return;
  }
  try {
    // Email is NOT inlined into onclick (would force quote-escaping inside the
    // outer SSR template literal — that path produces broken JS, exactly the
    // failure mode we just removed). The handler reads the saved email from
    // localStorage instead. watchLookup() always stores it before this renders.
    var who = '<div class="x-who"><span>' + xMsg('تنبيهات', 'Alerts for') + '</span><bdi>' + escapeHtmlClient(email) + '</bdi></div>';
    target.innerHTML = who + '<div class="x-board">' + items.map(a => {
      const st = a.status === 'available' ? 'open' : a.status === 'maybe_available' ? 'maybe' : 'sold';
      const stLabel = st === 'open' ? xMsg('مقاعد متاحة الآن', 'Seats available now')
                    : st === 'maybe' ? xMsg('ممكن ترجع · غير مؤكّد', 'Might return · unconfirmed')
                    : xMsg('نفدت · نراقب رجوعها', 'Sold out · watching for returns');
      const safeUrl = a.event_url ? escapeHtmlClient(a.event_url) : '#';
      var pref = [];
      if (a.seat_category) pref.push(xMsg('الفئة: ', 'Category: ') + xCatLabel(a.seat_category));
      if (a.max_price) pref.push(xMsg('سقف السعر: ', 'Max price: ') + a.max_price + xMsg(' ريال', ' SAR'));
      return ''
        + '<div class="x-tk watch-row is-armed s-' + st + '" data-event-id="' + a.event_id + '">'
        +   '<div class="x-main"><div class="x-date x-date-i">' + X_TICKET_SVG + '</div>'
        +     '<div class="x-body"><div class="x-status"><i></i><span>' + stLabel + '</span></div>'
        +       '<h3>' + escapeHtmlClient(xTitle(a.title)) + '</h3>'
        +       (a.source_name ? '<div class="x-where"><small>' + escapeHtmlClient(a.source_name) + '</small></div>' : '')
        +       (pref.length ? '<div class="x-prefline">' + escapeHtmlClient(pref.join(' · ')) + '</div>' : '')
        +     '</div></div>'
        +   '<div class="x-perf"></div>'
        +   '<div class="x-stub x-armed"><div class="x-w-acts">'
        +     '<a class="x-act out" href="' + safeUrl + '" target="_blank" rel="noopener">' + xMsg('افتح صفحة التذاكر', 'Open ticket page') + ' ↗</a>'
        +     '<button type="button" class="x-ghost red" onclick="unsubscribeFromEvent(' + a.event_id + ', this)">' + xMsg('إيقاف', 'Stop') + '</button>'
        +   '</div></div>'
        + '</div>';
    }).join('') + '</div>';
  } catch (e) {
    target.innerHTML = renderWatchErrorBlock(tt);
  }
}

// Shared error-state block for the Watching tab. Distinguishes from "empty"
// (handled separately above) by showing two CTAs: retry the lookup, or add
// a new event from Home. Soft amber, not scary red.
function renderWatchErrorBlock(tt) {
  return ''
    + '<div class="afeed-empty" style="padding:32px 16px">'
    +   '<div style="font-size:32px;opacity:.5;margin-bottom:10px">⚠️</div>'
    +   '<div style="color:#fff;font-weight:700;font-size:14px;margin-bottom:6px">' + (tt.watchErrorTitle || 'ما قدرنا نحمّل مراقباتك') + '</div>'
    +   '<div style="font-size:13px;margin-bottom:18px;max-width:380px;margin-left:auto;margin-right:auto">' + (tt.watchErrorBody || 'تأكد من الإيميل أو جرّب مرة ثانية.') + '</div>'
    +   '<div style="display:flex;flex-direction:column;gap:8px;max-width:280px;margin:0 auto">'
    +     '<button class="gbtn" style="padding:12px 16px;font-size:14px;border-radius:10px;width:100%" onclick="watchLookup()">' + (tt.watchErrorRetry || 'جرّب مرة ثانية') + '</button>'
    +     '<button class="obtn" style="padding:11px 16px;font-size:13.5px;border-radius:10px;width:100%" onclick="goHomeAndAddEvent()">' + (tt.emptyCtaAdd || 'أضف حدث جديد') + '</button>'
    +   '</div>'
    + '</div>';
}

async function watchLookup() {
  const t = T[lang];
  const email = document.getElementById('watch-email')?.value?.trim();
  if (!email || !email.includes('@')) { alert(t.invalidEmail); return; }
  try { localStorage.setItem('seatx_last_email', email); } catch (_) { }
  await renderUserAlertsList(email, 'watch-list', lang);
}

// Stop tracking one event. Email is read from localStorage (saved by
// watchLookup before this renders) — avoids the broken inline-quote pattern
// that previously killed the entire <script> block with SyntaxError.
async function unsubscribeFromEvent(eventId, btnEl) {
  let email = '';
  try { email = localStorage.getItem('seatx_last_email') || ''; } catch (_) { }
  if (!email || !email.includes('@')) return;
  // Optimistic UI: dim the row immediately
  const row = btnEl && btnEl.closest && btnEl.closest('.watch-row');
  if (row) { row.style.opacity = '.4'; row.style.pointerEvents = 'none'; }
  try {
    await fetch('/api/unsubscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId: eventId, email: email }),
    });
    await renderUserAlertsList(email, 'watch-list', lang);
  } catch (e) {
    if (row) { row.style.opacity = '1'; row.style.pointerEvents = ''; }
  }
}

// Render the Account tab's notification status block. Reads from
// Notification.permission + localStorage seatx_last_email — no server call.
function renderAccountStatus() {
  const t = T[lang] || {};
  // Push permission status
  const pushText = document.getElementById('acc-notif-push-text');
  const pushDot  = document.getElementById('acc-notif-push-dot');
  if (pushText) {
    if (!('Notification' in window)) {
      pushText.textContent = t.notifPushUnsupported || 'الجهاز لا يدعم تنبيهات الويب';
      if (pushDot) pushDot.style.display = 'none';
    } else if (Notification.permission === 'granted') {
      pushText.textContent = t.notifPushOn || '✓ تنبيهات لحظية مفعّلة';
      if (pushDot) pushDot.style.display = 'inline-flex';
    } else if (Notification.permission === 'denied') {
      pushText.textContent = t.notifPushBlocked || '○ تنبيهات الويب محجوبة من المتصفح';
      if (pushDot) pushDot.style.display = 'none';
    } else {
      pushText.textContent = t.notifPushOff || '○ تنبيهات الويب غير مفعّلة بعد';
      if (pushDot) pushDot.style.display = 'none';
    }
  }
  // Email status (from localStorage)
  const emailText = document.getElementById('acc-notif-email-text');
  let savedEmail = '';
  try { savedEmail = localStorage.getItem('seatx_last_email') || ''; } catch (_) { }
  if (emailText) {
    if (savedEmail) {
      emailText.textContent = (t.notifEmailOn || '📧 ') + savedEmail;
    } else {
      emailText.textContent = t.notifEmailOff || '○ ما اتسجّل بريد بعد';
    }
  }
  // Founder / trial / referral — live from GET /api/account (needs a saved email).
  if (savedEmail) loadAccountCard(savedEmail);
}

// ── Account identity + selling spine (client) ──────────────────────────────
// Capture ?ref=CODE once and remember it for the eventual signup.
function captureRef() {
  try {
    var p = new URLSearchParams(location.search).get('ref');
    var pm = p ? String(p).toUpperCase().replace(/^U-/, '') : '';
    if (pm && /^SX[A-Z2-9]{5}$/.test(pm)) {
      p = pm;
      localStorage.setItem('seatx_ref', p);
      // Count the click once per browser per code (top of the partner funnel).
      // Guarded by localStorage so a refresh doesn't re-count; server also
      // dampens per-IP. Fire-and-forget.
      try {
        var hitKey = 'seatx_refhit_' + p;
        if (!localStorage.getItem(hitKey)) {
          localStorage.setItem(hitKey, '1');
          fetch('/api/ref-hit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true, body: JSON.stringify({ code: p }) }).catch(function () { });
        }
      } catch (_) { }
    }
  } catch (_) { }
}
function getRef() { try { return localStorage.getItem('seatx_ref') || null; } catch (_) { return null; } }

// Live scarcity counters on the pricing cards. Pulls aggregate counts from
// /api/stats and fills the founder ($9/1000) + lifetime ($199/100) lines with
// real "spots remaining" numbers. Kept separate from the language-controlled
// badge so a lang toggle can't wipe it. Silent on failure (cards still valid).
async function loadFounderCounter() {
  var proEl = document.getElementById('pro-founder-live');
  var lifeEl = document.getElementById('founder-live');
  if (!proEl && !lifeEl) return;
  var ar = (typeof lang === 'undefined' || lang === 'ar');
  try {
    const r = await fetch('/api/stats');
    if (!r.ok) return;
    const d = await r.json();
    const fRemain = typeof d.founder_remaining === 'number' ? d.founder_remaining : null;
    const lRemain = typeof d.lifetime_remaining === 'number' ? d.lifetime_remaining : null;
    if (proEl && fRemain !== null) {
      const joined = d.founder_cap - fRemain;
      const pct = Math.min(100, Math.round((joined / d.founder_cap) * 100));
      proEl.innerHTML =
        '<div style="font-size:12px;color:var(--lime);font-family:var(--mono);font-weight:700">'
        + (ar ? '🔥 ٩$ الآن (بدل ١٩$) — مقفول مدى الحياة · باقي ' + fRemain + ' من ' + d.founder_cap
              : '🔥 $9 now (not $19) — locked for life · ' + fRemain + ' of ' + d.founder_cap + ' left')
        + '</div>'
        + '<div style="height:5px;border-radius:999px;background:rgba(255,255,255,.08);margin-top:6px;overflow:hidden">'
        + '<div style="height:100%;width:' + Math.max(3, pct) + '%;background:var(--lime);border-radius:999px"></div></div>';
    }
    if (lifeEl && lRemain !== null) {
      lifeEl.innerHTML =
        '<div style="font-size:12px;color:var(--lime);font-family:var(--mono);font-weight:700">'
        + (ar ? '💎 باقي ' + lRemain + ' مقعد Lifetime من ' + d.lifetime_cap + ' — ثم يغلق للأبد'
              : '💎 ' + lRemain + ' of ' + d.lifetime_cap + ' Lifetime seats left — then closed forever')
        + '</div>';
    }
  } catch (_) { }
}

// Create/fetch the account for an email. Called whenever we capture an email,
// so every user quietly gets a founder number + 7-day trial + referral code.
// Best-effort; never blocks the calling flow.
async function ensureAccount(email) {
  if (!email || email.indexOf('@') === -1) return null;
  try {
    const r = await fetch('/api/account', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email, guest_id: (window.fxGuest ? window.fxGuest() : null), ref: getRef() }),
    });
    const d = await r.json();
    if (d && d.isNew) trackSignup(email, d.account);
    return (d && d.account) ? d.account : null;
  } catch (_) { return null; }
}

// PostHog: one signup_completed + trial_started per NEW account (server says isNew), with the first-visit source.
// No backslashes/backticks here: this script lives inside a TS template string.
function trackSignup(email, acc) {
  try {
    if (!window.posthog || !posthog.capture) return;
    const u = (localStorage.getItem('seatx_utm') || '').split('/');
    const q = new URLSearchParams(location.search);
    const em = String(email || '').toLowerCase();
    const pr = {
      product: 'SeatX', method: 'email',
      src: q.get('src') || (u.length === 1 ? u[0] : '') || null,
      ref: getRef(),
      utm_source: u[0] || null,
      utm_medium: (u.length > 1 ? u[1] : '') || null,
      utm_campaign: (u.length > 2 ? u[2] : '') || null,
      is_test: em.indexOf('test-') === 0 || em.indexOf('test_') === 0 || em.indexOf('+test@') > -1 || em.indexOf('@example.') > -1,
    };
    posthog.capture('signup_completed', pr);
    posthog.capture('trial_started', Object.assign({ trial_days: (acc && acc.days_left) || 7 }, pr));
  } catch (_) { }
}

// Render the founder/trial card + referral block from a GET /api/account.
async function loadAccountCard(email) {
  const founder = document.getElementById('acc-founder');
  const refBlock = document.getElementById('acc-ref-block');
  const refBody = document.getElementById('acc-ref-body');
  let acc = null;
  try {
    const r = await fetch('/api/account?email=' + encodeURIComponent(email));
    if (r.ok) { const d = await r.json(); acc = d && d.account; }
    else if (r.status === 404) { acc = await ensureAccount(email); }  // auto-create if missing
  } catch (_) { }
  if (!acc) return;

  // Plan headline + trial countdown (loss-frame) OR trial-ended sell.
  const planNameEl = document.getElementById('acc-plan-name');
  const planLimitEl = document.getElementById('acc-plan-limit');
  if (acc.pro_active) {
    if (planNameEl) planNameEl.textContent = acc.plan === 'lifetime' ? 'Lifetime 💎' : acc.plan === 'pro' ? 'Pro' : 'Pro (تجربة)';
    if (planLimitEl) planLimitEl.textContent = 'باقي ' + acc.days_left + ' يوم · أسرع تنبيهات';
  } else {
    if (planNameEl) planNameEl.textContent = 'مجاني';
    if (planLimitEl) planLimitEl.textContent = 'انتهت تجربتك — تنبيهاتك أبطأ الآن';
  }

  // Founder scarcity + trial-ended sell copy.
  if (founder) {
    let html = '';
    if (acc.founder_number) {
      const spot = acc.founder_number;
      if (acc.founder_pro_available) {
        html += '<div style="font-size:12.5px;color:var(--lime);font-family:var(--mono)">💎 أنت المؤسس رقم ' + spot + ' من ' + acc.founder_cap + ' — سعرك ٩$ مقفول مدى الحياة</div>';
      } else {
        html += '<div style="font-size:12.5px;color:var(--muted2);font-family:var(--mono)">أنت العضو رقم ' + spot + '</div>';
      }
    }
    if (!acc.pro_active) {
      // No inline onclick with quoted args here — building it inside a
      // single-quoted JS string collides with the 'pro' quotes and breaks the
      // whole script. Attach the handler after innerHTML instead.
      html += '<div style="margin-top:10px;padding:12px 14px;border-radius:10px;background:rgba(249,115,22,.06);border:1px solid rgba(249,115,22,.2);font-size:13px;line-height:1.7;color:#e4e4e7">'
        + '<strong style="color:#fb923c">انتهت تجربتك Pro ⚡</strong><br>رجّع السرعة: '
        + '<button class="pc-btn" id="acc-trial-upgrade" style="width:auto;padding:6px 12px;margin:6px 6px 0 0;display:inline-block;font-size:12px">ترقية ٩$</button>'
        + '<span style="color:var(--muted2);font-size:12px">أو ادعُ صاحبين = أسبوع Pro مجانًا</span>'
        + '</div>';
    }
    founder.innerHTML = html;
    var upBtn = document.getElementById('acc-trial-upgrade');
    if (upBtn) upBtn.addEventListener('click', function () { openUpgradeModal('pro'); });
  }

  // Referral block.
  if (refBlock && refBody && acc.referral_url) {
    refBlock.style.display = 'block';
    const qualified = (typeof acc.referrals_qualified === 'number') ? acc.referrals_qualified : 0;
    const earned = acc.referral_days_earned || 0;
    const refUrl = acc.referral_url;
    const refCodeTxt = acc.referral_code || '';
    const friends = acc.referral_friends || [];
    const pct = Math.min(100, Math.round(Math.min(qualified, 2) / 2 * 100));
    const friendsHtml = friends.length
      ? friends.map(function (f) { return '<div style="display:flex;justify-content:space-between;padding:7px 0;border-bottom:1px solid var(--border);font-size:13px"><span style="direction:ltr">' + escapeHtmlClient(f.name) + '</span><span style="color:var(--lime);font-family:var(--mono)">' + (f.days ? '+' + f.days + ' أيام' : 'انضم') + '</span></div>'; }).join('')
      : '<div style="font-size:12.5px;color:var(--muted2)">ما انضم أحد لين الحين.</div>';
    // Ready-made content for getting people in (honest: no results claimed, no income promised).
    window._refTexts = [
      'اللقطة 1: صوّر شاشتك وانت تلصق رابط حدث في SeatX.\\nاللقطة 2: قول: «جرّبت تطبيق يتابع لي التذاكر وينبّهني إذا رجعت مقاعد».\\nاللقطة 3: «الرابط في البايو، وأول أسبوع Pro مجاني».',
      'أستخدم SeatX يتابع لي التذاكر وينبّهني إذا رجعت مقاعد. جرّبه، وأول أسبوع Pro مجاني: ' + refUrl,
      'تذاكر الحدث خلصت؟ SeatX ينبّهني إذا رجعت. رابطي: ' + refUrl + ' (كودي ' + refCodeTxt + ')\\nSeatX alerts me when tickets come back. Try it: ' + refUrl
    ];
    const guideTitles = ['فكرة فيديو تيك توك / ريلز (٣ أسطر)', 'نص جاهز لحالة الواتساب', 'نص جاهز للستوري'];
    const guideHtml = window._refTexts.map(function (t, i) {
      return '<div style="margin-top:10px;padding:12px;border:1px solid var(--border);border-radius:12px">'
        + '<div style="font-size:12.5px;font-weight:700;color:#fff;margin-bottom:6px">' + guideTitles[i] + '</div>'
        + '<div style="font-size:12.5px;color:var(--muted2);line-height:1.8;white-space:pre-line">' + escapeHtmlClient(t) + '</div>'
        + '<button class="gbtn" style="padding:8px 14px;font-size:12.5px;border-radius:10px;margin-top:8px;width:auto" data-copy-ref="' + i + '">نسخ</button></div>';
    }).join('');
    refBody.innerHTML = ''
      + '<div style="font-weight:800;color:#fff;font-size:15px;margin-top:10px" id="acc-ref-progress">' + escapeHtmlClient(acc.referral_progress || '') + '</div>'
      + '<div style="height:7px;border-radius:999px;background:rgba(255,255,255,.08);margin-top:8px;overflow:hidden"><div style="height:100%;width:' + pct + '%;background:var(--lime);border-radius:999px"></div></div>'
      + '<div style="display:flex;gap:8px;margin-top:14px">'
      +   '<input class="modal-input" id="acc-ref-url" readonly value="' + escapeHtmlClient(refUrl) + '" style="margin-bottom:0;font-size:13px;direction:ltr;text-align:left"/>'
      +   '<button class="gbtn" style="padding:12px 18px;font-size:13px;border-radius:11px;white-space:nowrap" onclick="copyRefLink()">نسخ</button>'
      + '</div>'
      + '<div style="display:flex;gap:8px;margin-top:8px">'
      +   '<a class="pc-btn" style="flex:1;text-decoration:none;text-align:center;padding:11px" href="https://wa.me/?text=' + encodeURIComponent(acc.referral_share_text || refUrl) + '" target="_blank" rel="noopener">مشاركة واتساب</a>'
      + '</div>'
      + '<div style="margin-top:14px;font-size:13px;font-weight:700;color:#fff">أيامك المكتسبة: <span style="color:var(--lime);font-family:var(--mono)">' + earned + ' يوم</span></div>'
      + '<div style="margin-top:12px;font-size:13px;font-weight:700;color:#fff">أصحابك</div>' + friendsHtml
      + (acc.referrals_waiting ? '<div style="margin-top:6px;font-size:12px;color:var(--muted2)">' + acc.referrals_waiting + ' سجّلوا وينتظرون يفعّلون أول مراقبة.</div>' : '')
      + '<div style="margin-top:18px;font-size:14px;font-weight:800;color:#fff">كيف تجيب ناس</div>'
      + '<div style="font-size:12.5px;color:var(--muted2);margin-top:4px">أفكار جاهزة برابطك. عدّلها بأسلوبك.</div>' + guideHtml;
    refBody.querySelectorAll('[data-copy-ref]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var t = window._refTexts[parseInt(btn.getAttribute('data-copy-ref'), 10)] || '';
        try { await navigator.clipboard.writeText(t); btn.textContent = 'تم النسخ ✓'; } catch (_) { btn.textContent = 'انسخه يدوياً'; }
      });
    });
    // NOTE: no self-serve "become a partner" CTA here. The affiliate program is
    // invite-only — the founder picks partners from /admin and hands them their
    // /partner link directly.
  }
}

function copyRefLink() {
  const el = document.getElementById('acc-ref-url');
  if (!el) return;
  try { navigator.clipboard.writeText(el.value); if (window.fxToast) {} }
  catch (_) { el.select(); try { document.execCommand('copy'); } catch (__) {} }
  alert('تم نسخ رابط دعوتك ✅');
}

// Re-pull the alerts feed when the Alerts tab is opened or refresh tapped.
// Filters out 'metadata_updated' — that's housekeeping noise, not a market
// movement. Alerts tab shows ONLY: status_change, alert_sent, watcher_added.

// =============================================================================
// MIX DESIGN client helpers (B board + A ticket). No backticks / no dollar-brace
// here: this block lives inside the server template literal.
// =============================================================================
function xMsg(ar, en) { return lang === 'en' ? en : ar; }
function mxLang(l) {
  document.querySelectorAll('[data-en]').forEach(function (el) {
    if (!el.hasAttribute('data-ar')) el.setAttribute('data-ar', el.textContent);
    el.textContent = l === 'en' ? el.getAttribute('data-en') : el.getAttribute('data-ar');
  });
  document.querySelectorAll('[data-en-ph]').forEach(function (el) {
    if (!el.hasAttribute('data-ar-ph')) el.setAttribute('data-ar-ph', el.getAttribute('placeholder') || '');
    el.setAttribute('placeholder', l === 'en' ? el.getAttribute('data-en-ph') : el.getAttribute('data-ar-ph'));
  });
}
var X_TITLE_AR = [['Al Nassr', 'النصر'], ['Al-Nassr', 'النصر'], ['Al Hilal', 'الهلال'], ['Al-Hilal', 'الهلال'], ['Al Ittihad', 'الاتحاد'], ['Al Ahli', 'الأهلي'], ['Al Qadsiah', 'القادسية'], ['Al Shabab', 'الشباب'], ['Riyadh Season', 'موسم الرياض'], ['Boulevard World', 'بوليفارد وورلد'], [' vs ', ' × '], [' VS ', ' × ']];
function xTitle(t) {
  var s = String(t || '');
  if (lang === 'en') return s;
  X_TITLE_AR.forEach(function (p) { s = s.split(p[0]).join(p[1]); });
  return s;
}
var X_TICKET_SVG = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8a2 2 0 0 0 2-2h14a2 2 0 0 0 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 0-2 2H5a2 2 0 0 0-2-2v-2a2 2 0 0 0 0-4z"/><path d="M14 6v12" stroke-dasharray="2 2"/></svg>';
var X_CATS_C = [['any', 'أي فئة', 'Any category'], ['vip', 'VIP', 'VIP'], ['premium', 'بريميوم', 'Premium'], ['cat1', 'الفئة الأولى', 'Category 1'], ['cat2', 'الفئة الثانية', 'Category 2'], ['cat3', 'الفئة الثالثة', 'Category 3'], ['family', 'العائلات', 'Family']];
function xCatLabel(v) {
  for (var i = 0; i < X_CATS_C.length; i++) if (X_CATS_C[i][0] === v) return lang === 'en' ? X_CATS_C[i][2] : X_CATS_C[i][1];
  return '';
}
function xPrefsHTML(sfx) {
  var en = lang === 'en';
  var h = '<div class="x-prefs"><label class="x-lbl" for="cat-' + sfx + '">' + (en ? 'Seat category' : 'درجة المقاعد') + '</label><select class="x-in" id="cat-' + sfx + '">';
  X_CATS_C.forEach(function (c) { h += '<option value="' + c[0] + '">' + (en ? c[2] : c[1]) + '</option>'; });
  h += '</select><label class="x-lbl" for="max-' + sfx + '">' + (en ? 'Max price per ticket (SAR, optional)' : 'أعلى سعر للتذكرة بالريال (اختياري)') + '</label>'
    + '<input class="x-in" id="max-' + sfx + '" type="text" inputmode="numeric" maxlength="6" placeholder="' + (en ? 'e.g. 300' : 'مثال: 300') + '"/>'
    + '<p class="x-note">' + (en ? 'Platforms do not show categories to automatic checks yet, so we alert you on any return and remind you of your category and cap.' : 'المنصات ما تعرض الفئة للفحص الآلي بعد، فننبّهك على أي رجوع ونذكّرك بفئتك وسقفك.') + '</p></div>';
  return h;
}
function xPrefsPayload(sfx) {
  var c = document.getElementById('cat-' + sfx);
  var m = document.getElementById('max-' + sfx);
  var out = {};
  if (c && c.value && c.value !== 'any') out.seatCategory = c.value;
  if (m && m.value.trim()) out.maxPrice = m.value.trim();
  return out;
}
function xPick(name) {
  ['link', 'queue', 'none'].forEach(function (k) {
    var b = document.getElementById('pk-' + k);
    if (b) b.setAttribute('aria-selected', k === name ? 'true' : 'false');
  });
  document.querySelectorAll('[data-pane]').forEach(function (el) {
    el.classList.toggle('x-on-pane', el.getAttribute('data-pane') === name);
  });
  var first = name === 'link' ? 'qh-url' : name === 'queue' ? 'qm-event' : 'rq-event';
  setTimeout(function () { var el = document.getElementById(first); if (el) { try { el.focus({ preventScroll: true }); } catch (_) { } } }, 60);
}
function xFilter(st, btn) {
  document.querySelectorAll('#x-board .x-tk').forEach(function (r) { r.classList.toggle('hide', st !== 'all' && r.getAttribute('data-st') !== st); });
  document.querySelectorAll('#x-filters button').forEach(function (b) { b.classList.toggle('on', b === btn); });
}
function xOpen(sfx) {
  var stub = document.getElementById('stub-' + sfx);
  if (!stub) return;
  stub.classList.add('x-exp');
  var em = document.getElementById('em-' + sfx);
  try { var saved = localStorage.getItem('seatx_last_email'); if (em && saved && !em.value) em.value = saved; } catch (_) { }
  setTimeout(function () { if (em) { try { em.focus({ preventScroll: true }); } catch (_) { } } }, 120);
}
async function xSub(eventId, sfx) {
  var em = document.getElementById('em-' + sfx);
  var err = document.getElementById('err-' + sfx);
  var email = em ? em.value.trim() : '';
  function fail(msg) { if (err) { err.textContent = msg; err.classList.add('on'); } }
  if (err) err.classList.remove('on');
  if (!email || email.indexOf('@') < 1) { fail(xMsg('اكتب إيميل صحيح', 'Enter a valid email')); return; }
  var body = Object.assign({ eventId: eventId, email: email, utm: visitUtm() }, xPrefsPayload(sfx));
  try {
    var r = await fetch('/api/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    var data = {};
    try { data = await r.json(); } catch (_) { }
    if (r.status === 403 && data.upgrade) { openUpgradeModal('pro'); return; }
    if (data.error === 'invalid_max_price') { fail(xMsg('السعر لازم يكون رقم صحيح بالريال', 'Price must be a whole number in SAR')); return; }
    if (!r.ok) { fail(xMsg('صار خطأ، جرّب مرة ثانية', 'Something went wrong, try again')); return; }
    try { localStorage.setItem('seatx_last_email', email); } catch (_) { }
    var stub = document.getElementById('stub-' + sfx);
    if (stub) {
      stub.classList.remove('x-exp'); stub.classList.add('x-armed');
      var tk = stub.closest('.x-tk'); if (tk) tk.classList.add('is-armed');
    }
    tryEnablePush(email);
    ensureAccount(email);
    if (data.inserted) setTimeout(function () { showFirstAlertShareCard(email); }, 1200);
  } catch (e) {
    fail(xMsg('تعذّر الاتصال، جرّب مرة ثانية', 'Connection failed, try again'));
  }
}
async function xManageLink() {
  var el = document.getElementById('manage-email');
  var msg = document.getElementById('manage-msg');
  var email = el ? el.value.trim() : '';
  if (!email || email.indexOf('@') < 1) { alert(xMsg('اكتب إيميل صحيح', 'Enter a valid email')); return; }
  try {
    var r = await fetch('/api/account/manage-link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email }) });
    if (msg) msg.textContent = r.ok ? xMsg('إذا عندك حساب، وصلك إيميل فيه الرابط (يشتغل 30 دقيقة).', 'If you have an account, an email with the link is on its way (valid 30 minutes).') : xMsg('جرّب بعد شوي.', 'Try again in a moment.');
  } catch (_) { if (msg) msg.textContent = xMsg('جرّب بعد شوي.', 'Try again in a moment.'); }
}
function xRefShow() {
  var el = document.getElementById('ref-email');
  var email = el ? el.value.trim() : '';
  if (!email || email.indexOf('@') < 1) { alert(xMsg('اكتب إيميل صحيح', 'Enter a valid email')); return; }
  try { localStorage.setItem('seatx_last_email', email); } catch (_) { }
  loadAccountCard(email);
}
function xDayLabel(d) {
  var now = new Date();
  var a = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  var b = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  var diff = Math.round((a - b) / 86400000);
  if (diff === 0) return xMsg('اليوم', 'Today');
  if (diff === 1) return xMsg('أمس', 'Yesterday');
  return d.getDate() + '/' + (d.getMonth() + 1);
}
async function loadReturnInsight() {
  var box = document.getElementById('x-insight');
  if (!box) return;
  try {
    var r = await fetch('/api/return-insight');
    if (!r.ok) return;
    var d = await r.json();
    var p = box.querySelector('p');
    if (!p) return;
    if (d.ready) {
      var pct = Math.round((d.peakShare || 0) * 100);
      p.textContent = xMsg(
        'أغلب الرجوع اللي رصدناه بين الساعة ' + d.peakHourFrom + ':00 و ' + d.peakHourTo + ':00 بتوقيت الرياض (' + pct + '٪ من ' + d.totalReturns + ' رجعة في ' + d.eventsWithReturns + ' فعالية).',
        'Most returns we logged came between ' + d.peakHourFrom + ':00 and ' + d.peakHourTo + ':00 Riyadh time (' + pct + '% of ' + d.totalReturns + ' returns across ' + d.eventsWithReturns + ' events).');
    } else {
      p.textContent = xMsg(
        'نسجّل كل رجوع تذاكر نرصده. نعرض متى ترجع عادة بعد ما نرصد رجوع في ' + d.minEvents + ' فعاليات على الأقل — الحين: ' + d.eventsWithReturns + '.',
        'We log every ticket return we detect. We show when tickets usually return once we have returns in at least ' + d.minEvents + ' events — now: ' + d.eventsWithReturns + '.');
    }
    box.style.display = '';
  } catch (_) { }
}

async function loadAlertsFeed() {
  const target = document.getElementById('alerts-list');
  if (!target) return;
  try {
    const r = await fetch('/api/feed');
    const data = await r.json();
    const items = (data.logs || [])
      .filter(f => f.type === 'status_change' || f.type === 'alert_sent' || f.type === 'watcher_added' || f.type === 'availability_detected' || f.type === 'demand_spike')
      .slice(0, 30);
    if (items.length === 0) {
      const tt = T[lang] || T.ar;
      target.innerHTML = ''
        + '<div class="x-empty"><span class="x-stamp">QUIET</span>'
        +   '<b>' + (tt.alertsEmptyTitle || 'ما فيه تنبيهات حتى الآن') + '</b>'
        +   '<p>' + (tt.alertsEmptyBody || 'إذا رجعت مقاعد أو ظهرت فرصة على حدث تتابعه، بنعرض التنبيه هنا.') + '</p>'
        +   '<button type="button" class="x-act" onclick="goHomeAndAddEvent()">' + (tt.emptyCtaAdd || 'أضف حدث للمتابعة') + '</button>'
        + '</div>';
      return;
    }
    var lastDay = '';
    target.innerHTML = items.map(f => {
      const cls = f.type === 'alert_sent' ? 'x-al a-seat'
                : (f.type === 'status_change' || f.type === 'availability_detected') ? 'x-al a-sale'
                : 'x-al';
      const t2 = new Date(f.createdAt);
      const time = String(t2.getHours()).padStart(2, '0') + ':' + String(t2.getMinutes()).padStart(2, '0');
      const day = xDayLabel(t2);
      const head = day !== lastDay ? '<div class="x-day">' + day + '</div>' : '';
      lastDay = day;
      return head + '<div class="' + cls + '"><div class="x-date"><b>' + time + '</b></div><div class="x-al-m">' + escapeHtmlClient(xTitle(f.message || '')) + '</div></div>';
    }).join('');
  } catch (e) { /* keep last state */ }
}

// Restore previously-used email so the watching/account tabs feel personal.
function prefillSavedEmail() {
  try {
    const e = localStorage.getItem('seatx_last_email');
    if (!e) return;
    const w = document.getElementById('watch-email');
    const a = document.getElementById('acc-email');
    if (w) w.value = e;
    if (a) a.value = e;
  } catch (_) { }
}

document.addEventListener('DOMContentLoaded', () => {
  // Arabic-first: load AR by default. User can toggle EN via the nav switch.
  captureRef();               // grab ?ref=CODE before anything else
  setLang('ar');
  initTimers();
  animateScoreBars();
  startRotatingPlaceholder();
  prefillSavedEmail();
  loadFounderCounter();       // live "spots remaining" scarcity on pricing cards
  // If we already know the user's email, quietly ensure their account exists
  // (founder number + trial) so the profile is populated when they open it.
  try { const e = localStorage.getItem('seatx_last_email'); if (e) ensureAccount(e); } catch (_) { }
  // Initial tab = home. switchTab also handles the .active-tab class set we
  // ship in the static HTML (everything tagged data-tab="home" already has
  // .active-tab), so this is a no-op on first paint but keeps state aligned.
  switchTab('home');
  initPush();
  // Show the install bar for iOS (never fires beforeinstallprompt) and for any
  // case where the prompt was already captured before this ran.
  if ((seatxIsIOS() || deferredInstallPrompt) && !seatxStandalone()) maybeShowInstall();
});
</script>
</body>
</html>`;
}

// =============================================================================
// EVENT DETAIL PAGE
// =============================================================================
function getEventHTML(e: any, lang: 'en' | 'ar'): string {
  const isAr = lang === 'ar';
  const band = e.demand_band || 'low';
  const demandColor = getDemandColor(band);
  const demandLabel = getDemandLabel(band, lang);
  const statusLabel = e.status === 'available'
    ? (isAr ? '⚡ متاح' : '⚡ Available')
    : e.status === 'maybe_available'
      ? (isAr ? '👀 ربما متاح' : '👀 Maybe Available')
      : (isAr ? '○ قيد المراقبة' : '○ Monitoring');
  const safeTitle = escapeHtml(e.title || '');
  const watchersLabel = isAr ? 'يتابعون' : 'watching';
  const demandPrefix = isAr ? 'الطلب:' : 'Demand:';
  const ctaText = isAr ? 'تنبيه عند توفر المقاعد ←' : 'Get alerted when seats appear →';
  const subText = isAr ? 'مجاني · بدون حساب · تنبيهات فورية' : 'Free · No account needed · Real-time alerts';
  const shareWA = isAr ? 'واتساب' : 'WhatsApp';
  const shareTW = isAr ? 'تويتر' : 'X / Twitter';
  const shareCopy = isAr ? 'نسخ الرابط' : 'Copy link';
  const shareCopied = isAr ? '✓ تم النسخ!' : '✓ Copied!';
  const homeUrl = process.env.PUBLIC_BASE_URL || 'https://seatx-production.up.railway.app';
  const eventUrl = `${homeUrl}/event/${e.id}` + (isAr ? '?lang=ar' : '');
  const shareText = isAr
    ? `شيك على هذا في SeatX — ${e.title} ${eventUrl}`
    : `Check this on SeatX — ${e.title} ${eventUrl}`;
  // SEO: canonical + structured data. Availability mirrors the real monitored
  // status (no fabricated dates — event_date is free-text, so startDate is
  // omitted rather than invented).
  const canonical = `${SITE_URL}/event/${e.id}`;
  const availability = e.status === 'available' ? 'InStock' : e.status === 'maybe_available' ? 'LimitedAvailability' : 'SoldOut';
  const metaDesc = isAr
    ? `تابع ${e.title} على SeatX. ${e.watchers_count || 0} يتابعون. نبّهك لحظة رجوع المقاعد إذا نفدت التذاكر.`
    : `Track ${e.title} on SeatX. ${e.watchers_count || 0} watching. Get alerted the second seats return.`;
  const eventJsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Event', name: e.title || '', url: canonical, description: metaDesc,
        ...(e.location ? { location: { '@type': 'Place', name: e.location } } : {}),
        offers: { '@type': 'Offer', availability: 'https://schema.org/' + availability, url: canonical },
      },
      {
        '@type': 'FAQPage', mainEntity: [
          { '@type': 'Question', name: `متى ترجع تذاكر ${e.title}؟`, acceptedAnswer: { '@type': 'Answer', text: 'ما فيه وقت مضمون لرجوع التذاكر، لكن SeatX يراقب المصادر الرسمية على مدار الساعة وينبّهك لحظة رجوع المقاعد قبل غيرك.' } },
          { '@type': 'Question', name: `كيف أتنبّه لرجوع تذاكر ${e.title}؟`, acceptedAnswer: { '@type': 'Answer', text: 'فعّل تنبيه SeatX على صفحة الحدث بإدخال بريدك أو تفعيل الإشعارات، وبيوصلك تنبيه فوري لحظة توفر المقاعد.' } },
        ],
      },
    ],
  });

  return `<!DOCTYPE html>
<html lang="${lang}" dir="${isAr ? 'rtl' : 'ltr'}">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${safeTitle} — SeatX</title>
<meta name="description" content="${escapeHtml(metaDesc)}"/>
<meta name="robots" content="index,follow,max-image-preview:large"/>
<link rel="canonical" href="${canonical}"/>
<meta property="og:type" content="website"/>
<meta property="og:site_name" content="SeatX"/>
<meta property="og:url" content="${canonical}"/>
<meta property="og:locale" content="${isAr ? 'ar_SA' : 'en_US'}"/>
<meta property="og:title" content="${safeTitle} — SeatX"/>
<meta property="og:description" content="${escapeHtml(metaDesc)}"/>
<meta name="twitter:card" content="summary_large_image"/>
<meta property="og:image" content="${e.hero_image ? escapeHtml(e.hero_image) : OG_IMAGE}"/>
<meta name="twitter:image" content="${e.hero_image ? escapeHtml(e.hero_image) : OG_IMAGE}"/>
<script type="application/ld+json">${eventJsonLd}</script>
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;600;700;800;900&family=IBM+Plex+Sans+Arabic:wght@400;500;600;700;800&display=swap" rel="stylesheet"/>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#080a0e;color:#f4f4f5;font-family:${isAr ? "'IBM Plex Sans Arabic',sans-serif" : "'DM Sans',sans-serif"};min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px}
.card{position:relative;background:#0d1018;border:1px solid rgba(255,255,255,.07);border-radius:24px;max-width:480px;width:100%;overflow:hidden}
.card-img{height:200px;background:linear-gradient(135deg,#0d1117,#1a1f2e);display:flex;align-items:center;justify-content:center;position:relative}
.card-img img{width:100%;height:100%;object-fit:cover}
.card-body{padding:24px}
.brand{font-size:11px;font-weight:700;color:#a3e635;letter-spacing:.15em;text-transform:uppercase;margin-bottom:16px}
.title{font-size:24px;font-weight:900;color:#fff;margin-bottom:8px;line-height:1.2}
.status{display:inline-flex;align-items:center;gap:6px;padding:4px 12px;border-radius:100px;font-size:12px;font-weight:700;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1);color:#a1a1aa;margin-bottom:16px}
.meta{display:flex;gap:16px;margin-bottom:20px;flex-wrap:wrap}
.meta-item{font-size:13px;color:#71717a}
.meta-item strong{color:#fff;font-weight:700}
.cta{display:block;background:#a3e635;color:#000;font-weight:800;font-size:15px;padding:14px;border-radius:12px;text-align:center;text-decoration:none;margin-bottom:12px}
.cta:hover{background:#bef264}
.sub{font-size:12px;color:#52525b;text-align:center}
.share-row{display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap}
.share-btn{display:inline-flex;align-items:center;justify-content:center;padding:10px 16px;border-radius:10px;font-size:13px;font-weight:700;text-decoration:none;border:none;cursor:pointer;flex:1;font-family:inherit}
.share-btn.whatsapp{background:#25d366;color:#000}
.share-btn.twitter{background:#000;color:#fff;border:1px solid rgba(255,255,255,.15)}
.share-btn.copy{background:rgba(255,255,255,.08);color:#fff}
</style>
${POSTHOG_TAG}</head>
<body>
<div class="card">
  ${e.hero_image
      ? `<div class="card-img"><img src="${escapeHtml(e.hero_image)}" alt="${safeTitle}"/></div>`
      : `<div class="card-img"><div style="text-align:center"><div style="font-size:12px;font-weight:700;color:rgba(163,230,53,.6);letter-spacing:.15em;text-transform:uppercase;margin-bottom:8px">LIVE EVENT</div><div style="font-size:18px;font-weight:800;color:#fff">${safeTitle}</div></div></div>`}
  <div class="card-body">
    <div class="brand">SEATX · ${isAr ? 'ذكاء سوق المقاعد' : 'Live Intelligence'}</div>
    <div class="title">${safeTitle}</div>
    <div class="status">${statusLabel}</div>
    <div class="meta">
      <div class="meta-item">👥 <strong>${e.watchers_count || 0}</strong> ${watchersLabel}</div>
      <div class="meta-item">📊 ${demandPrefix} <strong style="color:${demandColor}">${demandLabel}</strong></div>
    </div>
    ${e.event_date ? `<div class="meta-item" style="margin-bottom:12px">📅 ${escapeHtml(e.event_date)}</div>` : ''}
    ${e.location ? `<div class="meta-item" style="margin-bottom:16px">📍 ${escapeHtml(e.location)}</div>` : ''}
    <a class="cta" href="${homeUrl}">${ctaText}</a>
    <div class="share-row">
      <a class="share-btn whatsapp" href="https://wa.me/?text=${encodeURIComponent(shareText)}" target="_blank" rel="noopener">${shareWA}</a>
      <a class="share-btn twitter" href="https://twitter.com/intent/tweet?text=${encodeURIComponent(shareText)}" target="_blank" rel="noopener">${shareTW}</a>
      <button class="share-btn copy" onclick="navigator.clipboard.writeText(window.location.href).then(()=>this.textContent='${shareCopied}')">${shareCopy}</button>
    </div>
    <div class="sub">${subText}</div>
  </div>
</div>
</body>
</html>`;
}

// =============================================================================
// ROUTES
// =============================================================================
app.get('/', async (_req: Request, res: Response) => {
  let events: any[] = [];
  let feed: any[] = [];
  let alerts24h = 0;
  try {
    const r = await pool.query(`SELECT * FROM events WHERE ${notDemoSql()} ORDER BY demand_score DESC, created_at DESC`);
    events = r.rows;
  } catch (_) { }
  try {
    feed = await getActivityFeed(20);
  } catch (_) { }
  try {
    // Real DB stat for the "why now" section. No fake numbers.
    const a = await pool.query(
      `SELECT COUNT(*) AS c FROM activity_logs
       WHERE type IN ('alert_sent','status_change')
         AND created_at > NOW() - INTERVAL '24 hours'`
    );
    alerts24h = parseInt(a.rows[0]?.c || '0', 10) || 0;
  } catch (_) { }
  // Distinct real watchers (unique emails subscribed to non-demo events), not a sum of per-event counters.
  let watchersDistinct: number | null = null;
  try {
    const w = await pool.query(
      `SELECT COUNT(DISTINCT LOWER(s.email)) AS c FROM subscriptions s
       JOIN events e ON e.id = s.event_id WHERE ${notDemoSql('e.title')}`
    );
    watchersDistinct = parseInt(w.rows[0]?.c || '0', 10) || 0;
  } catch (_) { }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(getHTML(events, feed, alerts24h, watchersDistinct));
});

// ── SEO / GEO ────────────────────────────────────────────────────────────────
registerLegal(app, SITE_URL, billingEnabled);

registerBilling(app, { isValidEmail, rateLimit, getIP });
registerAccountActions(app, { isValidEmail, rateLimit, getIP, hashEmail });

// Health probe (Railway / uptime checks): proves the process is up and the database answers.
app.get('/api/health', async (_req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store');
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, db: true, time: new Date().toISOString() });
  } catch (_) {
    res.status(503).json({ ok: false, db: false });
  }
});

app.get('/robots.txt', (_req: Request, res: Response) => {
  res.type('text/plain').send(
    `User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nDisallow: /partner\n\n# AI answer engines may read and cite public pages\nUser-agent: GPTBot\nAllow: /\nUser-agent: OAI-SearchBot\nAllow: /\nUser-agent: ChatGPT-User\nAllow: /\nUser-agent: PerplexityBot\nAllow: /\nUser-agent: ClaudeBot\nAllow: /\nUser-agent: Google-Extended\nAllow: /\n\nSitemap: ${SITE_URL}/sitemap.xml\n`
  );
});

// PWA manifest — makes SeatX installable ("add to home screen", standalone,
// app icon + name). Served dynamically so the origin matches the canonical host.
app.get('/manifest.webmanifest', (_req: Request, res: Response) => {
  res.type('application/manifest+json').send(JSON.stringify({
    name: 'SeatX — تنبيهات التذاكر',
    short_name: 'SeatX',
    description: 'اعرف لحظة رجوع مقاعد التذاكر في السعودية قبل أي شخص.',
    lang: 'ar', dir: 'rtl',
    start_url: '/?src=pwa', scope: '/',
    display: 'standalone', orientation: 'portrait',
    background_color: '#0a0e14', theme_color: '#0a0e14',
    categories: ['sports', 'entertainment', 'utilities'],
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }));
});

// Plain-language description for LLMs / answer engines (GEO). Helps ChatGPT,
// Perplexity, Gemini describe + cite SeatX accurately. Facts only; no guarantees.
function llmsBody(full: boolean): string {
  const base = `# SeatX (سييت إكس)

> SeatX هو خدمة تنبيهات فورية لتذاكر المباريات والحفلات والفعاليات في السعودية والخليج. عندما تنفد تذاكر حدث، يراقب SeatX المصادر الرسمية وينبّهك لحظة رجوع المقاعد قبل غيرك.
> SeatX is a real-time ticket-return alert service for sports, concerts and events in Saudi Arabia. It monitors official ticket sources and alerts you the second sold-out seats return.

## What it is / is not
- It monitors official sources (for example webook and Ticketmaster) and sends instant alerts (email or push) when seats return.
- It sells speed and priority of alerts, not tickets. It does not resell tickets, does not bypass queues, and does not guarantee that tickets will return. Purchase happens on the official source.
- Arabic-first, built for the Saudi/Gulf market. Works in the browser and can be added to the home screen.

## لمن
- مشجعو الأندية والمنتخب، وحضور الحفلات والفعاليات اللي نفدت تذاكرها وينتظرون رجوع مقاعد.

## Pricing (USD)
- Free trial: 7 days, starts automatically.
- Priority plan: $90 billed once a year, or $9/month founder price for the first 1000 subscribers (then $19/month).
- Lifetime access: $199 one-time, first 100 only.

## How to start
1. Open ${SITE_URL}/ and pick a monitored event (or add yours).
2. Enable the alert with your email (or push notifications).
3. When seats return you get an instant alert; complete the purchase on the official source.

## Key pages
- Home: ${SITE_URL}/
- Guide (Arabic): how to catch returned tickets: ${SITE_URL}/guide/ticket-return-alerts
- Monitored events: ${SITE_URL}/events
- Full version of this file: ${SITE_URL}/llms-full.txt
`;
  if (!full) return base;
  return base + '\n## FAQ\n' + SEO_FAQ.map(([q, a]) => `Q: ${q}\nA: ${a}`).join('\n\n') + '\n';
}
app.get('/llms.txt', (_req: Request, res: Response) => {
  res.type('text/plain; charset=utf-8').send(llmsBody(false));
});
app.get('/llms-full.txt', (_req: Request, res: Response) => {
  res.type('text/plain; charset=utf-8').send(llmsBody(true));
});

app.get('/sitemap.xml', async (_req: Request, res: Response) => {
  let rows: any[] = [];
  try { rows = (await pool.query(`SELECT id, created_at FROM events WHERE ${notDemoSql()} ORDER BY id DESC LIMIT 5000`)).rows; } catch (_) { }
  const urls: string[] = [
    `<url><loc>${SITE_URL}/</loc><changefreq>hourly</changefreq><priority>1.0</priority></url>`,
    `<url><loc>${SITE_URL}/guide/ticket-return-alerts</loc><changefreq>monthly</changefreq><priority>0.9</priority></url>`,
    `<url><loc>${SITE_URL}/events</loc><changefreq>hourly</changefreq><priority>0.9</priority></url>`,
    ...rows.map(r => {
      const lm = r.created_at ? `<lastmod>${new Date(r.created_at).toISOString().slice(0, 10)}</lastmod>` : '';
      return `<url><loc>${SITE_URL}/event/${r.id}</loc>${lm}<changefreq>hourly</changefreq><priority>0.8</priority></url>`;
    }),
  ];
  res.type('application/xml').send(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>`
  );
});

// Public, crawlable index of monitored events — the SEO hub that gives Google a
// path to every event page and ranks for "تذاكر ... تنبيه رجوع المقاعد" queries.
// SEO/GEO pillar page: ticket-return alerts. Facts only from SeatX's own behaviour; no guarantees, no invented stats.
const GUIDE_FAQ: Array<[string, string]> = [
  ['هل ترجع تذاكر المباريات فعلًا بعد ما تنفد؟', 'أحيانًا. قد تظهر مقاعد متاحة من جديد لما تنتهي مهلة دفع حجز أو تُلغى بعض الطلبات. لكن ما فيه وقت أو ضمان لرجوعها.'],
  ['كيف أعرف إن رجعت مقاعد بدون ما أراقب الصفحة طول اليوم؟', 'فعّل تنبيه SeatX على الحدث. يراقب المصادر الرسمية ويرسل لك تنبيه فوري ببريدك أو بالإشعارات لحظة ظهور مقاعد.'],
  ['هل SeatX يشتري التذكرة بدالي؟', 'لا. SeatX ينبّهك فقط، وتكمّل الشراء بنفسك من المصدر الرسمي. وهو لا يتجاوز الطوابير ولا يعيد بيع التذاكر.'],
  ['كم يكلف SeatX؟', 'تجربة مجانية 7 أيام، وبعدها خطة الأولوية بسعر المؤسسين 9 دولار شهريًا لأول 1000 مشترك (بعدها 19 دولار)، أو وصول مدى الحياة بـ 199 دولار لأول 100.'],
];

app.get('/guide/ticket-return-alerts', (_req: Request, res: Response) => {
  const url = SITE_URL + '/guide/ticket-return-alerts';
  const title = 'تنبيه رجوع تذاكر المباريات في السعودية — دليل عملي';
  const desc = 'كيف تمسك تذكرة مباراة أو حفلة رجعت بعد ما نفدت: قائمة خطوات جاهزة، وكيف ينبّهك SeatX لحظة رجوع المقاعد من المصادر الرسمية.';
  const ld = JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'Article', headline: title, description: desc, inLanguage: 'ar', datePublished: '2026-11-17', dateModified: '2026-11-17',
        mainEntityOfPage: url, image: OG_IMAGE,
        author: { '@type': 'Organization', name: 'SeatX', url: SITE_URL + '/' }, publisher: { '@type': 'Organization', name: 'SeatX', url: SITE_URL + '/' } },
      { '@type': 'BreadcrumbList', itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'SeatX', item: SITE_URL + '/' },
        { '@type': 'ListItem', position: 2, name: 'تنبيه رجوع التذاكر', item: url } ] },
      { '@type': 'FAQPage', mainEntity: GUIDE_FAQ.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
    ],
  }).replace(/</g, '\\u003c');
  const faq = GUIDE_FAQ.map(([q, a]) => `<details><summary>${escapeHtml(q)}</summary><p>${escapeHtml(a)}</p></details>`).join('');
  const inner = `
    <div class="brand">SEAT<span class="x">X</span></div>
    <h1>كيف تمسك تذكرة مباراة أو حفلة رجعت بعد ما نفدت</h1>
    <div class="note"><b>تنبيه رجوع التذاكر</b> هو إشعار فوري يوصلك لما تظهر مقاعد متاحة على حدث كان «نفد». <b>SeatX هو خدمة سعودية لتنبيه رجوع التذاكر</b>: يراقب المصادر الرسمية (مثل webook وتكت ماستر) وينبّهك لحظة رجوع المقاعد، وأنت تكمّل الشراء من المصدر الرسمي.</div>

    <h2>ليش تنفد التذاكر ثم ترجع؟</h2>
    <p>لما تُفتح مبيعات مباراة أو حفلة كبيرة تنتهي التذاكر خلال وقت قصير. بعدها قد تظهر مقاعد من جديد، مثلًا لما تنتهي مهلة دفع حجز أو تُلغى بعض الطلبات. هذي المقاعد تبقى متاحة دقائق قليلة أحيانًا، ومن يشوفها أول هو اللي يحجزها. ما فيه وقت مضمون ولا ضمان إنها ترجع، لكن اللي يعرف بسرعة عنده فرصة أحسن.</p>

    <h2>قائمة تجهيز قبل ما ترجع التذاكر</h2>
    <ol>
      <li><b>جهّز حسابك:</b> سجّل دخول في منصة التذاكر الرسمية قبل لا تحتاج.</li>
      <li><b>جهّز الدفع:</b> بطاقتك محفوظة أو جاهزة، وحدّها يكفي للحجز.</li>
      <li><b>حدد المطلوب:</b> كم تذكرة تبغى، وأي فئة تقبل فيها (مو بس الأفضل).</li>
      <li><b>فعّل التنبيه:</b> لا تعتمد على إنك تفتح الصفحة كل شوي.</li>
      <li><b>افتح التنبيه فورًا:</b> أول دقيقة هي الأهم، لا تأجل.</li>
    </ol>

    <h2>قالب خطة سريعة لحدثك</h2>
    <div class="note" style="white-space:pre-line">الحدث:
المنصة الرسمية:
عدد التذاكر:        أقصى سعر أقبله:
الفئات المقبولة (١-٢-٣):
طريقة الدفع الجاهزة:
التنبيه مفعّل؟  ☐ بريد  ☐ إشعارات</div>

    <h2>أخطاء تضيّع عليك التذكرة</h2>
    <ul>
      <li>الاعتماد على تحديث الصفحة يدويًا بدل تنبيه آلي.</li>
      <li>تسجيل دخول متأخر أو بطاقة تحتاج رمز تحقق ما جهّزته.</li>
      <li>الشراء من حسابات غير رسمية. تأكد دايمًا إن الشراء من المصدر الرسمي.</li>
      <li>ترك التنبيه مفعّل على إيميل ما تفتحه.</li>
    </ul>

    <h2>كيف يساعدك SeatX</h2>
    <p>SeatX يراقب المصادر الرسمية على مدار الساعة، وإذا ظهرت مقاعد متاحة يوصلك تنبيه فوري ببريدك أو بإشعارات المتصفح. هو لا يبيع تذاكر، ولا يتجاوز الطوابير، ولا يضمن رجوع التذاكر: يبيع لك السرعة والأولوية في التنبيه فقط.</p>
    <ul>
      <li>تجربة مجانية 7 أيام.</li>
      <li>خطة الأولوية: 9 دولار شهريًا سعر المؤسسين لأول 1000 مشترك (بعدها 19 دولار).</li>
      <li>وصول مدى الحياة: 199 دولار دفعة واحدة لأول 100.</li>
      <li>الخطة السنوية: 90 دولار تُدفع مرة وحدة بالسنة.</li>
    </ul>

    <h2>مزايا SeatX بالتفصيل</h2>
    <ul>
      <li><b>تنبيه بإشعار وإيميل:</b> إذا فعّلت إشعارات المتصفح يوصلك التنبيه على الجوال وعلى الإيميل بنفس الوقت.</li>
      <li><b>ما عندي رابط:</b> اكتب اسم الحدث، نطابقه كل 10 دقايق مع الأحداث المراقبة، ونفعّل لك التنبيه ونبلّغك بإشعار وإيميل.</li>
      <li><b>أنا داخل الكيو:</b> ما نتجاوز الطابور، لكن نعرض لك مسارات رسمية ثانية لنفس الحدث ونبلّغك إذا ظهر مسار جديد.</li>
      <li><b>درجة المقاعد وسقف السعر:</b> نذكّرك بها في التنبيه.</li>
      <li><b>أكثر من فعالية وأولوية فحص:</b> للتجربة وPro ومدى الحياة. المجاني فعالية وحدة بفحص أبطأ.</li>
      <li><b>دعواتي:</b> صاحبين = أسبوع Pro، وكل صاحب زيادة 3 أيام.</li>
      <li><b>إدارة حسابي:</b> تنزّل بياناتك، تلغي اشتراكك، أو تحذف حسابك من رابط يوصلك على إيميلك (وننبّهك بإشعار).</li>
      <li><b>الدفع:</b> بطاقة عبر Stripe، واسترداد كامل خلال 7 أيام للاشتراك الشهري والسنوي.</li>
    </ul>
    <p><a class="btn" href="/">ابدأ مجانًا — فعّل التنبيه</a> <a class="btn ghost" href="/events">شوف الأحداث المُراقبة</a></p>

    <h2>أسئلة شائعة</h2>
    <div class="faqb">${faq}</div>
    <style>
      h1{font-size:26px;line-height:1.5;margin:6px 0 14px;color:#fff}
      p,li{font-size:15.5px;line-height:1.95;color:#d6dbe4}
      h2{font-size:19px;margin:30px 0 8px;color:#fff}
      ol,ul{padding-inline-start:22px}
      .btn{margin:4px 0 4px 8px}
      .faqb details{background:var(--surf);border:1px solid var(--border);border-radius:12px;padding:0 16px;margin:8px 0}
      .faqb summary{cursor:pointer;padding:13px 0;font-weight:700;color:#fff}
      .faqb p{margin:0 0 13px}
    </style>`;
  res.type('html').send(pageShell(title, inner, { indexable: true, canonical: url, description: desc, jsonld: ld }));
});

app.get('/events', async (_req: Request, res: Response) => {
  let rows: any[] = [];
  try { rows = (await pool.query(`SELECT id, title, status, watchers_count, event_date, location FROM events WHERE ${notDemoSql()} ORDER BY demand_score DESC, created_at DESC LIMIT 500`)).rows; } catch (_) { }
  const statusAr = (s: string) => s === 'available' ? '<span class="pill pro">متوفّرة</span>' : s === 'sold_out' ? '<span class="pill" style="color:#fb923c;border-color:rgba(251,146,60,.4)">نفدت</span>' : '<span class="pill">قيد المراقبة</span>';
  // Mix design: each event is a ticket; the stub opens the event page.
  const cards = rows.map(e => {
    const st = e.status === 'available' ? 'open' : e.status === 'maybe_available' ? 'maybe' : 'sold';
    const stAr = st === 'open' ? 'مقاعد متاحة الآن' : st === 'maybe' ? 'ممكن ترجع · غير مؤكّد' : 'نفدت · نراقب رجوعها';
    return `
    <a class="xt s-${st}" href="/event/${e.id}">
      <div class="xt-m">${xDateBox(e.event_date)}<div class="xt-b"><div class="xt-s"><i></i>${stAr}</div><div class="xt-t">${escapeHtml(arTitle(e.title || ''))}</div>${e.location ? `<div class="xt-w">${escapeHtml(e.location)}</div>` : ''}</div></div>
      <div class="xt-p"></div>
      <div class="xt-stub">فعّل التنبيه ←</div>
    </a>`;
  }).join('') || '<p class="mut">لا توجد أحداث مُراقبة حاليًا — أضف حدثك من الصفحة الرئيسية.</p>';
  const itemList = JSON.stringify({
    '@context': 'https://schema.org', '@type': 'ItemList',
    itemListElement: rows.slice(0, 100).map((e, i) => ({ '@type': 'ListItem', position: i + 1, url: `${SITE_URL}/event/${e.id}`, name: e.title })),
  });
  const inner = `
    <div class="brand">SEAT<span class="x">X</span><span style="color:var(--txt2);font-weight:600;font-size:14px">· الأحداث المُراقبة</span></div>
    <h1 style="font-size:22px;margin:6px 0 8px">تذاكر الأحداث في السعودية — تنبيه لحظة رجوع المقاعد</h1>
    <p class="sub">SeatX يراقب هذي الأحداث على المصادر الرسمية وينبّهك لحظة ترجع المقاعد إذا نفدت. اختر حدثك وفعّل التنبيه.</p>
    <div class="evlist">${cards}</div>
    <div class="linkbox" style="margin-top:18px"><a class="btn" href="/">أضف حدثك + فعّل التنبيه</a></div>
    <style>
      .evlist{display:flex;flex-direction:column;gap:10px;margin-top:8px}
      .xt{position:relative;display:block;background:var(--surf);border:1px solid rgba(255,255,255,.12);border-radius:12px;overflow:hidden;text-decoration:none;--c:#ef4444}
      .xt.s-open{--c:#a3e635}.xt.s-maybe{--c:#eab308}
      .xt::before{content:"";position:absolute;inset-block:0;inset-inline-start:0;width:3px;background:var(--c)}
      .xt:hover{border-color:rgba(163,230,53,.45)}
      .xt-m{display:grid;grid-template-columns:54px 1fr;gap:12px;padding:12px 14px;padding-inline-start:16px;align-items:start}
      .x-date{text-align:center;border:1px solid rgba(255,255,255,.12);border-radius:8px;padding:5px 0 4px;color:var(--txt)}
      .x-date b{display:block;font-family:'IBM Plex Mono',monospace;font-size:20px;font-weight:600;line-height:1.1}
      .x-date span{display:block;font-size:11px;color:var(--txt2)}
      .x-date em{display:block;font-style:normal;font-family:'IBM Plex Mono',monospace;font-size:10.5px;color:var(--txt2);border-top:1px solid rgba(255,255,255,.07);margin-top:3px;padding-top:2px}
      .x-date-i{display:grid;place-items:center;height:48px}
      .xt-b{min-width:0}
      .xt-s{display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:700;color:var(--c)}
      .xt-s i{width:7px;height:7px;border-radius:50%;background:var(--c)}
      .xt-t{font-weight:700;font-size:17px;color:var(--txt);line-height:1.35}
      .xt-w{color:var(--txt2);font-size:13px}
      .xt-p{border-top:2px dashed rgba(255,255,255,.12);margin:0 14px}
      .xt-stub{padding:10px 14px 12px;color:#a3e635;font-weight:700;font-size:14.5px}
      h1{color:var(--txt);line-height:1.5}
    </style>`;
  res.type('html').send(pageShell('تذاكر الأحداث في السعودية — SeatX', inner, {
    indexable: true, canonical: SITE_URL + '/events',
    description: 'قائمة الأحداث والمباريات والحفلات المُراقبة في السعودية. فعّل تنبيه SeatX واعرف لحظة رجوع المقاعد إذا نفدت التذاكر.',
    jsonld: itemList,
  }));
});

app.post('/api/events', async (req: Request, res: Response) => {
  try {
    if (!rateLimit('ev:' + getIP(req), 5, 60_000)) {
      return res.status(429).json({ error: 'rate_limit', message: 'Too many requests' });
    }
    const { title, eventUrl } = req.body || {};
    if (!isValidTitle(title)) {
      return res.status(400).json({ error: 'invalid_title', message: 'Title must be 1-200 characters' });
    }
    // Normalize first — prepend https:// when missing so a pasted
    // "webook.com/..." is accepted instead of falsely rejected.
    // No fake activity: a "demo" event must never become a real row (old cached clients
    // still POST "... — Demo"). Real events only.
    if (isDemoTitle(title)) {
      return res.status(400).json({ error: 'demo_not_supported', message: 'Paste a real event link' });
    }
    const normUrl = normalizeUrl(eventUrl);
    if (!normUrl) {
      return res.status(400).json({ error: 'invalid_url', message: 'أدخل رابطًا صحيحًا للحدث' });
    }
    // Domain allowlist — only accept events from known ticket vendors.
    // Anything else is rejected here (kills fake-event spam + outbound SSRF).
    if (!isAllowedTicketDomain(normUrl)) {
      let blockedHost = '';
      try { blockedHost = new URL(normUrl).hostname; } catch { }
      console.warn('[abuse] /api/events disallowed domain:', getIP(req), blockedHost);
      return res.status(400).json({
        error: 'unsupported_domain',
        message: 'هذا المصدر غير مدعوم. ندعم حاليًا: webook.com، ticketmaster.sa/com، platinumlist.net، إلخ.',
      });
    }
    const r = await pool.query(
      'INSERT INTO events (title, event_url) VALUES ($1, $2) RETURNING *',
      [title.trim(), normUrl]
    );
    res.json(r.rows[0]);
  } catch (e: any) {
    res.status(500).json({ error: 'server_error', message: e.message });
  }
});

app.post('/api/subscribe', async (req: Request, res: Response) => {
  try {
    if (!rateLimit('sub:' + getIP(req), 20, 60_000)) {
      return res.status(429).json({ error: 'rate_limit', message: 'Too many requests' });
    }
    const { eventId, email } = req.body || {};
    const utm = typeof req.body?.utm === 'string' ? req.body.utm.slice(0, 120) : null;
    // Optional seat category + price cap. Absent = any / no cap (old clients).
    const prefsParsed = parseAlertPrefs(req.body?.seatCategory, req.body?.maxPrice);
    if (!prefsParsed.ok) {
      return res.status(400).json({ error: prefsParsed.error });
    }
    const prefs = prefsParsed.prefs;
    const idNum = parseInt(String(eventId), 10);
    if (!Number.isFinite(idNum) || idNum <= 0) {
      return res.status(400).json({ error: 'invalid_event_id' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'invalid_email', message: 'Enter a valid email' });
    }
    // Per-email rate limit (second tier — IP-only doesn't help if attacker has
    // proxies but is targeting one victim email).
    if (!rateLimit('sub-email:' + hashEmail(email), 5, 60_000)) {
      console.warn('[abuse] /api/subscribe per-email rate hit:', getIP(req), hashEmail(email));
      return res.status(429).json({ error: 'rate_limit', message: 'Too many requests for this email' });
    }

    // Already subscribed to this exact event? idempotent success.
    const existing = await pool.query(
      'SELECT id FROM subscriptions WHERE event_id=$1 AND email=$2',
      [idNum, email]
    );
    if ((existing.rowCount ?? 0) > 0) {
      // Re-submitting the form updates the category / cap of the same alert.
      if (prefs.seatCategory !== null || prefs.maxPrice !== null) {
        await pool.query('UPDATE subscriptions SET seat_category=$1, max_price=$2 WHERE id=$3',
          [prefs.seatCategory, prefs.maxPrice, existing.rows[0].id]);
      }
      return res.json({ success: true, alreadySubscribed: true });
    }

    // Free plan: 1 active event per email; trial/Pro/Lifetime watch many. pending/error do not count.
    const activeCount = await getActiveEventCount(email);
    const accRow = await pool.query('SELECT plan, pro_until FROM accounts WHERE email=$1', [email]).catch(() => ({ rows: [] as any[] }));
    const maxEvents = maxActiveEvents(isProActive(accRow.rows[0]));
    if (activeCount >= maxEvents) {
      return res.status(403).json({
        error: 'limit_reached',
        message: maxEvents === 1 ? 'Free plan: 1 active event. Upgrade for more.' : 'You are watching the maximum number of events.',
        upgrade: maxEvents === 1,
      });
    }

    const ins = await pool.query(
      `INSERT INTO subscriptions (event_id, email, monitoring_status, utm, seat_category, max_price)
       VALUES ($1, $2, 'active', $3, $4, $5)
       ON CONFLICT (event_id, email) DO NOTHING
       RETURNING id`,
      [idNum, email, utm, prefs.seatCategory, prefs.maxPrice]
    );
    const inserted = (ins.rowCount ?? 0) > 0;
    if (inserted) {
      await pool.query('UPDATE events SET watchers_count = watchers_count + 1 WHERE id = $1', [idNum]);
      try {
        const ev = await pool.query('SELECT title FROM events WHERE id=$1', [idNum]);
        if (ev.rows[0]) {
          await logActivity(idNum, 'watcher_added', `👥 ${ev.rows[0].title} — متابع جديد بدأ المتابعة`);
        }
      } catch (_) { }
      // Referral qualification: a real watch is the gate. Best-effort, never
      // blocks the subscribe response.
      qualifyReferralOnFirstWatch(email).catch(() => {});
    }
    res.json({ success: true, inserted });
  } catch (e: any) {
    res.status(500).json({ error: 'server_error', message: e.message });
  }
});

app.get('/api/my-alerts', async (req: Request, res: Response) => {
  try {
    if (!rateLimit('mya:' + getIP(req), 10, 60_000)) {
      return res.status(429).json({ error: 'rate_limit' });
    }
    const email = String(req.query.email || '');
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'invalid_email' });
    }
    // Per-email rate limit — slows watchlist enumeration if an attacker
    // discovers a target email (10 lookups / hour / email is plenty for
    // normal users who refresh the page).
    const eh = hashEmail(email);
    if (!rateLimit('mya-email:' + eh, 10, 3600_000)) {
      console.warn('[abuse] /api/my-alerts per-email rate hit:', getIP(req), eh);
      return res.status(429).json({ error: 'rate_limit', message: 'Too many lookups for this email' });
    }
    // Hashed access log — useful for spotting abuse patterns later without
    // leaking real emails to logs.
    console.log('[my-alerts] access:', getIP(req), eh);
    const r = await pool.query(
      `SELECT s.event_id, s.monitoring_status, s.created_at, s.seat_category, s.max_price, e.title, e.status, e.demand_band, e.event_url, e.event_date, e.location, e.source_name
       FROM subscriptions s
       JOIN events e ON e.id = s.event_id
       WHERE s.email = $1
       ORDER BY s.created_at DESC
       LIMIT 50`,
      [email]
    );
    res.json({ alerts: r.rows });
  } catch (e: any) {
    res.status(500).json({ error: 'server_error', message: e.message });
  }
});

// Stop tracking — used from the Watching tab's per-row إيقاف button.
// Deletes the subscription row + decrements watchers_count atomically.
app.post('/api/unsubscribe', async (req: Request, res: Response) => {
  try {
    if (!rateLimit('unsub:' + getIP(req), 20, 60_000)) {
      return res.status(429).json({ error: 'rate_limit', message: 'Too many requests' });
    }
    const { eventId, email } = req.body || {};
    const idNum = parseInt(String(eventId), 10);
    if (!Number.isFinite(idNum) || idNum <= 0) {
      return res.status(400).json({ error: 'invalid_event_id' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'invalid_email' });
    }
    // Per-email second-tier limit (mirrors /api/subscribe per security commit
    // 0e95473). Prevents subscribe↔unsubscribe spam cycles against a victim
    // email from rotating proxies.
    if (!rateLimit('unsub-email:' + hashEmail(email), 5, 60_000)) {
      console.warn('[abuse] /api/unsubscribe per-email rate hit:', getIP(req), hashEmail(email));
      return res.status(429).json({ error: 'rate_limit', message: 'Too many requests for this email' });
    }
    const del = await pool.query(
      'DELETE FROM subscriptions WHERE event_id=$1 AND email=$2 RETURNING id',
      [idNum, email]
    );
    const removed = (del.rowCount ?? 0) > 0;
    if (removed) {
      await pool.query(
        'UPDATE events SET watchers_count = GREATEST(watchers_count - 1, 0) WHERE id = $1',
        [idNum]
      );
    }
    res.json({ success: true, removed });
  } catch (e: any) {
    res.status(500).json({ error: 'server_error', message: e.message });
  }
});

// Queue Mode submission — user is stuck in someone else's waiting room and
// wants us to watch for a SECOND opportunity on the same event. We do NOT
// claim to jump the queue, buy on their behalf, or guarantee tickets — the
// customer-facing copy makes this explicit. We just log the request so we
// can surface a related opportunity if/when one appears.
// Entry mode 2 — user has an event in mind but NO link. They give us the
// event name + email; we find/monitor the official tickets and alert them.
// Honest framing: we don't promise instant results, we promise an alert.
app.post('/api/request-event', async (req: Request, res: Response) => {
  try {
    if (!rateLimit('req:' + getIP(req), 5, 60_000)) {
      return res.status(429).json({ error: 'rate_limit', message: 'Too many requests' });
    }
    const { email, eventName, city } = req.body || {};
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'invalid_email' });
    }
    if (!rateLimit('req-email:' + hashEmail(email), 5, 60_000)) {
      return res.status(429).json({ error: 'rate_limit', message: 'Too many requests for this email' });
    }
    if (typeof eventName !== 'string' || eventName.trim().length < 2 || eventName.length > 200) {
      return res.status(400).json({ error: 'invalid_event_name' });
    }
    const cityStr = (typeof city === 'string' && city.trim()) ? city.trim().slice(0, 60) : null;
    await pool.query(
      `INSERT INTO event_requests (email, event_name, city, status) VALUES ($1, $2, $3, 'pending')`,
      [email, eventName.trim(), cityStr]
    );
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ error: 'server_error', message: e.message });
  }
});

// ─── Accounts / selling spine ──────────────────────────────────────────────
// Trial length + founder caps are env-overridable so we can tune the sell
// without a redeploy.
const TRIAL_DAYS = parseInt(process.env.TRIAL_DAYS || '7', 10);
const FOUNDER_PRO_CAP = parseInt(process.env.FOUNDER_PRO_CAP || '1000', 10);   // $9/mo lock
const LIFETIME_CAP = parseInt(process.env.LIFETIME_CAP || '100', 10);          // $199 lifetime

function genReferralCode(): string {
  // Short, unambiguous (no 0/O/1/I). Prefixed for readability in share text.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 5; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return 'SX' + s;
}

// First real watch is the referral gate (logic lives in ./referral.ts so it can be unit-tested).
// 2 friends = 7 days Pro, +3 per extra friend, cap 60 days. Never throws (caller swallows).
async function qualifyReferralOnFirstWatch(email: string): Promise<void> {
  await qualifyReferral(pool as any, email);
}

function accountView(row: any): Record<string, unknown> {
  const now = Date.now();
  const proUntil = row.pro_until ? new Date(row.pro_until).getTime() : 0;
  const msLeft = Math.max(0, proUntil - now);
  const daysLeft = Math.ceil(msLeft / 86_400_000);
  const proActive = msLeft > 0 && (row.plan === 'trial' || row.plan === 'pro' || row.plan === 'lifetime');
  const base = process.env.PUBLIC_BASE_URL || 'https://seatx.space';
  const fn = row.founder_number || null;
  return {
    email: row.email,
    founder_number: fn,
    founder_pro_available: fn ? fn <= FOUNDER_PRO_CAP : true,   // eligible for $9 lock
    founder_lifetime_available: fn ? fn <= LIFETIME_CAP : true, // eligible for $199
    founder_cap: FOUNDER_PRO_CAP,
    lifetime_cap: LIFETIME_CAP,
    plan: row.plan,
    pro_active: proActive,
    pro_until: row.pro_until,
    days_left: proActive ? daysLeft : 0,
    referral_code: row.referral_code,
    referral_url: row.referral_code ? (base + '/?ref=u-' + row.referral_code) : null,
    partner_url: row.referral_code ? (base + '/partner?code=' + row.referral_code) : null,
    referral_days_earned: row.referral_days_earned || 0,
    referral_clicks: row.referral_clicks || 0,
  };
}

// PARTNER (affiliate) program economics. A partner earns a ONE-TIME commission
// (% of the subscription value) for each new PAYING subscriber they bring — paid
// once per subscriber, not recurring. Invite-only: only accounts flagged
// is_partner see the wallet. Distinct from the customer +1-day referral perk.
const PARTNER_RATE = parseFloat(process.env.PARTNER_RATE || '0.10');  // 10% one-time
const PLAN_PRICE_USD: Record<string, number> = { pro: 9, lifetime: 199 }; // founder-era $; refine when payments store the real charge

// Mask an email for a semi-public (shareable) page: keep first 2 chars + domain.
function maskEmail(e: string): string {
  const s = String(e || '');
  const at = s.indexOf('@');
  if (at < 1) return '***';
  const local = s.slice(0, at); const domain = s.slice(at);
  const head = local.slice(0, 2);
  return head + '***' + domain;
}

// Compute a partner's earnings wallet from their referral code:
//   clicks -> signups -> PAID subscribers (referred accounts on a paid plan),
//   with commission = PARTNER_RATE of each paid subscription value. Returns null
//   if the code isn't a real account. Earnings are $0 until payments go live —
//   the structure is what recruits partners; the numbers fill in later.
async function partnerWallet(code: string): Promise<any | null> {
  const acc = await pool.query('SELECT * FROM accounts WHERE referral_code=$1', [code]).catch(() => ({ rows: [] as any[] }));
  const owner = acc.rows[0];
  if (!owner) return null;
  const signupsQ = await pool.query('SELECT COUNT(*)::int c FROM referral_events WHERE referrer_code=$1', [code]).catch(() => ({ rows: [{ c: 0 }] }));
  const clicks = owner.referral_clicks || 0;
  const signups = signupsQ.rows[0]?.c || 0;
  // Everyone referred by this code, newest first — for the ledger table.
  const referred = (await pool.query(
    `SELECT email, plan, created_at FROM accounts WHERE referred_by=$1 ORDER BY id DESC LIMIT 30`, [code]
  ).catch(() => ({ rows: [] as any[] }))).rows;
  let paidSubs = 0;
  const ledger = referred.map((r: any) => {
    const paid = r.plan === 'pro' || r.plan === 'lifetime';
    if (paid) paidSubs++;
    const price = PLAN_PRICE_USD[r.plan] || 0;
    const commission = +(price * PARTNER_RATE).toFixed(2);   // one-time
    return { email: maskEmail(r.email), plan: r.plan, paid, commission };
  });
  // One-time commission per paying subscriber (not recurring).
  const totalEarned = +ledger.reduce((s: number, r: any) => s + (r.paid ? r.commission : 0), 0).toFixed(2);
  const convSignupPaid = signups > 0 ? Math.round((paidSubs / signups) * 100) : 0;
  return {
    code, email: owner.email, is_partner: !!owner.is_partner,
    clicks, signups, active_paid: paidSubs,
    total_earned: totalEarned,
    conv_signup_paid: convSignupPaid, rate_pct: Math.round(PARTNER_RATE * 100),
    ledger,
    referral_url: (process.env.PUBLIC_BASE_URL || 'https://seatx.space') + '/?ref=' + code,
  };
}

// Shared shell for the standalone SSR pages (partner + admin). Dark + lime, RTL,
// self-contained (no SPA assets). `inner` is trusted HTML built by the caller.
function pageShell(title: string, inner: string, opts: { indexable?: boolean; canonical?: string; description?: string; jsonld?: string } = {}): string {
  const robots = opts.indexable ? 'index,follow,max-image-preview:large' : 'noindex,nofollow';
  const desc = opts.description ? `<meta name="description" content="${escapeHtml(opts.description)}"/>` : '';
  const canon = opts.canonical ? `<link rel="canonical" href="${escapeHtml(opts.canonical)}"/>` : '';
  const jsonld = opts.jsonld ? `<script type="application/ld+json">${opts.jsonld}</script>` : '';
  return `<!doctype html><html lang="ar" dir="rtl"><head>
<meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="robots" content="${robots}"/>
${desc}${canon}
<title>${escapeHtml(title)}</title>
${opts.indexable ? `<meta property="og:type" content="website"/><meta property="og:site_name" content="SeatX"/><meta property="og:locale" content="ar_SA"/><meta property="og:title" content="${escapeHtml(title)}"/>${opts.description ? `<meta property="og:description" content="${escapeHtml(opts.description)}"/>` : ''}${opts.canonical ? `<meta property="og:url" content="${escapeHtml(opts.canonical)}"/>` : ''}<meta property="og:image" content="${OG_IMAGE}"/><meta name="twitter:card" content="summary_large_image"/><meta name="twitter:image" content="${OG_IMAGE}"/>` : ''}${jsonld}
<link href="https://fonts.googleapis.com/css2?family=Tajawal:wght@400;500;700;800&display=swap" rel="stylesheet"/>
<style>
:root{--bg:#0a0e14;--surf:#111722;--surf2:#0d1119;--border:#1e2836;--lime:#a3e635;--txt:#e6e9ef;--txt2:#9aa4b2;--mono:'SFMono-Regular',ui-monospace,Menlo,monospace;--orange:#fb923c}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--txt);font-family:'Tajawal',system-ui,sans-serif;line-height:1.6;-webkit-font-smoothing:antialiased}
a{color:var(--lime)}
.wrap{max-width:760px;margin:0 auto;padding:24px 18px 56px}
.brand{display:flex;align-items:center;gap:8px;font-weight:800;font-size:17px;letter-spacing:.5px;margin-bottom:22px}
.brand .x{background:var(--lime);color:#0a0e14;border-radius:6px;padding:0 6px}
.hcard{background:linear-gradient(180deg,var(--surf),var(--surf2));border:1px solid var(--border);border-radius:20px;padding:22px 20px;margin-bottom:14px}
.eyebrow{color:var(--txt2);font-size:13px;font-weight:600;margin-bottom:6px}
.big{font-size:48px;font-weight:800;line-height:1;color:var(--lime);font-family:var(--mono)}
.big small{font-size:16px;color:var(--txt2);font-weight:600;margin-inline-start:8px;font-family:'Tajawal'}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:14px 0}
.stat{background:var(--surf);border:1px solid var(--border);border-radius:14px;padding:14px 12px;text-align:center}
.stat .n{font-size:26px;font-weight:800;font-family:var(--mono);color:#fff}
.stat .l{font-size:12.5px;color:var(--txt2);margin-top:4px}
.funnel{display:flex;flex-direction:column;gap:8px;margin:12px 0}
.frow{display:flex;align-items:center;justify-content:space-between;background:var(--surf);border:1px solid var(--border);border-radius:12px;padding:12px 14px}
.frow .fl{font-size:14px;color:var(--txt)}
.frow .fn{font-size:20px;font-weight:800;font-family:var(--mono);color:var(--lime)}
.linkbox{display:flex;gap:8px;margin-top:10px}
.linkbox input{flex:1;background:var(--bg);border:1px solid var(--border);border-radius:11px;color:#fff;padding:12px;font-size:13px;direction:ltr;text-align:left;font-family:var(--mono)}
.btn{background:var(--lime);color:#0a0e14;border:none;border-radius:11px;padding:12px 18px;font-weight:800;font-size:14px;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;font-family:'Tajawal'}
.btn.ghost{background:transparent;color:var(--lime);border:1px solid var(--border)}
.note{background:rgba(163,230,53,.06);border:1px solid rgba(163,230,53,.22);border-radius:14px;padding:16px 18px;margin-top:14px;font-size:14px;color:#d6dbe4}
table{width:100%;border-collapse:collapse;font-size:13px;margin-top:8px}
th,td{text-align:right;padding:9px 8px;border-bottom:1px solid var(--border)}
th{color:var(--txt2);font-weight:600;font-size:12px}
td{color:var(--txt)}
.mut{color:var(--txt2)}
.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-family:var(--mono);border:1px solid var(--border)}
.pill.pro{color:var(--lime);border-color:rgba(163,230,53,.4)}
.pill.life{color:#c084fc;border-color:rgba(192,132,252,.4)}
h2{font-size:16px;margin:26px 0 6px}
.sub{color:var(--txt2);font-size:13.5px;margin-bottom:14px}
</style>${opts.indexable ? POSTHOG_TAG : ''}</head><body><div class="wrap">${inner}</div></body></html>`;
}

// The PARTNER (affiliate) earnings dashboard — a real wallet: how many signed
// up, how many became paying subscribers, and the commission earned. Doubles as
// the recruitment showcase (the program pitch lives at the bottom).
function renderPartnerPage(w: any | null, code: string): string {
  const brand = `<div class="brand">SEAT<span class="x">X</span><span style="color:var(--txt2);font-weight:600;font-size:14px">· محفظة الشريك</span></div>`;
  if (!w) {
    return pageShell('محفظة الشريك — SeatX', brand + `
      <div class="hcard">
        <div class="eyebrow">ما لقينا هذا الرابط</div>
        <p class="mut" style="margin:6px 0 0">الكود <b style="font-family:var(--mono);color:#fff">${escapeHtml(code || '—')}</b> غير موجود بعد. سجّل في SeatX أول، بيوصلك رابط شريك ولوحتك تشتغل تلقائيًا.</p>
        <div class="linkbox"><a class="btn" href="/">افتح SeatX</a></div>
      </div>`);
  }
  // Invite-only: the wallet is visible only to accounts the founder picked.
  if (!w.is_partner) {
    return pageShell('برنامج الشركاء — SeatX', brand + `
      <div class="hcard">
        <div class="eyebrow">برنامج شركاء SeatX 💚</div>
        <p style="margin:8px 0 0;font-size:14.5px;line-height:1.8">هذا البرنامج <b style="color:var(--lime)">بالدعوة فقط</b> — نختار عدد محدود من الشركاء الأوائل يبنون SeatX معنا. تكسب عمولة عن كل مشترك جديد تجيبه.</p>
        <p class="mut" style="margin:10px 0 0;font-size:13.5px">مهتم؟ راسلنا وإذا انضممت بتوصلك لوحتك الخاصة تتابع فيها إحالاتك وأرباحك لحظة بلحظة.</p>
        <div class="linkbox"><a class="btn" href="/">افتح SeatX</a></div>
      </div>`);
  }
  const money = (n: number) => '$' + Number(n || 0).toFixed(2);
  const ledgerRows = (w.ledger || []).map((r: any) => {
    const status = r.plan === 'pro' ? '<span class="pill pro">مشترك Pro</span>'
      : r.plan === 'lifetime' ? '<span class="pill life">Lifetime</span>'
      : '<span class="pill">سجّل فقط</span>';
    return `<tr><td class="mut">${escapeHtml(r.email)}</td><td>${status}</td><td style="font-family:var(--mono);color:${r.paid ? 'var(--lime)' : 'var(--txt2)'}">${r.paid ? money(r.commission) : '—'}</td></tr>`;
  }).join('') || `<tr><td colspan="3" class="mut" style="padding:16px 8px">لسه ما فيه أحد سجّل عن طريقك — شارك رابطك تحت وابدأ رحلتك.</td></tr>`;

  const inner = brand + `
    <div class="hcard">
      <div class="eyebrow">محفظتك — أرباحك من برنامج الشركاء</div>
      <div class="big">${money(w.total_earned)}<small>إجمالي</small></div>
      <p class="mut" style="margin:10px 0 0;font-size:13.5px">تكسب <b style="color:var(--lime)">${w.rate_pct}% عمولة لمرة واحدة</b> عن كل مشترك جديد يجي عن طريقك. 💚</p>
    </div>
    <div class="grid">
      <div class="stat"><div class="n">${w.active_paid}</div><div class="l">مشتركين دافعين</div></div>
      <div class="stat"><div class="n">${w.signups}</div><div class="l">سجّلوا عن طريقك</div></div>
      <div class="stat"><div class="n">${w.conv_signup_paid}%</div><div class="l">تحويل تسجيل → اشتراك</div></div>
    </div>

    <h2>رحلة كل شخص دعوته</h2>
    <div class="funnel">
      <div class="frow"><span class="fl">👆 ضغطوا الرابط</span><span class="fn">${w.clicks}</span></div>
      <div class="frow"><span class="fl">✍️ سجّلوا في SeatX</span><span class="fn">${w.signups}</span></div>
      <div class="frow"><span class="fl">💳 اشتركوا فعليًا (دافعين)</span><span class="fn">${w.active_paid}</span></div>
    </div>

    <h2>كشف الإحالات</h2>
    <table><thead><tr><th>العميل</th><th>الحالة</th><th>عمولتك</th></tr></thead><tbody>${ledgerRows}</tbody></table>

    <h2>رابط الشريك</h2>
    <div class="linkbox">
      <input id="refurl" readonly value="${escapeHtml(w.referral_url)}"/>
      <button class="btn" id="copybtn">نسخ</button>
    </div>
    <div class="linkbox">
      <a class="btn ghost" style="flex:1" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent('جرّب SeatX — ما تفوّت تذكرة إذا رجعت 🎟️ ' + w.referral_url)}">مشاركة على واتساب</a>
    </div>

    <div class="note">
      <b>برنامج شركاء SeatX 🚀</b><br>
      إذا أحد اشترك عن طريق رابطك، تاخذ <b style="color:var(--lime)">${w.rate_pct}% من قيمة اشتراكه — عمولة ترحيب لمرة واحدة عن كل مشترك جديد</b>. مو مطلوب منك تكون مندوب مبيعات، ولا تضغط على أحد. إذا المنتج عجبك شاركه بطريقتك، والباقي علينا.<br><br>
      إحنا ما ندوّر مسوّقين — ندوّر <b>أوائل الشركاء</b> اللي يبنون SeatX معنا من البداية. برنامج بالدعوة، وإنت منهم. 💚
    </div>
    <script>
      (function(){
        var b=document.getElementById('copybtn'), i=document.getElementById('refurl');
        if(b&&i) b.addEventListener('click', function(){
          try{ navigator.clipboard.writeText(i.value); }catch(e){ i.select(); try{document.execCommand('copy');}catch(_){}}
          b.textContent='تم ✅'; setTimeout(function(){ b.textContent='نسخ'; }, 1500);
        });
      })();
    </script>`;
  return pageShell('محفظة الشريك — SeatX', inner);
}

// The admin ops dashboard body — read-only sensitive view. All links keep the
// key in the query so navigation stays authenticated within the page.
async function renderAdminPage(token: string): Promise<string> {
  const k = encodeURIComponent(token);
  const one = async (sql: string, params: any[] = []) => {
    try { const r = await pool.query(sql, params); return r.rows; } catch { return []; }
  };
  const usersC = (await one('SELECT COUNT(*)::int c FROM accounts'))[0]?.c || 0;
  const foundersC = (await one('SELECT COUNT(*)::int c FROM accounts WHERE founder_number IS NOT NULL AND founder_number<=$1', [FOUNDER_PRO_CAP]))[0]?.c || 0;
  const lifeC = (await one(`SELECT COUNT(*)::int c FROM accounts WHERE plan='lifetime'`))[0]?.c || 0;
  const activeWatch = (await one(`SELECT COUNT(*)::int c FROM subscriptions WHERE monitoring_status='active'`))[0]?.c || 0;
  const eventsC = (await one(`SELECT COUNT(*)::int c FROM events WHERE ${notDemoSql()}`))[0]?.c || 0;
  const refSignups = (await one('SELECT COUNT(*)::int c FROM referral_events'))[0]?.c || 0;
  const refQual = (await one(`SELECT COUNT(*)::int c FROM referral_events WHERE status IN ('qualified','rewarded')`))[0]?.c || 0;
  const daysAwarded = (await one('SELECT COALESCE(SUM(referral_days_earned),0)::int c FROM accounts'))[0]?.c || 0;
  const signups = await one('SELECT email, founder_number, plan, pro_until, referral_code, referral_clicks, referral_days_earned, is_partner, created_at FROM accounts ORDER BY id DESC LIMIT 25');
  const partnersC = (await one('SELECT COUNT(*)::int c FROM accounts WHERE is_partner=true'))[0]?.c || 0;
  const events = await one(`SELECT id, title, status, watchers_count, created_at FROM events WHERE ${notDemoSql()} ORDER BY id DESC LIMIT 12`);

  const now = Date.now();
  const stat = (n: any, l: string) => `<div class="stat"><div class="n">${n}</div><div class="l">${l}</div></div>`;
  const grid = `<div class="grid" style="grid-template-columns:repeat(3,1fr)">
    ${stat(usersC, 'مستخدمين')}
    ${stat(foundersC + ' / ' + FOUNDER_PRO_CAP, 'مؤسسون (٩$)')}
    ${stat(lifeC + ' / ' + LIFETIME_CAP, 'Lifetime (١٩٩$)')}
    ${stat(activeWatch, 'متابعات نشطة')}
    ${stat(eventsC, 'أحداث')}
    ${stat(daysAwarded, 'أيام مُنِحت (إحالات)')}
  </div>`;

  const signupRows = signups.map((s: any) => {
    const du = s.pro_until ? Math.max(0, Math.ceil((new Date(s.pro_until).getTime() - now) / 86_400_000)) : 0;
    const isPaid = s.plan === 'pro' || s.plan === 'lifetime';
    const planPill = (s.plan === 'lifetime' ? '<span class="pill life">lifetime</span>'
      : s.plan === 'pro' ? '<span class="pill pro">pro</span>'
      : '<span class="pill">' + escapeHtml(s.plan || '—') + '</span>')
      + '<div style="margin-top:5px;display:flex;gap:4px;flex-wrap:wrap">'
      + (isPaid
          ? `<button class="pbtn plan" data-email="${escapeHtml(s.email)}" data-plan="free">↩ مجاني</button>`
          : `<button class="pbtn plan" data-email="${escapeHtml(s.email)}" data-plan="pro">علّم Pro</button><button class="pbtn plan" data-email="${escapeHtml(s.email)}" data-plan="lifetime">Lifetime</button>`)
      + '</div>';
    const partnerLink = (s.referral_code && s.is_partner) ? `<a href="/partner?code=${encodeURIComponent(s.referral_code)}" target="_blank">محفظة ←</a>` : '<span class="mut">—</span>';
    const toggle = s.is_partner
      ? `<button class="pbtn on" data-email="${escapeHtml(s.email)}" data-to="0">شريك ✓</button>`
      : `<button class="pbtn" data-email="${escapeHtml(s.email)}" data-to="1">اجعله شريك</button>`;
    return `<tr>
      <td>#${s.founder_number ?? '—'}</td>
      <td class="mut">${escapeHtml(s.email)}</td>
      <td>${planPill}</td>
      <td>${du}ي</td>
      <td class="mut" style="font-family:var(--mono)">${escapeHtml(s.referral_code || '—')}</td>
      <td>${s.referral_clicks || 0}👆 · ${s.referral_days_earned || 0}⚡</td>
      <td>${toggle}</td>
      <td>${partnerLink}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="8" class="mut">لا يوجد مستخدمون بعد.</td></tr>';

  const eventRows = events.map((e: any) => `<tr>
      <td>${e.id}</td><td>${escapeHtml((e.title || '').slice(0, 46))}</td>
      <td class="mut">${escapeHtml(e.status || '—')}</td><td>${e.watchers_count || 0}👥</td>
    </tr>`).join('') || '<tr><td colspan="4" class="mut">لا أحداث.</td></tr>';

  const inner = `<div class="brand">SEAT<span class="x">X</span><span style="color:var(--txt2);font-weight:600;font-size:14px">· الأدمن</span></div>
    <p class="sub">لوحة تشغيل. الأرقام لحظية من قاعدة البيانات. تقدر تختار الشركاء من الجدول تحت.</p>
    ${grid}
    <h2>الإحالات + الشركاء</h2>
    <div class="grid" style="grid-template-columns:repeat(3,1fr)">
      ${stat(refSignups, 'تسجيلات عبر روابط')}
      ${stat(refQual, 'مؤهّلة (فعّلت متابعة)')}
      ${stat(partnersC, 'شركاء مُختارين')}
    </div>
    <h2>آخر التسجيلات — اختر شركاءك</h2>
    <table><thead><tr><th>#</th><th>الإيميل</th><th>الخطة</th><th>باقي</th><th>الكود</th><th>الإحالات</th><th>شريك؟</th><th>المحفظة</th></tr></thead>
    <tbody>${signupRows}</tbody></table>
    <h2>آخر الأحداث</h2>
    <table><thead><tr><th>id</th><th>العنوان</th><th>الحالة</th><th>متابعون</th></tr></thead>
    <tbody>${eventRows}</tbody></table>
    <style>
      .pbtn{background:transparent;border:1px solid var(--border);color:var(--txt2);border-radius:9px;padding:6px 10px;font-size:12px;font-family:'Tajawal';cursor:pointer;white-space:nowrap}
      .pbtn:hover{border-color:var(--lime);color:var(--lime)}
      .pbtn.on{background:rgba(163,230,53,.12);border-color:rgba(163,230,53,.45);color:var(--lime);font-weight:700}
    </style>
    <script>
      (function(){
        var key = new URLSearchParams(location.search).get('key') || '';
        function post(url, body, b){
          b.disabled = true; var old = b.textContent; b.textContent = '...';
          fetch(url + '?key=' + encodeURIComponent(key), {
            method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body)
          }).then(function(r){ return r.json(); }).then(function(){ location.reload(); })
            .catch(function(){ b.disabled = false; b.textContent = old + ' — أعد'; });
        }
        document.querySelectorAll('.pbtn.plan').forEach(function(b){
          b.addEventListener('click', function(){ post('/admin/plan', { email: b.getAttribute('data-email'), plan: b.getAttribute('data-plan') }, b); });
        });
        document.querySelectorAll('.pbtn:not(.plan)').forEach(function(b){
          b.addEventListener('click', function(){ post('/admin/partner', { email: b.getAttribute('data-email'), is_partner: b.getAttribute('data-to') === '1' }, b); });
        });
      })();
    </script>`;
  return pageShell('SeatX Admin', inner);
}

// Create (or fetch) the account for an email. Idempotent: returns the same
// account on repeat calls. First creation assigns the next founder number,
// starts the 7-day trial, mints a referral code, and — if a valid ?ref came
// in — records a pending referral (qualifies later on first watch).
app.post('/api/account', async (req: Request, res: Response) => {
  try {
    if (!rateLimit('acct:' + getIP(req), 10, 60_000)) {
      return res.status(429).json({ error: 'rate_limit' });
    }
    const { email, guest_id, ref } = req.body || {};
    if (!isValidEmail(email)) return res.status(400).json({ error: 'invalid_email' });
    const guest = typeof guest_id === 'string' ? guest_id.slice(0, 40) : null;
    const refCode = parseRefCode(ref);

    // Already exists? return it (idempotent).
    const existing = await pool.query('SELECT * FROM accounts WHERE email=$1', [email]);
    if (existing.rows[0]) {
      return res.json({ success: true, account: accountView(existing.rows[0]), isNew: false });
    }

    // Assign the next founder number.
    const cnt = await pool.query('SELECT COALESCE(MAX(founder_number),0) AS m FROM accounts');
    const founderNumber = (cnt.rows[0]?.m || 0) + 1;

    // Mint a referral code, retry once on the (unlikely) collision.
    let code = genReferralCode();
    const proUntilSql = `NOW() + ($3 || ' days')::interval`;
    let ins;
    try {
      ins = await pool.query(
        `INSERT INTO accounts (email, guest_id, founder_number, plan, pro_until, referral_code, referred_by)
         VALUES ($1,$2,$4,'trial', ${proUntilSql}, $5, $6) RETURNING *`,
        [email, guest, String(TRIAL_DAYS), founderNumber, code, refCode]
      );
    } catch (_) {
      code = genReferralCode();
      ins = await pool.query(
        `INSERT INTO accounts (email, guest_id, founder_number, plan, pro_until, referral_code, referred_by)
         VALUES ($1,$2,$4,'trial', ${proUntilSql}, $5, $6) RETURNING *`,
        [email, guest, String(TRIAL_DAYS), founderNumber, code, refCode]
      );
    }

    // Same-IP guard input: salted hash of the signup IP (raw IP is never stored).
    await pool.query('UPDATE accounts SET signup_ip_hash=$2 WHERE email=$1',
      [email, createHash('sha256').update('seatx-ref:' + getIP(req)).digest('hex').slice(0, 24)]).catch(() => {});

    // Record the pending referral (rewards on first watch, not now).
    if (refCode && refCode !== code) {
      await pool.query(
        `INSERT INTO referral_events (referrer_code, referred_email, status)
         VALUES ($1,$2,'pending') ON CONFLICT (referrer_code, referred_email) DO NOTHING`,
        [refCode, email]
      ).catch(() => {});
    }

    sendWelcomeOnce(email);
    res.json({ success: true, account: accountView(ins.rows[0]), isNew: true });
  } catch (e: any) {
    res.status(500).json({ error: 'server_error', message: e.message });
  }
});

app.get('/api/account', async (req: Request, res: Response) => {
  try {
    if (!rateLimit('acctg:' + getIP(req), 30, 60_000)) {
      return res.status(429).json({ error: 'rate_limit' });
    }
    const email = String(req.query.email || '');
    if (!isValidEmail(email)) return res.status(400).json({ error: 'invalid_email' });
    const r = await pool.query('SELECT * FROM accounts WHERE email=$1', [email]);
    if (!r.rows[0]) return res.status(404).json({ error: 'not_found' });
    // Referral tally: progress, masked friends (first-qualified first) and days earned.
    let qualified = 0; let waiting = 0; const friends: Array<{ name: string; days: number }> = [];
    try {
      const q = await pool.query(
        `SELECT e.status, e.referred_email FROM referral_events e
          WHERE e.referrer_code=$1 AND e.status IN ('pending','rewarded') ORDER BY e.id ASC LIMIT 200`,
        [r.rows[0].referral_code]
      );
      for (const row of q.rows) {
        if (row.status === 'rewarded') { qualified++; friends.push({ name: maskEmail(row.referred_email), days: referralFriendDays(qualified) }); }
        else waiting++;
      }
    } catch (_) { }
    const url = r.rows[0].referral_code ? ((process.env.PUBLIC_BASE_URL || 'https://seatx.space') + '/?ref=u-' + r.rows[0].referral_code) : null;
    res.json({ success: true, account: {
      ...accountView(r.rows[0]), referrals_qualified: qualified, referrals_waiting: waiting,
      referral_days_earned: referralTotalDays(qualified),
      referral_progress: referralProgressLine(qualified), referral_friends: friends,
      referral_share_text: url ? referralShareText(url) : null,
    } });
    return;
    res.json({ success: true, account: { ...accountView(r.rows[0]), referrals_qualified: qualified } });
  } catch (e: any) {
    res.status(500).json({ error: 'server_error', message: e.message });
  }
});

// Public launch counters — feeds the live founder-scarcity badge on the pricing
// card. Only aggregate counts, no PII. Cheap; polled at most once per page load.
app.get('/api/stats', async (_req: Request, res: Response) => {
  try {
    const foundersQ = await pool.query('SELECT COUNT(*)::int c FROM accounts WHERE founder_number IS NOT NULL AND founder_number <= $1', [FOUNDER_PRO_CAP]).catch(() => ({ rows: [{ c: 0 }] }));
    const lifeQ = await pool.query(`SELECT COUNT(*)::int c FROM accounts WHERE plan='lifetime'`).catch(() => ({ rows: [{ c: 0 }] }));
    const usersQ = await pool.query('SELECT COUNT(*)::int c FROM accounts').catch(() => ({ rows: [{ c: 0 }] }));
    const foundersJoined = foundersQ.rows[0]?.c || 0;
    const lifetimeJoined = lifeQ.rows[0]?.c || 0;
    res.set('Cache-Control', 'public, max-age=30');
    res.json({
      founders_joined: foundersJoined,
      founder_cap: FOUNDER_PRO_CAP,
      founder_remaining: Math.max(0, FOUNDER_PRO_CAP - foundersJoined),
      lifetime_joined: lifetimeJoined,
      lifetime_cap: LIFETIME_CAP,
      lifetime_remaining: Math.max(0, LIFETIME_CAP - lifetimeJoined),
      total_users: usersQ.rows[0]?.c || 0,
    });
  } catch (e: any) {
    res.status(500).json({ error: 'server_error' });
  }
});

// Ambassador funnel — top of funnel. Fired as a beacon when someone lands with
// ?ref=CODE. Increments that code owner's click counter. Rate-limited per IP so
// a single visitor refreshing can't inflate it much; best-effort.
app.post('/api/ref-hit', async (req: Request, res: Response) => {
  try {
    const { code } = req.body || {};
    if (!parseRefCode(code)) {
      return res.status(400).json({ error: 'invalid_code' });
    }
    // One counted hit per (IP, code) per 10 min — dampens refresh inflation.
    if (!rateLimit('refhit:' + getIP(req) + ':' + code, 1, 600_000)) {
      return res.json({ success: true, counted: false });
    }
    await pool.query('UPDATE accounts SET referral_clicks = COALESCE(referral_clicks,0) + 1 WHERE referral_code=$1', [code]).catch(() => {});
    res.json({ success: true, counted: true });
  } catch (e: any) {
    res.status(500).json({ error: 'server_error' });
  }
});

// Ambassador dashboard — SSR so a partner can open a shareable link and see real
// numbers instantly, no JS required. Keyed by ?code= (their public invite code)
// or ?email=. Shows the funnel + days earned + invite link + share.
app.get('/partner', async (req: Request, res: Response) => {
  try {
    let code = String(req.query.code || '').toUpperCase();
    const email = String(req.query.email || '');
    if (!/^SX[A-Z2-9]{5}$/.test(code) && isValidEmail(email)) {
      const r = await pool.query('SELECT referral_code FROM accounts WHERE email=$1', [email]).catch(() => ({ rows: [] as any[] }));
      code = r.rows[0]?.referral_code || '';
    }
    const f = /^SX[A-Z2-9]{5}$/.test(code) ? await partnerWallet(code) : null;
    res.set('X-Robots-Tag', 'noindex, nofollow');
    res.type('html').send(renderPartnerPage(f, code));
  } catch (e: any) {
    res.status(500).type('html').send('<p>خطأ مؤقت. حاول لاحقًا.</p>');
  }
});

// Admin dashboard — sensitive read-only ops view. Gated by ADMIN_TOKEN env; if
// the token is unset or wrong, returns 404 (never hint the page exists). noindex.
app.get('/admin', async (req: Request, res: Response) => {
  const token = process.env.ADMIN_TOKEN || '';
  const given = String(req.query.key || req.get('x-admin-token') || '');
  // Constant-ish comparison; 404 (not 401) so the route is indistinguishable
  // from a non-existent one to anyone without the token.
  if (!token || given.length !== token.length || !timingSafeEqualStr(given, token)) {
    return res.status(404).type('html').send('<h1>404</h1>');
  }
  try {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    res.set('Cache-Control', 'no-store');
    res.type('html').send(await renderAdminPage(token));
  } catch (e: any) {
    res.status(500).type('html').send('<p>admin error: ' + escapeHtml(e.message) + '</p>');
  }
});

// Founder picks partners: flip an account's is_partner flag. Same ADMIN_TOKEN
// gate as the admin page (404 without it). Only mutates one boolean.
app.post('/admin/partner', async (req: Request, res: Response) => {
  const token = process.env.ADMIN_TOKEN || '';
  const given = String(req.query.key || req.get('x-admin-token') || '');
  if (!token || given.length !== token.length || !timingSafeEqualStr(given, token)) {
    return res.status(404).json({ error: 'not_found' });
  }
  try {
    const { email, is_partner } = req.body || {};
    if (!isValidEmail(email)) return res.status(400).json({ error: 'invalid_email' });
    const flag = is_partner === true || is_partner === 'true' || is_partner === 1;
    const r = await pool.query('UPDATE accounts SET is_partner=$1 WHERE email=$2 RETURNING email, is_partner', [flag, email]);
    if (!r.rows[0]) return res.status(404).json({ error: 'no_such_account' });
    res.json({ success: true, email: r.rows[0].email, is_partner: r.rows[0].is_partner });
  } catch (e: any) {
    res.status(500).json({ error: 'server_error', message: e.message });
  }
});

// ADMIN-ONLY bookkeeping tool (ADMIN_TOKEN gated, 404 otherwise). Product rule: all
// payments go through Stripe only; money is NEVER collected outside Stripe and this
// route must never be presented to a customer as a way to pay. It only records a
// plan for an account whose payment was confirmed in Stripe. Setting plan to
// pro/lifetime is the exact signal the partner wallet reads to credit the 10%
// commission — so this closes the referral→paid→commission loop by hand. Also
// extends pro_until so the paid user actually gets access. Same ADMIN_TOKEN gate.
app.post('/admin/plan', async (req: Request, res: Response) => {
  const token = process.env.ADMIN_TOKEN || '';
  const given = String(req.query.key || req.get('x-admin-token') || '');
  if (!token || given.length !== token.length || !timingSafeEqualStr(given, token)) {
    return res.status(404).json({ error: 'not_found' });
  }
  try {
    const { email, plan } = req.body || {};
    if (!isValidEmail(email)) return res.status(400).json({ error: 'invalid_email' });
    if (!['pro', 'lifetime', 'free'].includes(String(plan))) return res.status(400).json({ error: 'invalid_plan' });
    // pro = a paid month of access; lifetime = effectively forever; free = revoke.
    const until = plan === 'lifetime' ? `NOW() + INTERVAL '100 years'`
      : plan === 'pro' ? `NOW() + INTERVAL '31 days'`
      : `NOW()`;
    const r = await pool.query(
      `UPDATE accounts SET plan=$1, pro_until=${until} WHERE email=$2 RETURNING email, plan`,
      [plan, email]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'no_such_account' });
    // Mark the referral as qualified/rewarded bookkeeping stays as-is; the
    // partner wallet derives commission from the paid plan directly.
    res.json({ success: true, email: r.rows[0].email, plan: r.rows[0].plan });
  } catch (e: any) {
    res.status(500).json({ error: 'server_error', message: e.message });
  }
});

app.post('/api/queue-watch', async (req: Request, res: Response) => {
  try {
    if (!rateLimit('qw:' + getIP(req), 5, 60_000)) {
      return res.status(429).json({ error: 'rate_limit', message: 'Too many requests' });
    }
    const { email, eventName, source, queuePosition, queueUrl } = req.body || {};
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'invalid_email' });
    }
    // Per-email second-tier limit (same pattern as subscribe/unsubscribe).
    if (!rateLimit('qw-email:' + hashEmail(email), 5, 60_000)) {
      console.warn('[abuse] /api/queue-watch per-email rate hit:', getIP(req), hashEmail(email));
      return res.status(429).json({ error: 'rate_limit', message: 'Too many requests for this email' });
    }
    if (typeof eventName !== 'string' || eventName.trim().length < 2 || eventName.length > 200) {
      return res.status(400).json({ error: 'invalid_event_name' });
    }
    const src = typeof source === 'string' ? source.trim().slice(0, 40) : null;
    const pos = typeof queuePosition === 'string' && queuePosition.trim() ? queuePosition.trim().slice(0, 40) : null;
    const qUrl = typeof queueUrl === 'string' && queueUrl.trim()
      ? (isValidUrl(queueUrl) ? queueUrl.trim() : null)
      : null;
    await pool.query(
      `INSERT INTO queue_watch (email, event_name, source, queue_position, queue_url)
       VALUES ($1, $2, $3, $4, $5)`,
      [email, eventName.trim(), src, pos, qUrl]
    );
    // Real answer, not a promise: other official paths we ALREADY watch for this event, with live status,
    // and the real return pattern once enough returns are logged (never an estimate).
    let alternatives: any[] = [];
    try { alternatives = await findAlternativesNow(eventName.trim(), qUrl); } catch (_) { }
    let insight: any = null;
    try { insight = await getReturnInsight(); } catch (_) { }
    res.json({ success: true, alternatives, returnInsight: insight });
  } catch (e: any) {
    res.status(500).json({ error: 'server_error', message: e.message });
  }
});

app.post('/api/waitlist', async (req: Request, res: Response) => {
  try {
    if (!rateLimit('wl:' + getIP(req), 5, 60_000)) {
      return res.status(429).json({ error: 'rate_limit' });
    }
    const { email, plan } = req.body || {};
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'invalid_email' });
    }
    const planStr = String(plan || '');
    if (!['entry', 'pro', 'pro_yearly', 'lifetime'].includes(planStr)) {
      return res.status(400).json({ error: 'invalid_plan' });
    }
    await pool.query(
      `INSERT INTO waitlist (email, plan) VALUES ($1, $2) ON CONFLICT (email, plan) DO NOTHING`,
      [email, planStr]
    );
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ error: 'server_error', message: e.message });
  }
});

// «متى ترجع التذاكر عادة» — real logged returns only; ready=false until
// RETURNS_MIN_EVENTS distinct events have a return. Never an estimate.
app.get('/api/return-insight', async (req: Request, res: Response) => {
  if (!rateLimit('ri:' + getIP(req), 30, 60_000)) return res.status(429).json({ error: 'rate_limit' });
  res.json(await getReturnInsight());
});

app.get('/api/feed', async (req: Request, res: Response) => {
  // Public + polled by every connected client every 8s. Rate limit per IP
  // (60/min = ~1/s, well above the 8s poll rate but blocks abuse bots).
  if (!rateLimit('feed:' + getIP(req), 60, 60_000)) {
    return res.status(429).json({ error: 'rate_limit' });
  }
  try {
    const feed = await getActivityFeed(20);
    res.json({ logs: feed });
  } catch (e: any) {
    res.status(500).json({ error: 'server_error', message: e.message });
  }
});

app.get('/api/events', async (_req: Request, res: Response) => {
  try {
    const r = await pool.query(`SELECT * FROM events WHERE ${notDemoSql()} ORDER BY demand_score DESC, created_at DESC`);
    res.json(r.rows);
  } catch (e: any) {
    res.status(500).json({ error: 'server_error', message: e.message });
  }
});

// =============================================================================
// PUSH NOTIFICATIONS — endpoints + service worker
// =============================================================================
app.get('/api/firebase-config', (_req: Request, res: Response) => {
  // Returns public Firebase config (apiKey is safe to expose — restrict by domain in Firebase console).
  // Returns empty object if not configured, so client gracefully skips push.
  const cfg = getPublicConfig();
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json(cfg);
});

app.post('/api/push-subscribe', async (req: Request, res: Response) => {
  try {
    if (!rateLimit('psub:' + getIP(req), 20, 60_000)) {
      return res.status(429).json({ error: 'rate_limit' });
    }
    const { email, token, userAgent } = req.body || {};
    if (!isValidEmail(email)) return res.status(400).json({ error: 'invalid_email' });
    if (typeof token !== 'string' || token.length < 20 || token.length > 4096) {
      return res.status(400).json({ error: 'invalid_token' });
    }
    const ua = typeof userAgent === 'string' ? userAgent.slice(0, 500) : null;
    await pool.query(
      `INSERT INTO push_subscriptions (email, token, user_agent)
       VALUES ($1, $2, $3)
       ON CONFLICT (token) DO UPDATE SET
         email = EXCLUDED.email,
         user_agent = COALESCE(EXCLUDED.user_agent, push_subscriptions.user_agent),
         last_used_at = NOW()`,
      [email, token, ua]
    );
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ error: 'server_error', message: e.message });
  }
});

app.post('/api/push-unsubscribe', async (req: Request, res: Response) => {
  try {
    if (!rateLimit('punsub:' + getIP(req), 20, 60_000)) {
      return res.status(429).json({ error: 'rate_limit' });
    }
    const { token } = req.body || {};
    if (typeof token !== 'string' || token.length < 20) {
      return res.status(400).json({ error: 'invalid_token' });
    }
    await pool.query('DELETE FROM push_subscriptions WHERE token=$1', [token]);
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ error: 'server_error', message: e.message });
  }
});

app.get('/firebase-messaging-sw.js', (_req: Request, res: Response) => {
  const cfg = getPublicConfig();
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.setHeader('Service-Worker-Allowed', '/');
  if (!cfg.apiKey) {
    // No config — serve a no-op SW so registration doesn't 404
    res.end(`// SeatX: Firebase not configured. Push disabled.\nself.addEventListener('install', () => self.skipWaiting());\nself.addEventListener('activate', () => self.clients.claim());\n`);
    return;
  }
  const sw = `importScripts('https://www.gstatic.com/firebasejs/10.7.1/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.7.1/firebase-messaging-compat.js');
firebase.initializeApp({
  apiKey: ${JSON.stringify(cfg.apiKey)},
  authDomain: ${JSON.stringify(cfg.authDomain)},
  projectId: ${JSON.stringify(cfg.projectId)},
  messagingSenderId: ${JSON.stringify(cfg.messagingSenderId)},
  appId: ${JSON.stringify(cfg.appId)}
});
const messaging = firebase.messaging();
messaging.onBackgroundMessage(function(payload) {
  var title = (payload.notification && payload.notification.title) || 'SeatX';
  var options = {
    body: (payload.notification && payload.notification.body) || '',
    icon: '/favicon.ico',
    badge: '/favicon.ico',
    data: payload.data || {},
    requireInteraction: true,
    tag: (payload.data && payload.data.eventId) ? 'seatx-' + payload.data.eventId : 'seatx'
  };
  return self.registration.showNotification(title, options);
});
self.addEventListener('notificationclick', function(event) {
  event.notification.close();
  var url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(self.clients.matchAll({ type: 'window' }).then(function(list) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].url === url && 'focus' in list[i]) return list[i].focus();
    }
    if (self.clients.openWindow) return self.clients.openWindow(url);
  }));
});
self.addEventListener('install', function() { self.skipWaiting(); });
self.addEventListener('activate', function(event) { event.waitUntil(self.clients.claim()); });
`;
  res.end(sw);
});

app.get('/event/:id', async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).send('Invalid event id');
    const r = await pool.query('SELECT * FROM events WHERE id=$1', [id]);
    if (!r.rows[0]) return res.status(404).send('Event not found');
    const lang: 'en' | 'ar' = req.query.lang === 'ar' ? 'ar' : 'en';
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(getEventHTML(r.rows[0], lang));
  } catch (_) {
    res.status(500).send('Error');
  }
});

// =============================================================================
// SERVER STARTUP
// =============================================================================
const PORT = parseInt(process.env.PORT || '3000', 10);
app.listen(PORT, async () => {
  console.log(`SeatX running on port ${PORT}`);
  // setupDB is best-effort. If Postgres is unreachable (e.g., local dev
  // without DATABASE_URL set), log and continue — the server still boots
  // and serves the UI. Routes that touch the DB already swallow query
  // failures and degrade to empty-state UI.
  try {
    await setupDB();
  } catch (e: any) {
    console.warn('[startup] setupDB skipped (Postgres unreachable):', e?.message || String(e));
    console.warn('[startup] UI will render with empty data; routes hitting the DB will return empty/error.');
  }
  // Monitor cycle is also DB-dependent — only start it if setupDB succeeded.
  // Otherwise we'd spam the console with reconnect errors every 15s.
  if (process.env.DATABASE_URL) {
    // Trial-end reminders (2 days before + last day), hourly, future-ending trials only.
    setTimeout(() => { runTrialReminders(); setInterval(() => { runTrialReminders(); }, 3600_000); }, 90_000);
    // «ما عندي رابط» requests + Queue Mode second-path alerts: matched against real events, every 10 minutes.
    setTimeout(() => { runRequestMatcherPass(); setInterval(() => { runRequestMatcherPass(); }, 600_000); }, 120_000);
    setTimeout(async () => {
      try { await runMonitorCycle(); } catch (e) { console.error('[monitor] cycle error:', e); }
      setInterval(() => { runMonitorCycle().catch(e => console.error('[monitor]', e)); }, 15000);
    }, 5000);
  } else {
    console.warn('[startup] DATABASE_URL not set — monitor cycle disabled for this run.');
  }
});
