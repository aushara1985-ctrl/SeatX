// Telegram auto-posting: one public channel per club + Riyadh Season.
// When the monitor detects a REAL ticket return, the bot posts it to every
// matching channel with the official event link. Nobody has to manage it.
//
// Config (Railway variables, set by Ali — never in code, never logged):
//   TELEGRAM_BOT_TOKEN            bot token from BotFather
//   TELEGRAM_CHANNEL_HILAL        e.g. @seatx_hilal  (or -100… numeric id)
//   TELEGRAM_CHANNEL_NASSR / _ITTIHAD / _AHLI / _QADSIAH / _RIYADH_SEASON
// Without the token every call is a silent no-op.

import { pool } from './db';

export type ChannelKey = 'hilal' | 'nassr' | 'ittihad' | 'ahli' | 'qadsiah' | 'riyadh_season';

const KEYWORDS: Record<ChannelKey, RegExp> = {
  hilal: /الهلال|\bhilal\b|al-?hilal/i,
  nassr: /النصر|\bnassr\b|al-?nassr/i,
  ittihad: /الاتحاد|الإتحاد|\bittihad\b|al-?ittihad/i,
  // "الأهلي" but not "الأهلي المصري" edge-cases are rare in KSA listings; keep simple.
  ahli: /الأهلي|الاهلي|\bahli\b|al-?ahli/i,
  qadsiah: /القادسية|qadsiah|qadisiyah|qadsia/i,
  riyadh_season: /موسم الرياض|riyadh ?season|riyadhseason/i,
};

export const CHANNEL_KEYS = Object.keys(KEYWORDS) as ChannelKey[];

/** Which channels an event belongs to (title + url). Pure. */
export function matchChannels(title: string, url: string): ChannelKey[] {
  const hay = `${title || ''} ${url || ''}`;
  return CHANNEL_KEYS.filter(k => KEYWORDS[k].test(hay));
}

/** Post text. Outcome language, no buy/queue-bypass promise. Pure. */
export function buildReturnPost(title: string, url: string): string {
  return [
    `🎟 رجعت تذاكر: ${title}`,
    '',
    `الحجز من المصدر الرسمي فقط: ${url}`,
    '',
    'SeatX ينبّهك أول ما ترجع المقاعد — ما نبيع ولا نحجز بدالك.',
    'تنبيه على إيميلك: https://www.seatx.space',
  ].join('\n');
}

function channelChat(k: ChannelKey): string | null {
  const v = process.env['TELEGRAM_CHANNEL_' + k.toUpperCase()];
  return v && v.trim() ? v.trim() : null;
}

export function telegramConfigured(): boolean {
  return !!(process.env.TELEGRAM_BOT_TOKEN && CHANNEL_KEYS.some(k => channelChat(k)));
}

// Rate gate: Telegram allows ~20 msgs/min into one channel and ~30/s overall.
// We stay far below: ≥1.5s between any two sends, ≤10 per channel per minute.
export class RateGate {
  private last = -Infinity;
  private perChannel = new Map<string, number[]>();
  constructor(private minGapMs = 1500, private perMin = 10) {}
  /** ms to wait before this channel may send now (0 = go), or -1 = drop. */
  check(channel: string, now = Date.now()): number {
    const hits = (this.perChannel.get(channel) || []).filter(t => now - t < 60_000);
    this.perChannel.set(channel, hits);
    if (hits.length >= this.perMin) return -1;
    return Math.max(0, this.last + this.minGapMs - now);
  }
  mark(channel: string, now = Date.now()): void {
    this.last = now;
    const hits = this.perChannel.get(channel) || [];
    hits.push(now);
    this.perChannel.set(channel, hits);
  }
}

const gate = new RateGate();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Post one detected return. `postKey` must be unique per return (we use the
 * ticket_returns row id) — the DB unique index guarantees no duplicate post
 * even across restarts or double-detections.
 */
export async function postReturnToTelegram(ev: { id: number; title: string; event_url: string }, postKey: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  const channels = matchChannels(ev.title, ev.event_url);
  for (const k of channels) {
    const chat = channelChat(k);
    if (!chat) continue;
    try {
      const claim = await pool.query(
        `INSERT INTO telegram_posts (channel, post_key, event_id) VALUES ($1, $2, $3)
         ON CONFLICT (channel, post_key) DO NOTHING RETURNING id`,
        [k, postKey, ev.id]
      );
      if ((claim.rowCount ?? 0) === 0) continue; // already posted
      const wait = gate.check(k);
      if (wait < 0) { console.warn('[telegram] per-channel cap hit, skipped', k); continue; }
      if (wait > 0) await sleep(wait);
      gate.mark(k);
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text: buildReturnPost(ev.title, ev.event_url) }),
      });
      if (!res.ok) {
        // Never log the token; the status + channel key is enough to debug.
        console.error('[telegram] post failed', k, res.status);
        await pool.query('DELETE FROM telegram_posts WHERE channel=$1 AND post_key=$2', [k, postKey]).catch(() => {});
      } else {
        console.log('[telegram] posted return', k, ev.id);
      }
    } catch (e: any) {
      console.error('[telegram] error', k, e?.message ? String(e.message).replace(token, '***') : 'unknown');
    }
  }
}
