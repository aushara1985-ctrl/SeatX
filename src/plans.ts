// Plan rules that the pricing page promises. Pure, so they are unit-tested.
//   Free      : 1 active event, slow check interval
//   Trial/Pro : many events at once, priority checks
//   Lifetime  : same as Pro, highest priority
export type PlanType = 'free' | 'pro' | 'lifetime';

export const FREE_MAX_EVENTS = 1;
export const PRO_MAX_EVENTS = 25;   // «تابع أكثر من فعالية بنفس الوقت»: generous, abuse-bounded

export function maxActiveEvents(proActive: boolean): number {
  return proActive ? PRO_MAX_EVENTS : FREE_MAX_EVENTS;
}

// Seconds between checks of one event, from the best plan among its watchers.
export function checkIntervalSeconds(planType: string | null | undefined): number {
  if (planType === 'lifetime') return 10;
  if (planType === 'pro') return 15;
  return 90; // free = slow
}

// Is this account row currently entitled to Pro speed + multi-event?
export function isProActive(row: { plan?: string | null; pro_until?: any } | null | undefined, now = Date.now()): boolean {
  if (!row) return false;
  const until = row.pro_until ? new Date(row.pro_until).getTime() : 0;
  return until > now && (row.plan === 'trial' || row.plan === 'pro' || row.plan === 'lifetime');
}

// SQL fragment: best plan among an event's active watchers -> 'lifetime' | 'pro' | 'free'.
export const EVENT_PLAN_SQL = `COALESCE((
  SELECT CASE
    WHEN bool_or(a.plan='lifetime' AND a.pro_until > NOW()) THEN 'lifetime'
    WHEN bool_or(a.plan IN ('pro','trial') AND a.pro_until > NOW()) THEN 'pro'
    ELSE 'free' END
  FROM subscriptions s JOIN accounts a ON a.email = s.email
  WHERE s.event_id = e.id AND s.monitoring_status = 'active'), 'free')`;
