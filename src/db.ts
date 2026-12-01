import { Pool } from 'pg';

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// Rows created by the old "Demo" button ("... — Demo"). They are NOT real events and must
// never be listed, counted or monitored. Excluded in queries (never deleted: real emails may
// be subscribed to them). Usage: `WHERE ${notDemoSql('title')}`.
export function notDemoSql(col: string = 'title'): string {
  return `${col} !~* '[[:space:]][—–-][[:space:]]*demo[[:space:]]*$'`;
}
export function isDemoTitle(title: unknown): boolean {
  return typeof title === 'string' && /\s[—–-]\s*demo\s*$/i.test(title.trim());
}

export async function setupDB(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS events (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      event_url TEXT NOT NULL,
      status TEXT DEFAULT 'unavailable',
      last_status TEXT DEFAULT 'unavailable',
      last_triggered_at TIMESTAMPTZ,
      last_page_hash TEXT,
      source_name TEXT,
      source_logo TEXT,
      hero_image TEXT,
      event_date TEXT,
      location TEXT,
      watchers_count INTEGER DEFAULT 0,
      demand_score INTEGER DEFAULT 0,
      demand_band TEXT DEFAULT 'low',
      priority_score INTEGER DEFAULT 5,
      check_interval INTEGER DEFAULT 15,
      next_check_at TIMESTAMPTZ,
      recent_transition_count INTEGER DEFAULT 0,
      recent_signal_strength INTEGER DEFAULT 0,
      source_reliability_score INTEGER DEFAULT 80,
      metadata_last_updated_at TIMESTAMPTZ,
      last_checked TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS subscriptions (
      id SERIAL PRIMARY KEY,
      event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(event_id, email)
    );

    CREATE TABLE IF NOT EXISTS event_checks (
      id SERIAL PRIMARY KEY,
      event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
      checked_at TIMESTAMPTZ DEFAULT NOW(),
      detected_status TEXT,
      page_hash TEXT,
      positive_signals TEXT[],
      negative_signals TEXT[],
      button_signals TEXT[],
      dom_signals TEXT[],
      snippet TEXT,
      confidence INTEGER,
      response_time INTEGER,
      error_message TEXT
    );

    CREATE TABLE IF NOT EXISTS activity_logs (
      id SERIAL PRIMARY KEY,
      event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      message TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS source_stats (
      id SERIAL PRIMARY KEY,
      source_name TEXT UNIQUE NOT NULL,
      total_checks INTEGER DEFAULT 0,
      success_checks INTEGER DEFAULT 0,
      error_checks INTEGER DEFAULT 0,
      false_positive_count INTEGER DEFAULT 0,
      reliability_score INTEGER DEFAULT 80,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS signal_history (
      id SERIAL PRIMARY KEY,
      event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
      source_name TEXT,
      signals TEXT[],
      detected_status TEXT,
      actual_outcome TEXT,
      confidence INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS waitlist (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL,
      plan TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(email, plan)
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      user_agent TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      last_used_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_push_email ON push_subscriptions(email);

    -- Queue Mode submissions: user is stuck in someone else's queue and
    -- wants us to watch for a SECOND opportunity on the same event
    -- (another link, new drop, different package). We never claim to jump
    -- the queue. See docs/design.md and the customer-facing disclaimer.
    CREATE TABLE IF NOT EXISTS queue_watch (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL,
      event_name TEXT NOT NULL,
      source TEXT,
      queue_position TEXT,
      queue_url TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_qw_email ON queue_watch(email);
    CREATE INDEX IF NOT EXISTS idx_qw_created ON queue_watch(created_at DESC);

    -- Entry mode 2: user knows the event but has NO link. They tell us the
    -- event name; we find/monitor the official tickets and alert them. To the
    -- user it's simply "tell us the event, we'll alert you." status flows:
    -- pending -> matched (we attached a real event) -> notified.
    CREATE TABLE IF NOT EXISTS event_requests (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL,
      event_name TEXT NOT NULL,
      city TEXT,
      status TEXT DEFAULT 'pending',
      linked_event_id INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_er_email ON event_requests(email);
    CREATE INDEX IF NOT EXISTS idx_er_status ON event_requests(status);
    CREATE INDEX IF NOT EXISTS idx_er_created ON event_requests(created_at DESC);

    -- Selling spine: one account per email. Carries the founder number
    -- (scarcity), the trial window (pro_until), the plan, and the referral
    -- code. Email/guest-keyed for now; a secure magic-link session is a later
    -- hardening. Everything the smart-sell needs (countdown, founder counter,
    -- referral) hangs off this table.
    CREATE TABLE IF NOT EXISTS accounts (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      guest_id TEXT,
      founder_number INTEGER,
      plan TEXT DEFAULT 'trial',            -- trial | free | pro | lifetime
      pro_until TIMESTAMPTZ,                -- when trial/pro speed access ends
      referral_code TEXT UNIQUE,
      referred_by TEXT,                     -- referral_code of the inviter
      first_watch_at TIMESTAMPTZ,           -- referral qualifies on first real watch
      referral_days_earned INTEGER DEFAULT 0,
      referral_clicks INTEGER DEFAULT 0,    -- top of the ambassador funnel (link taps)
      is_partner BOOLEAN DEFAULT false,     -- affiliate program is invite-only; founder picks partners
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_acc_refcode ON accounts(referral_code);
    CREATE INDEX IF NOT EXISTS idx_acc_referredby ON accounts(referred_by);

    -- Referral ledger: one row per invited signup. Qualifies (and rewards both
    -- sides +1 day) only after the invitee activates their first watch.
    CREATE TABLE IF NOT EXISTS referral_events (
      id SERIAL PRIMARY KEY,
      referrer_code TEXT NOT NULL,
      referred_email TEXT NOT NULL,
      status TEXT DEFAULT 'pending',        -- pending | rewarded | rejected (self/same IP) | capped (5 per referrer)
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(referrer_code, referred_email)
    );
    CREATE INDEX IF NOT EXISTS idx_re_refcode ON referral_events(referrer_code);
    CREATE INDEX IF NOT EXISTS idx_re_status ON referral_events(status);

    -- Phase 2 Smart Detection Agent — Context Layer (rule-based, no AI).
    -- Persists per-event memory so the detection agent can decide whether a
    -- detected change is meaningful enough to alert users on. No prediction,
    -- no personalization, no queue bypass — see CLAUDE.md product rules.
    CREATE TABLE IF NOT EXISTS event_memory (
      id SERIAL PRIMARY KEY,
      event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
      source TEXT,
      last_known_status TEXT,
      last_known_availability TEXT,
      last_meaningful_change_at TIMESTAMPTZ,
      last_checked_at TIMESTAMPTZ,
      false_positive_count INTEGER DEFAULT 0,
      alert_count INTEGER DEFAULT 0,
      notes_json JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(event_id, source)
    );
    CREATE INDEX IF NOT EXISTS idx_em_event ON event_memory(event_id);
    CREATE INDEX IF NOT EXISTS idx_em_source ON event_memory(source);

    -- Per-source reliability memory. Mirrors source_stats at a higher
    -- semantic level used by the detection agent's decision step.
    CREATE TABLE IF NOT EXISTS source_memory (
      id SERIAL PRIMARY KEY,
      source TEXT NOT NULL UNIQUE,
      domain TEXT,
      reliability_score INTEGER DEFAULT 80,
      successful_signals INTEGER DEFAULT 0,
      false_signals INTEGER DEFAULT 0,
      last_false_positive_at TIMESTAMPTZ,
      requires_confirmation BOOLEAN DEFAULT FALSE,
      min_confidence_to_alert NUMERIC(3,2) DEFAULT 0.70,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_sm_domain ON source_memory(domain);

    -- Every alert decision made by the agent — sent or not. Allows audit and
    -- false-positive learning without faking activity. Free INTEGER columns
    -- (no FK) on watch_request_id / queue_watch_id so partial logs never
    -- crash the agent if the referenced row is gone.
    CREATE TABLE IF NOT EXISTS alert_events (
      id SERIAL PRIMARY KEY,
      event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
      user_email TEXT,
      watch_request_id INTEGER,
      queue_watch_id INTEGER,
      decision TEXT NOT NULL,
      opportunity_type TEXT,
      confidence NUMERIC(3,2),
      reason TEXT,
      channel TEXT,
      outcome TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_ae_event ON alert_events(event_id);
    CREATE INDEX IF NOT EXISTS idx_ae_email ON alert_events(user_email);
    CREATE INDEX IF NOT EXISTS idx_ae_created ON alert_events(created_at DESC);

    -- FanX by SeatX — World Cup 2026 decision radar. Strict isolation:
    -- every table prefixed fanx_, no FK to existing SeatX tables, no ALTER
    -- on existing tables. Disabled at runtime unless FANX_ENABLED=true.
    CREATE TABLE IF NOT EXISTS fanx_users (
      id SERIAL PRIMARY KEY,
      email TEXT,
      whatsapp TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_fanx_users_email ON fanx_users(email);

    CREATE TABLE IF NOT EXISTS fanx_radars (
      id SERIAL PRIMARY KEY,
      user_id INTEGER,
      city TEXT,
      team TEXT,
      match_id TEXT,
      budget_level TEXT,
      priority TEXT,
      has_ticket TEXT,
      has_stay TEXT,
      stay_area TEXT,
      public_slug TEXT UNIQUE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_fanx_radars_user ON fanx_radars(user_id);
    CREATE INDEX IF NOT EXISTS idx_fanx_radars_slug ON fanx_radars(public_slug);

    CREATE TABLE IF NOT EXISTS fanx_opportunities (
      id SERIAL PRIMARY KEY,
      type TEXT NOT NULL,
      city TEXT,
      stadium TEXT,
      match_id TEXT,
      team TEXT,
      title TEXT,
      description TEXT,
      price_label TEXT,
      distance_label TEXT,
      source_url TEXT,
      source_label TEXT,
      urgency TEXT,
      risk_level TEXT,
      confidence NUMERIC(3,2) DEFAULT 0.70,
      is_active BOOLEAN DEFAULT TRUE,
      expires_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_fanx_opp_city_type_active
      ON fanx_opportunities(city, type, is_active);
    CREATE INDEX IF NOT EXISTS idx_fanx_opp_match ON fanx_opportunities(match_id);

    CREATE TABLE IF NOT EXISTS fanx_city_zones (
      id SERIAL PRIMARY KEY,
      city TEXT NOT NULL,
      stadium TEXT,
      zone_name TEXT NOT NULL,
      distance_label TEXT,
      transport_label TEXT,
      price_level TEXT,
      family_friendly BOOLEAN DEFAULT FALSE,
      risk_level TEXT,
      notes TEXT,
      UNIQUE(city, stadium, zone_name)
    );
    CREATE INDEX IF NOT EXISTS idx_fanx_zones_city ON fanx_city_zones(city, stadium);

    CREATE TABLE IF NOT EXISTS fanx_agent_decisions (
      id SERIAL PRIMARY KEY,
      radar_id INTEGER,
      opportunity_id INTEGER,
      decision_type TEXT,
      best_move TEXT,
      reason TEXT,
      score_json JSONB DEFAULT '{}'::jsonb,
      recommended_action TEXT,
      confidence NUMERIC(3,2),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_fanx_dec_radar ON fanx_agent_decisions(radar_id);

    CREATE TABLE IF NOT EXISTS fanx_agent_events (
      id SERIAL PRIMARY KEY,
      radar_id INTEGER,
      event_type TEXT,
      payload_json JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_fanx_evt_radar ON fanx_agent_events(radar_id);

    CREATE TABLE IF NOT EXISTS fanx_alert_preferences (
      user_id INTEGER PRIMARY KEY,
      email_enabled BOOLEAN DEFAULT TRUE,
      whatsapp_enabled BOOLEAN DEFAULT FALSE,
      push_enabled BOOLEAN DEFAULT FALSE,
      ticket_alerts BOOLEAN DEFAULT TRUE,
      stay_alerts BOOLEAN DEFAULT FALSE,
      transport_alerts BOOLEAN DEFAULT FALSE,
      fan_zone_alerts BOOLEAN DEFAULT FALSE,
      alternative_match_alerts BOOLEAN DEFAULT FALSE,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  const migrations = [
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS demand_band TEXT DEFAULT 'low'`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS next_check_at TIMESTAMPTZ`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS recent_transition_count INTEGER DEFAULT 0`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS recent_signal_strength INTEGER DEFAULT 0`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS source_reliability_score INTEGER DEFAULT 80`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS metadata_last_updated_at TIMESTAMPTZ`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS last_status TEXT DEFAULT 'unavailable'`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS last_triggered_at TIMESTAMPTZ`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS last_page_hash TEXT`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS source_name TEXT`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS source_logo TEXT`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS hero_image TEXT`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS event_date TEXT`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS location TEXT`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS watchers_count INTEGER DEFAULT 0`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS demand_score INTEGER DEFAULT 0`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS priority_score INTEGER DEFAULT 5`,
    `ALTER TABLE events ADD COLUMN IF NOT EXISTS check_interval INTEGER DEFAULT 15`,
    `ALTER TABLE event_checks ADD COLUMN IF NOT EXISTS button_signals TEXT[]`,
    `ALTER TABLE event_checks ADD COLUMN IF NOT EXISTS dom_signals TEXT[]`,
    `ALTER TABLE event_checks ADD COLUMN IF NOT EXISTS confidence INTEGER`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan_type TEXT DEFAULT 'free'`,
`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS monitoring_status TEXT DEFAULT 'pending'`,
`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS last_alert_sent_at TIMESTAMPTZ`,
    // First visit source (utm_*/src) of the watch, so each sign-up traces back to the post that brought it.
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS utm TEXT`,
    // Alert preferences (seat category + price cap). NULL = any / no cap, so
    // every pre-existing alert keeps firing exactly as before.
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS seat_category TEXT`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS max_price INTEGER`,
    // Real ticket-return log (one row per detected return). Feeds the
    // «متى ترجع التذاكر عادة» insight once enough real data exists.
    `CREATE TABLE IF NOT EXISTS ticket_returns (id SERIAL PRIMARY KEY, event_id INTEGER REFERENCES events(id) ON DELETE CASCADE, from_status TEXT, detected_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE INDEX IF NOT EXISTS ticket_returns_event_idx ON ticket_returns(event_id, detected_at)`,
    // Telegram auto-post dedupe: one post per channel per return.
    `CREATE TABLE IF NOT EXISTS telegram_posts (id SERIAL PRIMARY KEY, channel TEXT NOT NULL, post_key TEXT NOT NULL, event_id INTEGER, posted_at TIMESTAMPTZ DEFAULT NOW(), UNIQUE(channel, post_key))`,
    // The UNIQUE(event_id,email) in the CREATE TABLE only applies to fresh DBs;
    // the live prod table predates it, so /api/subscribe's ON CONFLICT threw
    // "no unique or exclusion constraint matching the ON CONFLICT specification"
    // and no user could create a watch. Dedupe any existing pairs, then add the
    // unique index the ON CONFLICT target needs. Idempotent.
    `DELETE FROM subscriptions a USING subscriptions b WHERE a.id > b.id AND a.event_id = b.event_id AND a.email = b.email`,
    `CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_event_email_uniq ON subscriptions(event_id, email)`,
    // Ambassador-funnel click counter on the existing prod accounts table.
    `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS referral_clicks INTEGER DEFAULT 0`,
    // Referral anti-abuse: salted hash of the signup IP (same-IP invites earn nothing).
    `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS signup_ip_hash TEXT`,
    // Invite-only affiliate flag on the existing prod accounts table.
    `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS is_partner BOOLEAN DEFAULT false`,
    // Lifecycle email idempotency flags (welcome + trial reminders). NULL = not sent.
    `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS welcome_sent_at TIMESTAMPTZ`,
    `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS trial_remind2_sent_at TIMESTAMPTZ`,
    `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS trial_remind0_sent_at TIMESTAMPTZ`,
    // One-time cleanup of QA/greploop test rows. Pattern-matched to test data
    // only — cannot touch a real signup or a real allowlisted event. Idempotent
    // (matches nothing once cleaned). The prod DB is internal-only, so this runs
    // from inside the app on boot rather than from a local script.
    // Billing (Stripe Checkout, env-gated) + self-serve account actions + queue alternatives.
    `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT`,
    `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT`,
    `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS plan_period TEXT`,
    `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS cancel_at_period_end BOOLEAN DEFAULT false`,
    `CREATE TABLE IF NOT EXISTS processed_stripe_events (id TEXT PRIMARY KEY, created_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE TABLE IF NOT EXISTS account_tokens (token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW())`,
    `ALTER TABLE queue_watch ADD COLUMN IF NOT EXISTS last_alt_notified_at TIMESTAMPTZ`,
    `ALTER TABLE queue_watch ADD COLUMN IF NOT EXISTS alt_notified_event_ids TEXT DEFAULT ''`,
    `DELETE FROM subscriptions WHERE email LIKE '%seatxqa.dev' OR email='probe@x.com'`,
    `DELETE FROM referral_events WHERE referred_email LIKE '%seatxqa.dev'`,
    `DELETE FROM accounts WHERE email LIKE '%seatxqa.dev' OR email='probe@x.com'`,
    `DELETE FROM events WHERE title LIKE 'QA %' OR event_url LIKE '%qa-referral%' OR event_url LIKE '%qa-probe%' OR event_url LIKE '%qa-ref-qualify%' OR event_url LIKE '%qa-idem%' OR title LIKE '%greploop%' OR event_url LIKE '%greploop%'`,
  ];

  for (const m of migrations) {
    try { await pool.query(m); } catch (_) {}
  }

  console.log('[db] Schema ready');
}

  export async function getActiveEventCount(email: string): Promise<number> {
  try {
    const r = await pool.query(
      `SELECT COUNT(*) FROM subscriptions WHERE email=$1 AND monitoring_status='active'`,
      [email]
    );
    return parseInt(r.rows[0].count, 10);
  } catch (_) { return 0; }
}
