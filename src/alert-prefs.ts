// Alert preferences: seat category («درجة المقاعد») + price cap, stored on the
// subscription. Pure helpers so they can be unit-tested without a DB.
//
// Honesty rule: Webook and Ticketmaster SA do not expose seat categories or
// prices in the public HTML our monitor reads (Webook is a client-rendered
// app with a 403 API; Ticketmaster SA sits behind Queue-it). So today the
// preference is SAVED and REPEATED in the alert, and `matchesPrefs` only
// filters when a detection actually carries category/price data. A detection
// without that data never silently drops an alert.

export const SEAT_CATEGORIES = ['any', 'vip', 'premium', 'cat1', 'cat2', 'cat3', 'family'] as const;
export type SeatCategory = typeof SEAT_CATEGORIES[number];

export const SEAT_CATEGORY_LABEL_AR: Record<SeatCategory, string> = {
  any: 'أي فئة',
  vip: 'VIP',
  premium: 'بريميوم',
  cat1: 'الفئة الأولى',
  cat2: 'الفئة الثانية',
  cat3: 'الفئة الثالثة',
  family: 'العائلات',
};

export interface AlertPrefs {
  seatCategory: SeatCategory | null; // null = not set (old alerts) = any
  maxPrice: number | null;           // SAR, null = no cap
}

export type PrefsResult = { ok: true; prefs: AlertPrefs } | { ok: false; error: string };

/** Validate raw request fields. Missing fields are fine (old clients). */
export function parseAlertPrefs(rawCategory: unknown, rawMaxPrice: unknown): PrefsResult {
  let seatCategory: SeatCategory | null = null;
  if (rawCategory !== undefined && rawCategory !== null && rawCategory !== '') {
    if (typeof rawCategory !== 'string' || !(SEAT_CATEGORIES as readonly string[]).includes(rawCategory)) {
      return { ok: false, error: 'invalid_seat_category' };
    }
    seatCategory = rawCategory === 'any' ? null : (rawCategory as SeatCategory);
  }
  let maxPrice: number | null = null;
  if (rawMaxPrice !== undefined && rawMaxPrice !== null && rawMaxPrice !== '') {
    const n = typeof rawMaxPrice === 'number' ? rawMaxPrice : Number(String(rawMaxPrice).replace(/[,\s]/g, ''));
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 100000) {
      return { ok: false, error: 'invalid_max_price' };
    }
    maxPrice = n;
  }
  return { ok: true, prefs: { seatCategory, maxPrice } };
}

export interface DetectionDetail {
  categories?: string[] | null; // categories seen available, if the source exposes them
  minPrice?: number | null;     // lowest visible price in SAR, if exposed
}

/**
 * Should this subscriber get the alert? Unknown data (the case today on every
 * supported source) always passes — we never drop a real return because the
 * page did not tell us the category.
 */
export function matchesPrefs(prefs: AlertPrefs, d: DetectionDetail | null | undefined): boolean {
  if (!d) return true;
  if (prefs.seatCategory && Array.isArray(d.categories) && d.categories.length > 0) {
    if (!d.categories.includes(prefs.seatCategory)) return false;
  }
  if (prefs.maxPrice != null && typeof d.minPrice === 'number' && Number.isFinite(d.minPrice)) {
    if (d.minPrice > prefs.maxPrice) return false;
  }
  return true;
}

/** One Arabic line repeated in the alert so the user checks their category first. */
export function prefsReminderAr(prefs: AlertPrefs): string {
  const parts: string[] = [];
  if (prefs.seatCategory) parts.push('الفئة: ' + SEAT_CATEGORY_LABEL_AR[prefs.seatCategory]);
  if (prefs.maxPrice != null) parts.push('سقف السعر: ' + prefs.maxPrice + ' ريال');
  return parts.length ? 'اخترت ' + parts.join(' · ') + ' — تأكد منها في صفحة الحجز.' : '';
}
