// «متى ترجع التذاكر عادة» — built ONLY from real logged returns.
// Until at least MIN_EVENTS distinct events have a logged return we show
// nothing but the honest "still collecting" state. Never an estimate.

import { pool } from './db';

export const RETURNS_MIN_EVENTS = 5;

export async function recordReturn(eventId: number, fromStatus: string | null): Promise<number | null> {
  try {
    const r = await pool.query(
      'INSERT INTO ticket_returns (event_id, from_status) VALUES ($1, $2) RETURNING id',
      [eventId, fromStatus]
    );
    return r.rows[0]?.id ?? null;
  } catch (e: any) {
    console.error('[returns] log failed', e?.message || e);
    return null;
  }
}

export interface ReturnRow { event_id: number; detected_at: Date | string; event_date?: string | null }

export interface ReturnInsight {
  ready: boolean;
  eventsWithReturns: number;
  totalReturns: number;
  minEvents: number;
  // Only when ready: Riyadh-time hour window with the most returns.
  peakHourFrom?: number;
  peakHourTo?: number;
  peakShare?: number; // 0..1 share of returns inside the peak 3-hour window
}

/** Pure summary. Riyadh = UTC+3, no DST. */
export function summarizeReturns(rows: ReturnRow[], minEvents = RETURNS_MIN_EVENTS): ReturnInsight {
  const events = new Set(rows.map(r => r.event_id));
  const base: ReturnInsight = { ready: false, eventsWithReturns: events.size, totalReturns: rows.length, minEvents };
  if (events.size < minEvents || rows.length === 0) return base;
  const hours = new Array(24).fill(0);
  for (const r of rows) {
    const d = new Date(r.detected_at);
    if (isNaN(d.getTime())) continue;
    hours[(d.getUTCHours() + 3) % 24]++;
  }
  let best = 0, bestCount = -1;
  for (let h = 0; h < 24; h++) {
    const c = hours[h] + hours[(h + 1) % 24] + hours[(h + 2) % 24];
    if (c > bestCount) { bestCount = c; best = h; }
  }
  return { ...base, ready: true, peakHourFrom: best, peakHourTo: (best + 3) % 24, peakShare: rows.length ? bestCount / rows.length : 0 };
}

export async function getReturnInsight(): Promise<ReturnInsight> {
  try {
    const r = await pool.query('SELECT event_id, detected_at FROM ticket_returns ORDER BY detected_at DESC LIMIT 5000');
    return summarizeReturns(r.rows);
  } catch (_) {
    return { ready: false, eventsWithReturns: 0, totalReturns: 0, minEvents: RETURNS_MIN_EVENTS };
  }
}
